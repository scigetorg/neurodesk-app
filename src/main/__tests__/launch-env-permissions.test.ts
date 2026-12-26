jest.mock('child_process', () => ({
  ...jest.requireActual('child_process'),
  execFile: jest.fn(),
  spawn: jest.fn(),
  execFileSync: jest.fn().mockReturnValue('')
}));
// The server poll answers 200 at once so start() resolves without a network.
jest.mock('http', () => ({
  ...jest.requireActual('http'),
  request: jest.fn((_url, onResponse) => {
    const req = {
      on: jest.fn(),
      setTimeout: jest.fn(),
      destroy: jest.fn(),
      end: () => onResponse({ statusCode: 200, resume: jest.fn() })
    };
    return req;
  })
}));

import { spawn } from 'child_process';
import { EventEmitter } from 'events';
import * as http from 'http';
import { PassThrough } from 'stream';
import { inspect } from 'util';
import log from 'electron-log';
import * as os from 'os';
import * as path from 'path';
import {
  EngineType,
  SettingType,
  userSettings,
  WorkspaceSettings
} from '../config/settings';
import {
  buildLaunchEnv,
  JupyterServer,
  JupyterServerFactory,
  prepareStorageDirectory
} from '../server';

const fs = jest.requireActual('fs');
const spawnMock = (spawn as unknown) as jest.Mock;
const posix = process.platform !== 'win32';
const TOKEN = 'jlab:srvr:0123456789abcdef';

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sciget-perm-'));
}

function modeOf(dir: string): number {
  return fs.statSync(dir).mode & 0o777;
}

describe('buildLaunchEnv', () => {
  const base = { PATH: '/usr/bin', HOME: '/home/u' };

  it('puts the session token in JUPYTER_TOKEN', () => {
    const env = buildLaunchEnv({}, TOKEN, '/cfg', '/ws', base);
    expect(env.JUPYTER_TOKEN).toBe(TOKEN);
  });

  it('does not let serverEnvVars or the parent env override the token', () => {
    const env = buildLaunchEnv(
      { JUPYTER_TOKEN: 'user-value', FOO: 'bar' },
      TOKEN,
      '/cfg',
      '/ws',
      { ...base, JUPYTER_TOKEN: 'stale-parent-value' }
    );
    expect(env.JUPYTER_TOKEN).toBe(TOKEN);
    expect(env.FOO).toBe('bar');
  });

  it('keeps the parent env, config dirs and {PATH} substitution', () => {
    const env = buildLaunchEnv(
      { PATH: '/opt/tools:{PATH}' },
      TOKEN,
      '/cfg',
      '/ws',
      base
    );
    expect(env.HOME).toBe('/home/u');
    expect(env.PATH).toBe('/opt/tools:/usr/bin');
    expect(env.JUPYTER_CONFIG_DIR).toBe('/cfg');
    expect(env.JUPYTERLAB_WORKSPACES_DIR).toBe('/ws');

    const overridden = buildLaunchEnv({}, TOKEN, '/cfg', '/ws', {
      ...base,
      JLAB_DESKTOP_CONFIG_DIR: '/env-cfg',
      JLAB_DESKTOP_WORKSPACES_DIR: '/env-ws'
    });
    expect(overridden.JUPYTER_CONFIG_DIR).toBe('/env-cfg');
    expect(overridden.JUPYTERLAB_WORKSPACES_DIR).toBe('/env-ws');
  });

  it('does not mutate its inputs', () => {
    const userVars = { PATH: '/x:{PATH}' };
    const parent = { ...base };
    buildLaunchEnv(userVars, TOKEN, '/cfg', '/ws', parent);
    expect(userVars).toEqual({ PATH: '/x:{PATH}' });
    expect(parent).toEqual(base);
  });
});

