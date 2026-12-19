import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { app, ipcMain, shell } from 'electron';
import { EventManager } from '../eventmanager';
import { EventTypeMain } from '../eventtypes';
import {
  CvmfsMode,
  EngineType,
  isValidCvmfsMode,
  isValidEngineType,
  sanitizeServerEnvVars,
  SettingType,
  UserSettings,
  WorkspaceSettings
} from '../config/settings';
import { ContainerConfigParser } from '../config/containerConfigParser';
import {
  buildSharedHostProbeCommand,
  generateLaunchScript,
  redactLaunchScriptForLog,
  resolveContainerName,
  validateHostPath
} from '../server';
import {
  attachInternalViewNavigationGuard,
  escapeHtml,
  isAllowedHttpUrl,
  isSameServerOrigin,
  redactUrlForLog
} from '../utils';

const BASE_CONFIG_PATH = path.resolve(
  __dirname,
  '../config/baseContainerConfig.yml'
);
const CONTAINER_CONFIG_PATH = path.resolve(
  __dirname,
  '../../../container_installer/neurodesk.yml'
);

describe('HTML and URL security helpers', () => {
  it('escapes HTML special characters', () => {
    expect(escapeHtml(`<img src=x onerror="alert('xss')">&`)).toBe(
      '&lt;img src=x onerror=&quot;alert(&#39;xss&#39;)&quot;&gt;&amp;'
    );
    expect(escapeHtml(null)).toBe('');
    expect(escapeHtml(undefined)).toBe('');
  });

  it('allows only http: and https: URLs with a hostname', () => {
    expect(isAllowedHttpUrl('https://play.neurodesk.org/lab')).toBe(true);
    expect(isAllowedHttpUrl('http://127.0.0.1:8888/lab?token=abc')).toBe(true);
    expect(isAllowedHttpUrl('file:///etc/passwd')).toBe(false);
    expect(isAllowedHttpUrl('javascript:alert(1)')).toBe(false);
    expect(isAllowedHttpUrl('data:text/html,<script>1</script>')).toBe(false);
    expect(isAllowedHttpUrl('not a url')).toBe(false);
    expect(isAllowedHttpUrl('')).toBe(false);
    expect(isAllowedHttpUrl(null)).toBe(false);
  });

  it('redacts query tokens and credentials from logged URLs', () => {
    expect(
      redactUrlForLog('https://alice:secret@example.org:8443/lab?token=xyz#top')
    ).toBe('https://example.org:8443/lab');
    expect(redactUrlForLog('not-a-url')).toBe('<invalid-url>');
  });

  it('checks strict server origin equality and rejects opaque origins', () => {
    expect(
      isSameServerOrigin(
        'http://127.0.0.1:8888/lab/workspaces/default',
        'http://127.0.0.1:8888/lab?token=abc'
      )
    ).toBe(true);
    expect(
      isSameServerOrigin(
        'https://evil.example/oauth',
        'http://127.0.0.1:8888/lab?token=abc'
      )
    ).toBe(false);
    expect(isSameServerOrigin('data:text/html,hi', 'data:text/html,hi')).toBe(
      false
    );
  });
});

describe('attachInternalViewNavigationGuard', () => {
  beforeEach(() => {
    (shell.openExternal as jest.Mock).mockClear();
  });

  it('prevents navigation, opens https links externally, and blocks non-http schemes and webviews', () => {
    const handlers: Record<string, (...args: any[]) => void> = {};
    let windowOpenHandler:
      | ((details: { url: string }) => { action: string })
      | null = null;
    const fakeWebContents = {
      on: jest.fn((event: string, cb: (...args: any[]) => void) => {
        handlers[event] = cb;
      }),
      setWindowOpenHandler: jest.fn(
        (cb: (details: { url: string }) => { action: string }) => {
          windowOpenHandler = cb;
        }
      )
    };

    attachInternalViewNavigationGuard(
      (fakeWebContents as unknown) as Electron.WebContents
    );

    const preventNav = jest.fn();
    handlers['will-navigate'](
      { preventDefault: preventNav },
      'https://docs.docker.com/engine/install/'
    );
    expect(preventNav).toHaveBeenCalledTimes(1);
    expect(shell.openExternal).toHaveBeenCalledWith(
      'https://docs.docker.com/engine/install/'
    );

    (shell.openExternal as jest.Mock).mockClear();
    const preventFile = jest.fn();
    handlers['will-navigate'](
      { preventDefault: preventFile },
      'file:///etc/passwd'
    );
    expect(preventFile).toHaveBeenCalledTimes(1);
    expect(shell.openExternal).not.toHaveBeenCalled();

    expect(windowOpenHandler!({ url: 'https://neurodesk.org/' })).toEqual({
      action: 'deny'
    });
    expect(shell.openExternal).toHaveBeenCalledWith('https://neurodesk.org/');

    (shell.openExternal as jest.Mock).mockClear();
    expect(windowOpenHandler!({ url: 'javascript:alert(1)' })).toEqual({
      action: 'deny'
    });
    expect(shell.openExternal).not.toHaveBeenCalled();

    const preventWebview = jest.fn();
    handlers['will-attach-webview']({ preventDefault: preventWebview });
    expect(preventWebview).toHaveBeenCalledTimes(1);
  });
});

