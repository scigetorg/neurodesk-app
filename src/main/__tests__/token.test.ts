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
  execFile: jest.fn((_cmd, _opts, done) => done?.(null, '', '')),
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
  JupyterServerFactory
} from '../server';

const getUserSetting = userSettings.getValue;
const isRealWin = process.platform === 'win32';
const launchScriptName = isRealWin ? 'launch.bat' : 'launch.sh';

describe('the token of a desktop', () => {
  let home: string;
  let jupyter: http.Server;
  let launch: { file: string; script: string; env: any; token: string };
  let child: any;
  let isUp: boolean;
  let spawned: Promise<void>;
  const modeOf = (file: string) => fs.statSync(file).mode & 0o777;
  const tokenDirectory = (script: string) => {
    const mount = /--mount (?:"([^"]+)"|(\S+)):\/run\/sciget-token /.exec(
      script
    );
    return mount?.[1] ?? mount?.[2];
  };

  beforeEach(async () => {
    isUp = true;
    let notifySpawn: () => void;
    spawned = new Promise(resolve => (notifySpawn = resolve));
    const { tmpdir } = jest.requireActual('os');
    home = fs.realpathSync.native(
      fs.mkdtempSync(path.join(tmpdir(), 'token-'))
    );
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
      (_command: string, _args: string[], options: any) => {
        const file = options.env.SCIGET_LAUNCH_SCRIPT;
        const script = fs.readFileSync(file, 'utf8');
        const tokenFile = path.join(
          tokenDirectory(script) ?? path.dirname(file),
          'token'
        );
        launch = {
          file,
          script,
          env: options.env,
          token: fs.existsSync(tokenFile)
            ? fs.readFileSync(tokenFile, 'utf8')
            : ''
        };
        if (!isRealWin) {
          if (launch.token) {
            expect(modeOf(tokenFile)).toBe(0o600);
          }
          if (process.platform !== 'win32') expect(modeOf(file)).toBe(0o700);
          expect(modeOf(path.dirname(file))).toBe(0o700);
        }
        child = Object.assign(new EventEmitter() as any, {
          stdout: Object.assign(new EventEmitter(), { setEncoding: jest.fn() }),
          stderr: Object.assign(new EventEmitter(), { setEncoding: jest.fn() }),
          kill: jest.fn()
        });
        notifySpawn();
        return child;
      }
    );
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await new Promise(resolve => jupyter.close(resolve));
    fs.rmSync(home, { recursive: true, force: true });
  });

  function createServer(
    engine: string,
    isReplaced = false,
    env: Record<string, string> = {}
  ) {
    const values: { [key: string]: any } = {
      [SettingType.engineType]: engine,
      [SettingType.serverArgs]: '',
      [SettingType.overrideDefaultServerArgs]: isReplaced,
      [SettingType.neurodesktopStorageDirectory]: path.join(home, 'storage'),
      [SettingType.serverEnvVars]: { JUPYTER_TOKEN: 'from-settings', ...env }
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
        const expectedDir = isRealWin
          ? path.dirname(launch.file).replace(/\\/g, '//')
          : path.dirname(launch.file);
        expect(tokenDirectory(launch.script)).toBe(expectedDir);
      } else {
        expect(launch.token).toBe('');
        expect(launch.script).toContain(' -e JUPYTER_TOKEN ');
      }
      expect(fs.readdirSync(path.dirname(launch.file))).toEqual([]);
    }
  );

  (isRealWin ? it.skip : it)(
    'is handed over also if the temporary folder has a colon',
    async () => {
      fs.mkdirSync(path.join(home, 'a:b'));
      (os.tmpdir as jest.Mock).mockReturnValue(path.join(home, 'a:b'));
      const { token } = await createServer('tinyrange').server.start();
      // The script stays, because /tmp may not allow programs.
      expect(launch.file).toContain('a:b');
      const folder = tokenDirectory(launch.script)!;
      try {
        expect(folder).not.toContain(':');
        expect(launch.token).toBe(`${token}\n`);
        expect(fs.readdirSync(folder)).toEqual([]);
      } finally {
        fs.rmSync(folder, { recursive: true, force: true });
      }
    }
  );

  it('is in no file if the server arguments are replaced', async () => {
    await createServer('tinyrange', true).server.start();
    expect(launch.token).toBe('');
    expect(launch.script).not.toContain('/run/sciget-token');
  });

  it('may stay behind without ending the desktop', async () => {
    isUp = false;
    const { server, logged } = createServer('tinyrange');
    const started = server.start();
    await spawned;
    // A folder can't be deleted like a file.
    const file = path.join(path.dirname(launch.file), 'token');
    fs.rmSync(file);
    fs.mkdirSync(file);
    isUp = true;
    const info = await started;
    expect(info.token).toBe(launch.env.JUPYTER_TOKEN);
    expect(server.stopping).toBe(false);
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
    await spawned;
    fail();
    await expect(failure).rejects.toThrow();
    expect(fs.readdirSync(path.dirname(launch.file))).toEqual([
      launchScriptName
    ]);
  });

  it.each(['docker', 'tinyrange'])(
    'is not in the messages of a failed start (%s)',
    async engine => {
      isUp = false;
      const { server, logged, shown } = createServer(engine);
      const failure = server.start().catch(error => String(error));
      await spawned;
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
      if (String(args[0]).endsWith(launchScriptName)) {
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
    await item.server.started;
    expect(launch.env.JUPYTER_TOKEN).toBe(`jlab:srvr:${secret}`);
    expect(logged.join('\n')).not.toContain(secret);
  });

  it.each([EngineType.Docker, EngineType.Podman])(
    'forwards the Windows token to %s through WSL without embedding it in the batch file',
    async engine => {
      const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
      Object.defineProperty(process, 'platform', { value: 'win32' });
      try {
        const { server } = createServer(engine, false, {
          wslenv: 'EXISTING/u'
        });
        const { token } = await server.start();
        expect(launch.env.JUPYTER_TOKEN).toBe(token);
        expect(launch.env.WSLENV).toBe('EXISTING/u:JUPYTER_TOKEN/u');
        expect(launch.env.wslenv).toBeUndefined();
        expect(launch.script).toContain(' -e JUPYTER_TOKEN ');
        expect(launch.script).not.toContain(token);
      } finally {
        Object.defineProperty(process, 'platform', platform);
      }
    }
  );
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

  it('replaces stale token values and conflicting flags without affecting the parent environment', () => {
    const parent = { ...base, WslEnv: 'SYSTEM/p', ['Jupyter_Token']: 'stale' };
    const custom = {
      wslenv:
        ':OTHER/p:Jupyter_Token/w::MY_JUPYTER_TOKEN/u:jupyter_token/l:JUPYTER_TOKEN:',
      ['jupyter_token']: 'from settings'
    };
    const first = buildLaunchEnv(
      Object.freeze(custom),
      TOKEN,
      'C:\\cfg',
      'C:\\ws',
      Object.freeze(parent),
      'win32',
      EngineType.Podman
    );
    expect(first.WSLENV).toBe('OTHER/p:JUPYTER_TOKEN/u:MY_JUPYTER_TOKEN/u');
    expect(first.JUPYTER_TOKEN).toBe(TOKEN);
    expect(Object.keys(first).filter(k => /^jupyter_token$/i.test(k))).toEqual([
      'JUPYTER_TOKEN'
    ]);
    expect(Object.keys(first).filter(k => /^wslenv$/i.test(k))).toEqual([
      'WSLENV'
    ]);

    const second = buildLaunchEnv(
      {},
      'next-token',
      'C:\\cfg',
      'C:\\ws',
      parent,
      'win32',
      EngineType.Docker
    );
    expect(second.WSLENV).toBe('SYSTEM/p:JUPYTER_TOKEN/u');
    expect(second.JUPYTER_TOKEN).toBe('next-token');
    expect(first.JUPYTER_TOKEN).toBe(TOKEN);
  });

  it('still forwards the token when the user clears the inherited WSL entries', () => {
    const env = buildLaunchEnv(
      { WSLENV: '' },
      TOKEN,
      'C:\\cfg',
      'C:\\ws',
      { ...base, WSLENV: 'SYSTEM/p' },
      'win32',
      EngineType.Docker
    );
    expect(env.WSLENV).toBe('JUPYTER_TOKEN/u');
    expect(env.JUPYTER_TOKEN).toBe(TOKEN);
  });

  it('preserves WSL settings for TinyRange, which gets its token from a mounted file', () => {
    const env = buildLaunchEnv(
      {},
      TOKEN,
      'C:\\cfg',
      'C:\\ws',
      { ...base, WSLENV: 'WT_SESSION' },
      'win32',
      EngineType.TinyRange
    );
    expect(env.WSLENV).toBe('WT_SESSION');
  });

  it('keeps case-sensitive Unix variables separate from WSL forwarding', () => {
    const env = buildLaunchEnv(
      { wslenv: 'USER/u' },
      TOKEN,
      '/cfg',
      '/ws',
      { WSLENV: 'SYS/u' },
      'linux',
      EngineType.Podman
    );
    expect(env).toMatchObject({
      WSLENV: 'SYS/u',
      wslenv: 'USER/u',
      JUPYTER_TOKEN: TOKEN
    });
  });
});
