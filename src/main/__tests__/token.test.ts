/**
 * Other users of a computer can read the arguments of each program, so the
 * token of a desktop must be in no script and in no log.
 */
jest.mock('child_process', () => ({
  ...jest.requireActual('child_process'),
  execFile: jest.fn(),
  execFileSync: jest.fn(() => ''),
  execSync: jest.fn(() => '')
}));

// The default storage folder must never be the one of the real user.
jest.mock('os', () => ({
  ...jest.requireActual('os'),
  homedir: jest.fn(() => '/nonexistent'),
  tmpdir: jest.fn()
}));

jest.mock('../../package.json', () => ({ version: 'test' }), { virtual: true });
jest.mock('../noticedialog/noticedialog', () => ({ showNotice: jest.fn() }));

import { execFile } from 'child_process';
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
import { JupyterServer } from '../server';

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
    (execFile as any).mockImplementation((file: string, options: any) => {
      const tokenFile = path.join(path.dirname(file), 'token');
      launch = {
        file,
        script: fs.readFileSync(file, 'utf8'),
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
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        kill: jest.fn()
      });
      return child;
    });
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await new Promise(resolve => jupyter.close(resolve));
    fs.rmSync(home, { recursive: true, force: true });
  });

  function createServer(engine: string) {
    const values: { [key: string]: any } = {
      [SettingType.engineType]: engine,
      [SettingType.serverArgs]: '',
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
          `--mount ${path.dirname(launch.file)}:/run/sciget-launch `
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
    await createServer('tinyrange').server.start();
    const folder = path.dirname(launch.file);
    expect(folder).not.toContain(':');
    expect(launch.script).toContain(`--mount ${folder}:/run/sciget-launch `);
    fs.rmdirSync(folder);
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

  it('is deleted when a start fails', async () => {
    isUp = false;
    const failure = createServer('tinyrange').server.start();
    failure.catch(() => undefined);
    while (!launch) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    child.emit('exit', 1, null);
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
      const link = `lab?token=${launch.env.JUPYTER_TOKEN}`;
      child.stdout.emit('data', `out ${link}`);
      child.stderr.emit('data', `panic: ${link}`);
      child.emit('exit', 1, null);
      const text = [await failure, ...logged, ...shown].join('\n');
      expect(shown).toEqual([
        'out lab?token=<token>',
        'panic: lab?token=<token>'
      ]);
      expect(text).not.toContain(launch.env.JUPYTER_TOKEN);
    }
  );
});