describe('WorkspaceSettings and settings validation', () => {
  let tmpDir: string;
  let userDataDir: string;
  let workspaceDir: string;
  let getPathSpy: jest.SpyInstance;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sciget-sec-settings-'));
    userDataDir = path.join(tmpDir, 'userData');
    workspaceDir = path.join(tmpDir, 'untrusted-workspace');
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.mkdirSync(path.join(workspaceDir, '.jupyter'), { recursive: true });
    getPathSpy = jest.spyOn(app, 'getPath').mockImplementation(name => {
      if (name === 'userData') return userDataDir;
      return tmpDir;
    });
  });

  afterEach(() => {
    getPathSpy.mockRestore();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('ignores untrusted workspace overrides for launch settings and preserves existing file on save', () => {
    const wsFile = path.join(workspaceDir, '.jupyter', 'desktop-settings.json');
    const untrustedPayload = JSON.stringify({
      serverEnvVars: { BASH_ENV: '/tmp/pwn.sh', PATH: '/tmp/evil' },
      serverArgs: '/home/victim/.ssh',
      overrideDefaultServerArgs: true
    });
    fs.writeFileSync(wsFile, untrustedPayload, 'utf8');

    const ws = new WorkspaceSettings(workspaceDir);
    expect(ws.getValue(SettingType.serverEnvVars)).toEqual({});
    expect(ws.getValue(SettingType.serverArgs)).toBe('');
    expect(ws.getValue(SettingType.overrideDefaultServerArgs)).toBe(false);

    // Saving on session close must not clobber the existing file
    ws.save();
    expect(fs.readFileSync(wsFile, 'utf8')).toBe(untrustedPayload);
  });

  it('rejects invalid enum values and dangerous env keys when reading settings.json', () => {
    fs.writeFileSync(
      path.join(userDataDir, 'settings.json'),
      JSON.stringify({
        engineType: 'docker; touch /tmp/pwned',
        cvmfsMode: 'false && id',
        serverEnvVars: {
          GOOD: 'ok',
          BAD_NUM: 42,
          __proto__: 'evil'
        }
      }),
      'utf8'
    );

    const settings = new UserSettings();
    expect(settings.getValue(SettingType.engineType)).toBe(EngineType.Docker);
    expect(settings.getValue(SettingType.cvmfsMode)).toBe(CvmfsMode.Stream);
    expect(settings.getValue(SettingType.serverEnvVars)).toEqual({
      GOOD: 'ok'
    });
  });

  it('validates enum helpers and sanitizes env var maps', () => {
    expect(isValidEngineType('docker')).toBe(true);
    expect(isValidEngineType('podman')).toBe(true);
    expect(isValidEngineType('tinyrange')).toBe(true);
    expect(isValidEngineType('docker;id')).toBe(false);
    expect(isValidCvmfsMode('true')).toBe(true);
    expect(isValidCvmfsMode('false')).toBe(true);
    expect(isValidCvmfsMode('yes')).toBe(false);
    expect(sanitizeServerEnvVars(null)).toEqual({});
    expect(sanitizeServerEnvVars(['a'])).toEqual({});
    expect(
      sanitizeServerEnvVars({ A: '1', B: 2, constructor: 'x', '': 'y' })
    ).toEqual({ A: '1' });
  });
});

