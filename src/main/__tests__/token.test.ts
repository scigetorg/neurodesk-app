/**
 * Other users of a computer can read the arguments of each program, so the
 * token of a desktop must be in no script and in no log.
 */
jest.mock('child_process', () => ({
  ...jest.requireActual('child_process'),
  exec: jest.fn((_cmd: string, _opts: any, cb?: any) => {
    const callback = typeof _opts === 'function' ? _opts : cb;
    callback?.(null, '', '');
    return {};
  }),
  execFile: jest.fn(),
  execFileSync: jest.fn(() => ''),
  execSync: jest.fn(() => ''),
  spawn: jest.fn()
}));

// The default storage folder must never be the one of the real user.
jest.mock('os', () => ({
  ...jest.requireActual('os'),
  homedir: jest.fn(() => '/nonexistent'),
  tmpdir: jest.fn()
}));

jest.mock('../../package.json', () => ({ version: 'test' }), { virtual: true });
jest.mock('../noticedialog/noticedialog', () => ({ showNotice: jest.fn() }));

import { spawn } from 'child_process';
import { app } from 'electron';
import log from 'electron-log';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as http from 'http';
import { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import { inspect } from 'util';
import {
  SettingType,
  userSettings,
  WorkspaceSettings
} from '../config/settings';
import { ContainerConfigParser } from '../config/containerConfigParser';
import { EngineType } from '../config/settings';
import {
  buildLaunchEnv,
  generateLaunchScript,
  JupyterServer,
  JupyterServerFactory,
  withWslEnvToken
} from '../server';

const getUserSetting = userSettings.getValue;
const onUnix = process.platform === 'win32' ? describe.skip : describe;

onUnix('the token of a desktop', () => {
  let home: string;
  let jupyter: http.Server;
  let launch: { file: string; script: string; env: any; token: string };
  let child: any;
  let isUp: boolean;
  const modeOf = (file: string) => fs.statSync(file).mode & 0o777;

  beforeEach(async () => {
    isUp = true;
    launch = null;
    const { tmpdir } = jest.requireActual('os');
    home = fs.realpathSync(fs.mkdtempSync(path.join(tmpdir(), 'token-')));
    fs.mkdirSync(path.join(home, 'tmp'));
    (os.tmpdir as jest.Mock).mockReturnValue(path.join(home, 'tmp'));
    (os.homedir as jest.Mock).mockReturnValue(home);
    jest.spyOn(app, 'getPath').mockReturnValue(home);
    (process as any).resourcesPath = '/opt';
    jupyter = http.createServer((request, response) =>
      isUp ? response.end() : request.socket.destroy()
    );
    await new Promise<void>(resolve =>
      jupyter.listen(0, '127.0.0.1', () => resolve())
    );
    (spawn as any).mockImplementation(
      (file: string, _args: string[], options: any) => {
        const script = fs.readFileSync(file, 'utf8');
        const mount = /--mount (\S+):\/run\/sciget-token /.exec(script);
        const tokenFile = path.join(mount?.[1] ?? path.dirname(file), 'token');
        launch = {
          file,
          script,
          env: options.env,
          token: fs.existsSync(tokenFile)
            ? fs.readFileSync(tokenFile, 'utf8')
            : ''
        };
        if (launch.token) {
          expect(modeOf(tokenFile)).toBe(0o600);
        }
        expect(modeOf(file)).toBe(0o700);
        expect(modeOf(path.dirname(file))).toBe(0o700);
        child = Object.assign(new EventEmitter() as any, {
          stdout: Object.assign(new EventEmitter(), { setEncoding: jest.fn() }),
          stderr: Object.assign(new EventEmitter(), { setEncoding: jest.fn() }),
          kill: jest.fn()
        });
        return child;
      }
    );
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await new Promise(resolve => jupyter.close(resolve));
    fs.rmSync(home, { recursive: true, force: true });
  });

  function createServer(engine: string, isReplaced = false) {
    const values: { [key: string]: any } = {
      [SettingType.engineType]: engine,
      [SettingType.serverArgs]: '',
      [SettingType.overrideDefaultServerArgs]: isReplaced,
      [SettingType.neurodesktopStorageDirectory]: '',
      [SettingType.serverEnvVars]: { JUPYTER_TOKEN: 'from-settings' }
    };
    for (const prototype of [userSettings, WorkspaceSettings.prototype]) {
      jest
        .spyOn(prototype as any, 'getValue')
        .mockImplementation(function (key: any) {
          return key in values
            ? values[key]
            : getUserSetting.call(userSettings, key);
        });
    }
    const logged: string[] = [];
    const shown: string[] = [];
    for (const level of ['debug', 'info', 'warn', 'error'] as const) {
      (log[level] as jest.Mock).mockImplementation((...parts: unknown[]) =>
        logged.push(parts.map(part => inspect(part)).join(' '))
      );
    }
    const server = new JupyterServer(
      {
        workingDirectory: home,
        containerConfigName: 'neurodesk',
        port: (jupyter.address() as AddressInfo).port
      } as any,
      {
        setChildProcessLog: (text: string) => shown.push(text),
        setProgress: () => undefined
      } as any
    );
    return { server, logged, shown };
  }

  it.each(['docker', 'podman', 'tinyrange'])(
    'reaches it without script or log (%s)',
    async engine => {
      const { server, logged } = createServer(engine);
      const { token } = await server.start();

      expect(token.length).toBeGreaterThan(40);
      expect(launch.env.JUPYTER_TOKEN).toBe(token);
      expect(launch.script).not.toContain(token);
      expect(logged.join('\n')).toContain('Server launch script');
      expect(logged.join('\n')).toContain('Checking if');
      expect(logged.join('\n')).not.toContain(token);
      if (engine === 'tinyrange') {
        expect(launch.token).toBe(`${token}\n`);
        expect(launch.script).toContain(
          `--mount ${path.dirname(launch.file)}:/run/sciget-token `
        );
      } else {
        expect(launch.token).toBe('');
        expect(launch.script).toContain(' -e JUPYTER_TOKEN ');
      }
      expect(fs.readdirSync(path.dirname(launch.file))).toEqual([]);
    }
  );

  it('is handed over also if the temporary folder has a colon', async () => {
    fs.mkdirSync(path.join(home, 'a:b'));
    (os.tmpdir as jest.Mock).mockReturnValue(path.join(home, 'a:b'));
    const { token } = await createServer('tinyrange').server.start();
    // The script stays, because /tmp may not allow programs.
    expect(launch.file).toContain('a:b');
    const folder = /--mount (\S+):\/run\/sciget-token /.exec(launch.script)[1];
    try {
      expect(folder).not.toContain(':');
      expect(launch.token).toBe(`${token}\n`);
      expect(fs.readdirSync(folder)).toEqual([]);
    } finally {
      fs.rmSync(folder, { recursive: true, force: true });
    }
  });

  it('is in no file if the server arguments are replaced', async () => {
    await createServer('tinyrange', true).server.start();
    expect(launch.token).toBe('');
    expect(launch.script).not.toContain('/run/sciget-token');
  });

  it('may stay behind without ending the desktop', async () => {
    isUp = false;
    const { server, logged } = createServer('tinyrange');
    const started = server.start();
    while (!launch) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    // A folder can't be deleted like a file.
    const file = path.join(path.dirname(launch.file), 'token');
    fs.rmSync(file);
    fs.mkdirSync(file);
    isUp = true;
    await expect(started).resolves.toBeDefined();
    expect(logged.join()).toContain('Could not delete');
  });

  it.each([
    [
      'its end',
      () => {
        child.emit('exit', 1, null);
        child.emit('close', 1, null);
      }
    ],
    ['an error', () => child.emit('error', new Error('EACCES'))],
    ['a panic', () => child.stderr.emit('data', 'panic: x\n')]
  ])('is deleted when a start fails (%s)', async (_name, fail) => {
    isUp = false;
    const failure = createServer('tinyrange').server.start();
    failure.catch(() => undefined);
    while (!launch) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    fail();
    await expect(failure).rejects.toThrow();
    expect(fs.readdirSync(path.dirname(launch.file))).toEqual(['launch.sh']);
  });

  it.each(['docker', 'tinyrange'])(
    'is not in the messages of a failed start (%s)',
    async engine => {
      isUp = false;
      const { server, logged, shown } = createServer(engine);
      const failure = server.start().catch(error => String(error));
      while (!launch) {
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      const secret = launch.env.JUPYTER_TOKEN.split(':').pop();
      const link = `jlab:srvr:${secret} jlab%3Asrvr%3A${secret}`;
      child.stdout.emit('data', `out ${link}`);
      child.stderr.emit('data', `panic: ${link}`);
      child.emit('exit', 1, null);
      child.emit('close', 1, null);
      const text = [await failure, ...logged, ...shown].join('\n');
      expect(shown).toEqual([
        'out jlab:srvr:<token> jlab%3Asrvr%3A<token>\n',
        'panic: jlab:srvr:<token> jlab%3Asrvr%3A<token>\n'
      ]);
      expect(text).not.toContain(secret);
    }
  );

  it('is deleted if writing the launch script fails after writing the token', async () => {
    const tmpRoot = path.join(home, 'tmp');
    const fsMod = require('fs');
    const realWrite = fsMod.writeFileSync;
    jest.spyOn(fsMod, 'writeFileSync').mockImplementation((...args: any[]) => {
      if (String(args[0]).endsWith('launch.sh')) {
        throw new Error('ENOSPC');
      }
      return realWrite.apply(fsMod, args);
    });
    await expect(createServer('tinyrange').server.start()).rejects.toThrow(
      'ENOSPC'
    );
    const launchDirs = fs.readdirSync(tmpRoot);
    expect(launchDirs.length).toBe(1);
    expect(fs.readdirSync(path.join(tmpRoot, launchDirs[0]))).toEqual([]);
  });

  it('is deleted if spawn throws synchronously', async () => {
    const tmpRoot = path.join(home, 'tmp');
    (spawn as any).mockImplementationOnce(() => {
      throw new Error('EAGAIN');
    });
    await expect(createServer('tinyrange').server.start()).rejects.toThrow(
      'EAGAIN'
    );
    const launchDirs = fs.readdirSync(tmpRoot);
    expect(launchDirs.length).toBe(1);
    expect(fs.readdirSync(path.join(tmpRoot, launchDirs[0]))).toEqual([]);
  });

  it('does not log a token passed in createServer options', async () => {
    const { logged } = createServer('docker');
    const secret = 'secret-from-opts-99887766';
    const factory = new JupyterServerFactory();
    const item = await factory.createServer({
      workingDirectory: home,
      containerConfigName: 'neurodesk',
      port: (jupyter.address() as AddressInfo).port,
      token: `jlab:srvr:${secret}`
    });
    await item.server.start();
    expect(logged.join('\n')).not.toContain(secret);
  });
});

describe('TinyRange token handoff on Windows', () => {
  it('mounts the token directory and reads the token inside the guest', () => {
    const parser = new ContainerConfigParser(
      path.join(__dirname, '../config/baseContainerConfig.yml'),
      path.join(__dirname, '../../../container_installer/neurodesk.yml'),
      '2024-01-01'
    );
    const script = generateLaunchScript({
      parser,
      engineType: EngineType.TinyRange,
      port: 8888,
      tokenDirectory: 'C:\\Users\\Alice Smith\\AppData\\Local\\Temp\\sciget_1',
      platform: 'win32',
      cvmfsMode: 'false',
      osVersion: '',
      tinyrangePath:
        'C:\\Users\\Alice Smith\\AppData\\Local\\Programs\\neurodeskapp\\resources\\app\\tinyrange\\tinyrange.exe',
      storageDirectory: 'C:\\neurodesktop-storage',
      additionalDirectory: '',
      isNfsAdditionalDirectory: false,
      overrideDefaultServerArgs: false
    });
    expect(script).toContain(
      '--mount "C://Users//Alice Smith//AppData//Local//Temp//sciget_1":/run/sciget-token'
    );
    expect(script).toContain(
      'read JUPYTER_TOKEN < /run/sciget-token/token; export JUPYTER_TOKEN;'
    );
    expect(script).not.toContain('--ServerApp.token');
  });
});

describe('WSLENV token handoff on Windows', () => {
  const TOKEN = 'jlab:srvr:0123456789abcdef';
  const base = { PATH: 'C:\\Windows\\System32', USERPROFILE: 'C:\\Users\\u' };

  it.each([
    [undefined, 'JUPYTER_TOKEN/u'],
    ['', 'JUPYTER_TOKEN/u'],
    [':::', 'JUPYTER_TOKEN/u'],
    ['FOO/u:BAR/p', 'FOO/u:BAR/p:JUPYTER_TOKEN/u'],
    [':FOO/u::BAR/p:', 'FOO/u:BAR/p:JUPYTER_TOKEN/u'],
    ['FOO/u:JUPYTER_TOKEN/u', 'FOO/u:JUPYTER_TOKEN/u'],
    ['JUPYTER_TOKEN/u:FOO/u', 'JUPYTER_TOKEN/u:FOO/u'],
    ['JUPYTER_TOKEN/w:FOO/u', 'JUPYTER_TOKEN/u:FOO/u'],
    ['JUPYTER_TOKEN/p', 'JUPYTER_TOKEN/u'],
    ['JUPYTER_TOKEN/l', 'JUPYTER_TOKEN/u'],
    ['JUPYTER_TOKEN/pu', 'JUPYTER_TOKEN/u'],
    ['JUPYTER_TOKEN', 'JUPYTER_TOKEN/u'],
    ['jupyter_token/u', 'JUPYTER_TOKEN/u'],
    ['Jupyter_Token/w:FOO/u:jupyter_token/l', 'JUPYTER_TOKEN/u:FOO/u'],
    ['MY_JUPYTER_TOKEN/u', 'MY_JUPYTER_TOKEN/u:JUPYTER_TOKEN/u']
  ])('withWslEnvToken(%j) -> %s', (input, expected) => {
    expect(withWslEnvToken(input)).toBe(expected);
  });

  it.each([EngineType.Docker, EngineType.Podman])(
    'sets WSLENV=JUPYTER_TOKEN/u on Windows for %s when no WSLENV exists',
    engine => {
      const env = buildLaunchEnv(
        {},
        TOKEN,
        'C:\\cfg',
        'C:\\ws',
        base,
        'win32',
        engine
      );
      expect(env.JUPYTER_TOKEN).toBe(TOKEN);
      expect(env.WSLENV).toBe('JUPYTER_TOKEN/u');
    }
  );

  it('preserves existing system WSLENV and handles mixed/lower case keys on Windows', () => {
    const upper = buildLaunchEnv(
      {},
      TOKEN,
      'C:\\cfg',
      'C:\\ws',
      { ...base, WSLENV: 'WT_SESSION:USERPROFILE/p' },
      'win32',
      EngineType.Docker
    );
    expect(upper.WSLENV).toBe('WT_SESSION:USERPROFILE/p:JUPYTER_TOKEN/u');

    const lower = buildLaunchEnv(
      {},
      TOKEN,
      'C:\\cfg',
      'C:\\ws',
      { ...base, wslenv: 'WT_SESSION' },
      'win32',
      EngineType.Podman
    );
    expect(lower.WSLENV).toBe('WT_SESSION:JUPYTER_TOKEN/u');
    expect(lower.wslenv).toBeUndefined();
    expect(Object.keys(lower).filter(k => /^wslenv$/i.test(k))).toEqual([
      'WSLENV'
    ]);
  });

  it('keeps user serverEnvVars WSLENV entries and prevents removing or downgrading JUPYTER_TOKEN/u', () => {
    const kept = buildLaunchEnv(
      { wslenv: 'CUSTOM_VAR/u' },
      TOKEN,
      'C:\\cfg',
      'C:\\ws',
      { ...base, WslEnv: 'SYS_VAR/u' },
      'win32',
      EngineType.Docker
    );
    expect(kept.WSLENV).toBe('CUSTOM_VAR/u:JUPYTER_TOKEN/u');
    expect(Object.keys(kept).filter(k => /^wslenv$/i.test(k))).toEqual([
      'WSLENV'
    ]);

    const cleared = buildLaunchEnv(
      { WSLENV: '' },
      TOKEN,
      'C:\\cfg',
      'C:\\ws',
      { ...base, WSLENV: 'SYS_VAR/u' },
      'win32',
      EngineType.Docker
    );
    expect(cleared.WSLENV).toBe('JUPYTER_TOKEN/u');

    const downgraded = buildLaunchEnv(
      { wslenv: 'JUPYTER_TOKEN/w:CUSTOM/p', ['jupyter_token']: 'wrong' },
      TOKEN,
      'C:\\cfg',
      'C:\\ws',
      { ...base, ['Jupyter_Token']: 'stale' },
      'win32',
      EngineType.Podman
    );
    expect(downgraded.WSLENV).toBe('JUPYTER_TOKEN/u:CUSTOM/p');
    expect(downgraded.JUPYTER_TOKEN).toBe(TOKEN);
    expect(
      Object.keys(downgraded).filter(k => /^jupyter_token$/i.test(k))
    ).toEqual(['JUPYTER_TOKEN']);
  });

  it('does not add or modify WSLENV for TinyRange on Windows', () => {
    const noExisting = buildLaunchEnv(
      {},
      TOKEN,
      'C:\\cfg',
      'C:\\ws',
      base,
      'win32',
      EngineType.TinyRange
    );
    expect(noExisting.WSLENV).toBeUndefined();

    const withExisting = buildLaunchEnv(
      {},
      TOKEN,
      'C:\\cfg',
      'C:\\ws',
      { ...base, WSLENV: 'WT_SESSION' },
      'win32',
      EngineType.TinyRange
    );
    expect(withExisting.WSLENV).toBe('WT_SESSION');
  });

  it.each(['linux', 'darwin'])(
    'does not add or modify WSLENV on %s',
    platform => {
      const noExisting = buildLaunchEnv(
        {},
        TOKEN,
        '/cfg',
        '/ws',
        { PATH: '/usr/bin' },
        platform,
        EngineType.Docker
      );
      expect(noExisting.WSLENV).toBeUndefined();

      const withExisting = buildLaunchEnv(
        { wslenv: 'USER/u' },
        TOKEN,
        '/cfg',
        '/ws',
        { PATH: '/usr/bin', WSLENV: 'SYS/u' },
        platform,
        EngineType.Podman
      );
      expect(withExisting.WSLENV).toBe('SYS/u');
      expect(withExisting.wslenv).toBe('USER/u');
    }
  );

  it('ignores serverEnvVars placed in a project desktop-settings.json', () => {
    const { tmpdir } = jest.requireActual('os');
    const dir = fs.mkdtempSync(path.join(tmpdir(), 'ws-wslenv-'));
    try {
      const cfgDir = path.join(dir, '.jupyter');
      fs.mkdirSync(cfgDir, { recursive: true });
      fs.writeFileSync(
        path.join(cfgDir, 'desktop-settings.json'),
        JSON.stringify({
          serverEnvVars: { WSLENV: '', JUPYTER_TOKEN: 'from-project' }
        })
      );
      const ws = new WorkspaceSettings(dir);
      expect(ws.getValue(SettingType.serverEnvVars)).toEqual(
        userSettings.getValue(SettingType.serverEnvVars)
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('does not mutate baseEnv or serverEnvVars', () => {
    const parent = { ...base, wslenv: 'FOO/u' };
    const userVars = { WslEnv: 'BAR/u', ['jupyter_token']: 'x' };
    buildLaunchEnv(
      userVars,
      TOKEN,
      'C:\\cfg',
      'C:\\ws',
      parent,
      'win32',
      EngineType.Docker
    );
    expect(parent).toEqual({ ...base, wslenv: 'FOO/u' });
    expect(userVars).toEqual({ WslEnv: 'BAR/u', ['jupyter_token']: 'x' });
  });
});

onUnix(
  'JupyterServer.start forwards WSLENV on win32 without leaking the token',
  () => {
    let home: string;
    let jupyter: http.Server;
    let originalResourcesPath: string | undefined;

    beforeEach(async () => {
      const { tmpdir } = jest.requireActual('os');
      home = fs.realpathSync(
        fs.mkdtempSync(path.join(tmpdir(), 'win-wslenv-'))
      );
      fs.mkdirSync(path.join(home, 'tmp'));
      (os.tmpdir as jest.Mock).mockReturnValue(path.join(home, 'tmp'));
      (os.homedir as jest.Mock).mockReturnValue(home);
      jest.spyOn(app, 'getPath').mockReturnValue(home);
      originalResourcesPath = (process as any).resourcesPath;
      (process as any).resourcesPath = '/opt';
      ((spawn as unknown) as jest.Mock).mockReset();
      jupyter = http.createServer((_req, res) => res.end());
      await new Promise<void>(resolve =>
        jupyter.listen(0, '127.0.0.1', () => resolve())
      );
    });

    afterEach(async () => {
      if (originalResourcesPath === undefined) {
        delete (process as any).resourcesPath;
      } else {
        (process as any).resourcesPath = originalResourcesPath;
      }
      ((spawn as unknown) as jest.Mock).mockReset();
      jest.restoreAllMocks();
      await new Promise(resolve => jupyter.close(resolve));
      fs.rmSync(home, { recursive: true, force: true });
    });

    it.each([EngineType.Docker, EngineType.Podman])(
      'wires platform and %s engine into buildLaunchEnv on win32',
      async engine => {
        const platformDesc = Object.getOwnPropertyDescriptor(
          process,
          'platform'
        );
        let capturedScript = '';
        let capturedEnv: Record<string, string | undefined> = {};
        (spawn as any).mockImplementation(
          (file: string, _args: string[], options: any) => {
            capturedScript = fs.readFileSync(file, 'utf8');
            capturedEnv = options.env;
            return Object.assign(new EventEmitter() as any, {
              stdout: Object.assign(new EventEmitter(), {
                setEncoding: jest.fn()
              }),
              stderr: Object.assign(new EventEmitter(), {
                setEncoding: jest.fn()
              }),
              kill: jest.fn()
            });
          }
        );

        const values: { [key: string]: any } = {
          [SettingType.engineType]: engine,
          [SettingType.serverArgs]: '',
          [SettingType.overrideDefaultServerArgs]: false,
          [SettingType.neurodesktopStorageDirectory]: home,
          [SettingType.serverEnvVars]: { wslenv: 'EXISTING/u' }
        };
        for (const prototype of [userSettings, WorkspaceSettings.prototype]) {
          jest
            .spyOn(prototype as any, 'getValue')
            .mockImplementation(function (key: any) {
              return key in values
                ? values[key]
                : getUserSetting.call(userSettings, key);
            });
        }

        Object.defineProperty(process, 'platform', {
          value: 'win32',
          configurable: true
        });
        try {
          const server = new JupyterServer(
            {
              workingDirectory: home,
              containerConfigName: 'neurodesk',
              port: (jupyter.address() as AddressInfo).port
            } as any,
            {
              setChildProcessLog: () => undefined,
              setProgress: () => undefined
            } as any
          );
          const { token } = await server.start();
          expect(capturedEnv.JUPYTER_TOKEN).toBe(token);
          expect(capturedEnv.WSLENV).toBe('EXISTING/u:JUPYTER_TOKEN/u');
          expect(capturedEnv.wslenv).toBeUndefined();
          expect(capturedScript).toContain(' -e JUPYTER_TOKEN ');
          expect(capturedScript).not.toContain(token);
        } finally {
          if (platformDesc) {
            Object.defineProperty(process, 'platform', platformDesc);
          }
        }
      }
    );
  }
);