(posix ? describe : describe.skip)('prepareStorageDirectory', () => {
  let root: string;
  beforeEach(() => {
    root = tmpDir();
    (log.warn as jest.Mock).mockClear();
  });
  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function run(
    engineType: EngineType,
    opts: {
      rootlessDocker?: boolean;
      storage?: string;
      platform?: string;
    } = {}
  ) {
    prepareStorageDirectory({
      platform: opts.platform ?? 'linux',
      engineType,
      rootlessDocker: opts.rootlessDocker ?? false,
      storageDirectory: opts.storage ?? path.join(root, 'storage')
    });
  }

  function existing(name: string, mode: number): string {
    const dir = path.join(root, name);
    fs.mkdirSync(dir);
    fs.chmodSync(dir, mode);
    return dir;
  }

  it.each([
    ['rootful Docker', EngineType.Docker, false, 0o700],
    ['rootless Docker', EngineType.Docker, true, 0o777],
    ['Podman', EngineType.Podman, false, 0o777]
  ])(
    'creates a new storage directory for %s with mode %o',
    (_label, engine, rootless, expected) => {
      const storage = path.join(root, 'storage');
      run(engine, { rootlessDocker: rootless, storage });
      expect(fs.existsSync(storage)).toBe(true);
      expect(modeOf(storage)).toBe(expected);
    }
  );

  it.each([
    ['rootful Docker', EngineType.Docker, false],
    ['rootless Docker', EngineType.Docker, true],
    ['Podman', EngineType.Podman, false]
  ])(
    'keeps the mode of an existing storage directory for %s',
    (_label, engine, rootless) => {
      for (const mode of [0o700, 0o755, 0o777]) {
        const storage = existing(`storage-${mode}`, mode);
        run(engine, { rootlessDocker: rootless, storage });
        expect(modeOf(storage)).toBe(mode);
      }
    }
  );

  it('creates but never chmods directories off Linux', () => {
    const chmod = jest.spyOn(fs, 'chmodSync');
    const storage = path.join(root, 'storage');
    run(EngineType.Podman, { storage, platform: 'darwin' });
    expect(fs.existsSync(storage)).toBe(true);
    expect(chmod).not.toHaveBeenCalled();
  });
});