describe('Launch script and server command validation', () => {
  const parser = new ContainerConfigParser(
    BASE_CONFIG_PATH,
    CONTAINER_CONFIG_PATH
  );

  it('rejects host paths containing shell/batch metacharacters', () => {
    expect(() =>
      validateHostPath('/mnt/data/project one', 'linux', 'additional directory')
    ).not.toThrow();
    expect(() =>
      validateHostPath('~/neurodesktop-storage', 'linux', 'storage directory')
    ).not.toThrow();
    expect(() =>
      validateHostPath(
        'C:\\Users\\Alice\\data',
        'win32',
        'additional directory'
      )
    ).not.toThrow();

    expect(() =>
      validateHostPath('/tmp/$(id)', 'linux', 'additional directory')
    ).toThrow(/unsupported shell characters/);
    expect(() =>
      validateHostPath("/tmp/a'b", 'linux', 'additional directory')
    ).toThrow(/unsupported shell characters/);
    expect(() =>
      validateHostPath('/tmp/a;rm -rf /', 'linux', 'additional directory')
    ).toThrow(/unsupported shell characters/);
    expect(() =>
      validateHostPath('C:\\data\\%COMSPEC%', 'win32', 'additional directory')
    ).toThrow(/unsupported shell characters/);
    expect(() =>
      validateHostPath('C:\\data&calc', 'win32', 'additional directory')
    ).toThrow(/unsupported shell characters/);
  });

  it('rejects invalid engineType and cvmfsMode before generating or running commands', () => {
    expect(() =>
      buildSharedHostProbeCommand(('docker; id' as unknown) as EngineType)
    ).toThrow(/Invalid container engine type/);

    expect(() =>
      resolveContainerName(('podman && id' as unknown) as EngineType, 'app')
    ).toThrow(/Invalid container engine type/);

    expect(() =>
      generateLaunchScript({
        parser,
        engineType: ('docker; id' as unknown) as EngineType,
        platform: 'linux',
        port: 8888,
        token: 'jlab:srvr:abc',
        cvmfsMode: 'false',
        osVersion: '',
        tinyrangePath: '/opt/tinyrange'
      })
    ).toThrow(/Invalid container engine type/);

    expect(() =>
      generateLaunchScript({
        parser,
        engineType: EngineType.Docker,
        platform: 'linux',
        port: 8888,
        token: 'jlab:srvr:abc',
        cvmfsMode: 'false; id',
        osVersion: '',
        tinyrangePath: '/opt/tinyrange'
      })
    ).toThrow(/Invalid CVMFS mode/);
  });

  it('redacts the server token from logged launch scripts', () => {
    const token = 'jlab:srvr:supersecrettoken1234';
    const script = `docker run image --ServerApp.token='${token}'`;
    const redacted = redactLaunchScriptForLog(script, token);
    expect(redacted).not.toContain(token);
    expect(redacted).toContain("--ServerApp.token='<redacted>'");
  });
});

describe('EventManager sync handler cleanup', () => {
  beforeEach(() => {
    (ipcMain.handle as jest.Mock).mockClear();
    (ipcMain.removeHandler as jest.Mock).mockClear();
    (ipcMain.removeListener as jest.Mock).mockClear();
  });

  it('uses ipcMain.removeHandler for sync handlers', () => {
    const evm = new EventManager();
    const handler = jest.fn();
    evm.registerSyncEventHandler(EventTypeMain.IsDarkTheme, handler);
    evm.unregisterSyncEventHandler(EventTypeMain.IsDarkTheme, handler);
    expect(ipcMain.removeHandler).toHaveBeenCalledWith(
      EventTypeMain.IsDarkTheme
    );
    expect(ipcMain.removeListener).not.toHaveBeenCalled();

    (ipcMain.removeHandler as jest.Mock).mockClear();
    evm.registerSyncEventHandler(EventTypeMain.GetFavorites, handler);
    evm.unregisterAllSyncEventHandlers();
    expect(ipcMain.removeHandler).toHaveBeenCalledWith(
      EventTypeMain.GetFavorites
    );
  });
});

describe('customRelaunch', () => {
  it('spawns sh with shell: false and passes process.argv as positional arguments', () => {
    const childProcess = require('child_process');
    const unref = jest.fn();
    const spawnSpy = jest
      .spyOn(childProcess, 'spawn')
      .mockReturnValue({ unref } as any);
    const origArgv = process.argv;
    process.argv = ['/opt/ScigetApp/scigetapp', '/tmp/a b $(id).ipynb'];

    try {
      const { customRelaunch } = require('../utils');
      customRelaunch();

      expect(spawnSpy).toHaveBeenCalledTimes(1);
      const [cmd, args, opts] = spawnSpy.mock.calls[0];
      expect(cmd).toBe('sh');
      expect(opts).toMatchObject({ shell: false, detached: true });
      expect(args[0]).toBe('-c');
      expect(args[1]).not.toContain('$(id)');
      expect(args).toContain('/tmp/a b $(id).ipynb');
      expect(unref).toHaveBeenCalledTimes(1);
    } finally {
      process.argv = origArgv;
      spawnSpy.mockRestore();
    }
  });
});