(posix ? describe : describe.skip)(
  'JupyterServer.start launch wiring (Docker/Podman)',
  () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform');
    let root: string;
    let settings: { [key: string]: any };
    let launched: { script: string; options: any }[];

    beforeEach(() => {
      jest.useFakeTimers({
        doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask']
      });
      Object.defineProperty(process, 'platform', { value: 'linux' });
      root = tmpDir();
      launched = [];
      settings = {
        [SettingType.engineType]: EngineType.Docker,
        [SettingType.cvmfsMode]: 'false',
        [SettingType.serverArgs]: '',
        [SettingType.overrideDefaultServerArgs]: false,
        [SettingType.serverEnvVars]: { JUPYTER_TOKEN: 'from-settings' },
        [SettingType.neurodesktopStorageDirectory]: path.join(root, 'storage')
      };
      fs.mkdirSync(settings[SettingType.neurodesktopStorageDirectory]);
      jest
        .spyOn(WorkspaceSettings.prototype, 'getValue')
        .mockImplementation(key => settings[key]);
      jest
        .spyOn(userSettings, 'getValue')
        .mockImplementation(key => settings[key]);
      spawnMock.mockReset();
      spawnMock.mockImplementation(
        (file: string, _args: string[], options: any) => {
          // Read the script now: start() deletes it once the server is up.
          launched.push({ script: fs.readFileSync(file, 'utf8'), options });
          const child: any = new EventEmitter();
          child.stdout = new PassThrough();
          child.stderr = new PassThrough();
          child.pid = 4242;
          child.kill = jest.fn();
          return child;
        }
      );
    });

    afterEach(() => {
      jest.useRealTimers();
      jest.restoreAllMocks();
      Object.defineProperty(process, 'platform', platform);
      fs.rmSync(root, { recursive: true, force: true });
    });

    async function start() {
      const server = new JupyterServer(
        {
          workingDirectory: root,
          containerConfigName: 'neurodesk',
          port: 18888,
          token: TOKEN
        },
        undefined
      );
      await server.start();
      return server;
    }

    it('hands the token to the launch process env, never to the script', async () => {
      await start();
      expect(launched).toHaveLength(1);
      const { script, options } = launched[0];
      expect(options.env.JUPYTER_TOKEN).toBe(TOKEN);
      expect(script).toContain('-e JUPYTER_TOKEN');
      expect(script).not.toContain(TOKEN);
      expect(script).not.toContain('from-settings');
      expect(script).not.toContain('--ServerApp.token');
    });

    it('keeps the permissions of the additional directory with every engine', async () => {
      const data = path.join(root, 'data');
      fs.mkdirSync(data);
      fs.chmodSync(data, 0o755);
      settings[SettingType.serverArgs] = data;

      await start();
      expect(modeOf(data)).toBe(0o755);

      settings[SettingType.engineType] = EngineType.Podman;
      await start();
      expect(modeOf(data)).toBe(0o755);
      expect(launched[1].script).toContain(`"${data}":/data`);
    });

    it('redacts raw and URL-encoded tokens from logs, progress output and errors', async () => {
      const secret = TOKEN.split(':').pop()!;
      const httpReq = (http.request as unknown) as jest.Mock;
      const origHttpImpl = httpReq.getMockImplementation();
      // Keep server polling pending so the child exit triggers a failed start.
      httpReq.mockImplementation(() => ({
        on: jest.fn(),
        setTimeout: jest.fn(),
        destroy: jest.fn(),
        end: jest.fn()
      }));

      const origLogs = Object.fromEntries(
        (['debug', 'info', 'warn', 'error'] as const).map(level => [
          level,
          (log[level] as jest.Mock).getMockImplementation()
        ])
      );
      try {
        let child: any;
        spawnMock.mockImplementationOnce(
          (file: string, _args: string[], options: any) => {
            launched.push({ script: fs.readFileSync(file, 'utf8'), options });
            child = new EventEmitter();
            child.stdout = new PassThrough();
            child.stderr = new PassThrough();
            child.pid = 4242;
            child.kill = jest.fn();
            return child;
          }
        );

        const logged: string[] = [];
        const shown: string[] = [];
        for (const level of ['debug', 'info', 'warn', 'error'] as const) {
          (log[level] as jest.Mock).mockImplementation((...parts: unknown[]) =>
            logged.push(parts.map(part => inspect(part)).join(' '))
          );
        }

        const server = new JupyterServer(
          {
            workingDirectory: root,
            containerConfigName: 'neurodesk',
            port: 18888,
            token: TOKEN
          },
          {
            setChildProcessLog: (text: string) => shown.push(text),
            setProgress: () => undefined
          } as any
        );
        const failure = server.start().catch(err => String(err));
        while (!child) {
          await new Promise(resolve => setImmediate(resolve));
        }
        const line = `http://127.0.0.1:8888/lab?token=${TOKEN} jlab%3Asrvr%3A${secret}\n`;
        child.stdout.write(`out ${line}`);
        child.stderr.write(`err ${line}`);
        child.emit('exit', 1, null);
        child.emit('close', 1, null);

        const errText = await failure;
        const all = [errText, ...logged, ...shown].join('\n');
        expect(all).not.toContain(secret);
        expect(shown.join('\n')).toContain(
          'out http://127.0.0.1:8888/lab?token=jlab:srvr:<token> jlab%3Asrvr%3A<token>'
        );
        expect(shown.join('\n')).toContain(
          'err http://127.0.0.1:8888/lab?token=jlab:srvr:<token> jlab%3Asrvr%3A<token>'
        );
      } finally {
        httpReq.mockImplementation(origHttpImpl);
        for (const level of ['debug', 'info', 'warn', 'error'] as const) {
          (log[level] as jest.Mock).mockImplementation(origLogs[level]);
        }
      }
    });

    it('does not dump the server object or token in createServer logs', async () => {
      const secret = TOKEN.split(':').pop()!;
      const logged: string[] = [];
      const origLogs = Object.fromEntries(
        (['debug', 'info', 'warn', 'error'] as const).map(level => [
          level,
          (log[level] as jest.Mock).getMockImplementation()
        ])
      );
      try {
        for (const level of ['debug', 'info', 'warn', 'error'] as const) {
          (log[level] as jest.Mock).mockImplementation((...parts: unknown[]) =>
            logged.push(parts.map(part => inspect(part)).join(' '))
          );
        }
        const factory = new JupyterServerFactory();
        const item = await factory.createServer({
          workingDirectory: root,
          containerConfigName: 'neurodesk',
          port: 18888,
          token: TOKEN
        });
        await item.server.start();
        const allLogs = logged.join('\n');
        const createServerDebug = logged.filter(line =>
          line.includes('~ createServer ~')
        );
        expect(createServerDebug).toHaveLength(1);
        expect(allLogs).not.toContain(secret);
      } finally {
        for (const level of ['debug', 'info', 'warn', 'error'] as const) {
          (log[level] as jest.Mock).mockImplementation(origLogs[level]);
        }
      }
    });
  }
);
