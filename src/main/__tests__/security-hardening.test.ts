import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { app, ipcMain, shell } from 'electron';
import { EventManager } from '../eventmanager';
import { EventTypeMain } from '../eventtypes';
import {
  ContainerCatalog,
  resolveCatalogPublicKeyPem,
  verifyCatalogSignature
} from '../config/containerCatalog';
import { sanitizeRecentRemoteUrl } from '../config/appdata';
import {
  isTrustedRegistry,
  validateCatalogEntry
} from '../config/containerCatalogSchema';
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
  detectRootlessDocker,
  detectSharedHost,
  generateLaunchScript,
  parseOsReleaseVersion,
  redactLaunchScriptForLog,
  resolveContainerName,
  storageDirectoryModeForEngine,
  validateHostPath
} from '../server';
import {
  attachInternalViewNavigationGuard,
  configureSessionPermissions,
  escapeHtml,
  fixDarwinPath,
  INTERNAL_VIEW_CSP,
  isAllowedHttpUrl,
  isPermissionAllowed,
  isSameServerOrigin,
  redactUrlForLog,
  writePrivateFileSync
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
      detectSharedHost(('docker; id' as unknown) as EngineType, 'app')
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

describe('Session permissions policy', () => {
  it('allows only clipboard and fullscreen on http/https origins', () => {
    expect(
      isPermissionAllowed('clipboard-sanitized-write', 'http://127.0.0.1:8888')
    ).toBe(true);
    expect(
      isPermissionAllowed('clipboard-read', 'https://play.neurodesk.org/lab')
    ).toBe(true);
    expect(
      isPermissionAllowed('fullscreen', 'https://play.neurodesk.org/lab')
    ).toBe(true);

    expect(isPermissionAllowed('media', 'https://play.neurodesk.org/lab')).toBe(
      false
    );
    expect(
      isPermissionAllowed('geolocation', 'https://play.neurodesk.org/lab')
    ).toBe(false);
    expect(isPermissionAllowed('usb', 'http://127.0.0.1:8888')).toBe(false);
    expect(isPermissionAllowed('notifications', 'http://127.0.0.1:8888')).toBe(
      false
    );
    expect(
      isPermissionAllowed('clipboard-sanitized-write', 'file:///etc/passwd')
    ).toBe(false);
    expect(isPermissionAllowed('fullscreen', 'data:text/html,hi')).toBe(false);
  });

  it('installs request and check handlers on Electron sessions', () => {
    let requestHandler: any;
    let checkHandler: any;
    const fakeSession = {
      setPermissionRequestHandler: jest.fn(fn => {
        requestHandler = fn;
      }),
      setPermissionCheckHandler: jest.fn(fn => {
        checkHandler = fn;
      })
    };

    configureSessionPermissions((fakeSession as unknown) as Electron.Session);

    const cb = jest.fn();
    requestHandler({ getURL: () => 'http://127.0.0.1:8888/lab' }, 'media', cb, {
      requestingUrl: 'http://127.0.0.1:8888/lab'
    });
    expect(cb).toHaveBeenCalledWith(false);

    cb.mockClear();
    requestHandler(
      { getURL: () => 'http://127.0.0.1:8888/lab' },
      'clipboard-sanitized-write',
      cb,
      { requestingUrl: 'http://127.0.0.1:8888/lab' }
    );
    expect(cb).toHaveBeenCalledWith(true);

    expect(
      checkHandler(
        { getURL: () => 'https://play.neurodesk.org/lab' },
        'geolocation',
        'https://play.neurodesk.org'
      )
    ).toBe(false);
    expect(
      checkHandler(
        { getURL: () => 'https://play.neurodesk.org/lab' },
        'fullscreen',
        'https://play.neurodesk.org'
      )
    ).toBe(true);

    // Cross-origin iframe inside a Jupyter notebook must be denied clipboard/fullscreen
    cb.mockClear();
    requestHandler(
      { getURL: () => 'http://127.0.0.1:8888/lab' },
      'clipboard-read',
      cb,
      { requestingUrl: 'https://untrusted-iframe.example/widget' }
    );
    expect(cb).toHaveBeenCalledWith(false);
    expect(
      checkHandler(
        { getURL: () => 'http://127.0.0.1:8888/lab' },
        'clipboard-sanitized-write',
        'https://untrusted-iframe.example'
      )
    ).toBe(false);
  });
});

describe('Per-engine Linux permissions and OS release parsing', () => {
  it('uses 0o700 only for rootful Docker and 0o777 for rootless Docker, Podman, and TinyRange', () => {
    expect(storageDirectoryModeForEngine(EngineType.Docker, false)).toBe(0o700);
    expect(storageDirectoryModeForEngine(EngineType.Docker, true)).toBe(0o777);
    expect(storageDirectoryModeForEngine(EngineType.Podman, false)).toBe(0o777);
    expect(storageDirectoryModeForEngine(EngineType.TinyRange, false)).toBe(
      0o777
    );
  });

  it('detects rootless Docker via docker info SecurityOptions on Linux', () => {
    const childProcess = require('child_process');
    const spy = jest
      .spyOn(childProcess, 'execFileSync')
      .mockReturnValue('[name=seccomp name=rootless]\n');
    try {
      expect(detectRootlessDocker('linux')).toBe(true);
      expect(detectRootlessDocker('darwin')).toBe(false);
      spy.mockReturnValue('[name=apparmor name=seccomp]\n');
      expect(detectRootlessDocker('linux')).toBe(false);
      spy.mockImplementation(() => {
        throw new Error('docker not running');
      });
      expect(detectRootlessDocker('linux')).toBe(false);
    } finally {
      spy.mockRestore();
    }
  });

  it('parses /etc/os-release VERSION_ID without spawning a shell', () => {
    expect(
      parseOsReleaseVersion('NAME="Ubuntu"\nVERSION_ID="24.04"\nID=ubuntu\n')
    ).toBe('2404');
    expect(parseOsReleaseVersion('VERSION_ID="22.04.4"\n')).toBe('2204');
    expect(parseOsReleaseVersion('NAME="Debian"\nVERSION_ID="12"\n')).toBe('');
  });
});

describe('Catalog trust: digest pinning, signature verification, and registry trust', () => {
  const sampleDigest = 'sha256:' + 'a'.repeat(64);
  const sampleEntry = {
    title: 'neurodesk',
    description: 'Neuroimaging tools',
    registry: 'docker.io/vnmd/neurodesktop',
    defaultVersion: '2026-09-23',
    defaultDigest: sampleDigest,
    containerName: 'neurodeskapp',
    volumeMount: 'neurodesk-home',
    defaultStorageMount: 'neurodesktop-storage'
  };

  it('validates optional defaultDigest and pins default image reference', () => {
    expect(validateCatalogEntry('neurodesk', sampleEntry).ok).toBe(true);
    expect(
      validateCatalogEntry('neurodesk', {
        ...sampleEntry,
        defaultDigest: 'sha256:short'
      }).ok
    ).toBe(false);

    const pinned = new ContainerConfigParser(BASE_CONFIG_PATH, sampleEntry);
    expect(pinned.getImageName()).toBe(
      `docker.io/vnmd/neurodesktop:2026-09-23@${sampleDigest}`
    );
    expect(pinned.getImageName(false)).toBe(
      'docker.io/vnmd/neurodesktop:2026-09-23'
    );
    const tinyrangeScript = generateLaunchScript({
      parser: pinned,
      engineType: EngineType.TinyRange,
      platform: 'linux',
      port: 8888,
      token: 'jlab:srvr:abc',
      cvmfsMode: 'false',
      osVersion: '',
      tinyrangePath: '/opt/tinyrange'
    });
    expect(tinyrangeScript).toContain(
      '--oci docker.io/vnmd/neurodesktop:2026-09-23'
    );
    expect(tinyrangeScript).not.toContain(`@${sampleDigest}`);

    // Overriding to another version drops the default digest
    const customTag = new ContainerConfigParser(
      BASE_CONFIG_PATH,
      sampleEntry,
      '2025-12-20'
    );
    expect(customTag.getImageName()).toBe(
      'docker.io/vnmd/neurodesktop:2025-12-20'
    );
  });

  it('verifies Ed25519 catalog signatures and rejects tampered payloads', async () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const publicKeyPem = publicKey.export({
      type: 'spki',
      format: 'pem'
    }) as string;
    const payload = JSON.stringify({
      schemaVersion: 1,
      domains: {
        neurodesk: sampleEntry
      }
    });
    const validSig = crypto
      .sign(null, Buffer.from(payload, 'utf8'), privateKey)
      .toString('base64');

    expect(verifyCatalogSignature(payload, validSig, publicKeyPem)).toBe(true);
    expect(verifyCatalogSignature(payload + ' ', validSig, publicKeyPem)).toBe(
      false
    );
    expect(verifyCatalogSignature(payload, 'not-a-sig', publicKeyPem)).toBe(
      false
    );

    const bundledDir = path.resolve(__dirname, '../../../container_installer');
    const url = 'https://apps-catalog.example/domains.json';

    // Tampered signature must keep bundled snapshot
    const rejectedCatalog = new ContainerCatalog({
      url,
      bundledDir,
      appVersion: '2.2.0',
      publicKeyPem,
      fetchText: async target =>
        target === url ? payload : Buffer.alloc(64, 0).toString('base64')
    });
    await rejectedCatalog.refresh({ force: true });
    expect(rejectedCatalog.getSource()).toBe('bundled');

    // Valid signature loads remote snapshot
    const acceptedCatalog = new ContainerCatalog({
      url,
      bundledDir,
      appVersion: '2.2.0',
      publicKeyPem,
      fetchText: async target => (target === url ? payload : validSig)
    });
    await acceptedCatalog.refresh({ force: true });
    expect(acceptedCatalog.getSource()).toBe('remote');
  });

  it('identifies official Neurodesk/Sciget container registries', () => {
    expect(isTrustedRegistry('docker.io/vnmd/neurodesktop')).toBe(true);
    expect(isTrustedRegistry('ghcr.io/neurodesk/neurodesktop')).toBe(true);
    expect(isTrustedRegistry('ghcr.io/scigetorg/microscopy')).toBe(true);
    expect(isTrustedRegistry('evil.registry.example/vnmd/neurodesktop')).toBe(
      false
    );
  });
});

describe('Packaging and supply-chain invariants', () => {
  const rootDir = path.resolve(__dirname, '../../..');

  it('configures Electron security fuses in package.json', () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8')
    );
    expect(pkg.build.electronFuses).toMatchObject({
      runAsNode: false,
      enableCookieEncryption: true,
      enableNodeOptionsEnvironmentVariable: false,
      enableNodeCliInspectArguments: false,
      enableEmbeddedAsarIntegrityValidation: true,
      onlyLoadAppFromAsar: true,
      grantFileProtocolExtraPrivileges: false
    });
  });

  it('pins SHA-256 checksums for the configured tinyrange_version', () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8')
    );
    const checksums = JSON.parse(
      fs.readFileSync(
        path.join(rootDir, 'scripts/tinyrange-checksums.json'),
        'utf8'
      )
    );
    const entry = checksums[pkg.tinyrange_version];
    expect(entry).toBeDefined();
    for (const target of [
      'darwin-arm64',
      'linux-amd64',
      'linux-arm64',
      'windows-amd64'
    ]) {
      expect(entry[target]).toMatch(/^[a-f0-9]{64}$/);
    }
  });

  it('excludes dangerous macOS entitlements from entitlements.plist', () => {
    const plist = fs.readFileSync(
      path.join(rootDir, 'dist-resources/darwin/entitlements.plist'),
      'utf8'
    );
    expect(plist).not.toContain(
      'com.apple.security.cs.allow-dyld-environment-variables'
    );
    expect(plist).not.toContain('com.apple.security.cs.debugger');
    expect(plist).not.toContain('com.apple.security.automation.apple-events');
  });

  it('embeds defense-in-depth CSP in internal UI views', () => {
    expect(INTERNAL_VIEW_CSP).toContain("default-src 'none'");
    expect(INTERNAL_VIEW_CSP).toContain("connect-src 'none'");
    expect(INTERNAL_VIEW_CSP).toContain("form-action 'none'");

    for (const relPath of [
      'src/main/dialog/themedview.ts',
      'src/main/dialog/themedwindow.ts',
      'src/main/welcomeview/welcomeview.ts'
    ]) {
      const src = fs.readFileSync(path.join(rootDir, relPath), 'utf8');
      expect(src).toContain('INTERNAL_VIEW_CSP');
    }

    const titlebar = fs.readFileSync(
      path.join(rootDir, 'src/main/titlebarview/titlebar.html'),
      'utf8'
    );
    expect(titlebar).toContain('http-equiv="Content-Security-Policy"');
    expect(titlebar).toContain("connect-src 'none'");
  });
});

describe('Phase 3 hardening helpers', () => {
  it('fixDarwinPath is a no-op off macOS', () => {
    const env: NodeJS.ProcessEnv = { PATH: '/usr/bin' };
    const execMock = jest.fn();
    fixDarwinPath({
      platform: 'linux',
      env,
      execFileSyncFn: execMock as any
    });
    expect(execMock).not.toHaveBeenCalled();
    expect(env.PATH).toBe('/usr/bin');
  });

  it('fixDarwinPath resolves login-shell PATH on macOS and ignores relative SHELL', () => {
    const env: NodeJS.ProcessEnv = {
      SHELL: 'evil-relative-shell',
      PATH: '/usr/bin'
    };
    const execMock = jest
      .fn()
      .mockReturnValue(
        'banner\n__SCIGET_SHELL_ENV_BOUNDARY__\n\u001b[0mPATH=/opt/homebrew/bin:/usr/local/bin:/usr/bin\n__SCIGET_SHELL_ENV_BOUNDARY__\n'
      );

    fixDarwinPath({
      platform: 'darwin',
      env,
      execFileSyncFn: execMock as any
    });

    expect(execMock).toHaveBeenCalledWith(
      '/bin/zsh',
      expect.any(Array),
      expect.objectContaining({ timeout: 5000 })
    );
    expect(env.PATH).toBe('/opt/homebrew/bin:/usr/local/bin:/usr/bin');
    expect(env.PATH).not.toContain('./node_modules/.bin');
  });

  it('fixDarwinPath falls back to standard macOS binary directories when shell fails', () => {
    const env: NodeJS.ProcessEnv = { PATH: '/usr/bin' };
    const execMock = jest.fn().mockImplementation(() => {
      throw new Error('ETIMEDOUT');
    });

    fixDarwinPath({
      platform: 'darwin',
      env,
      execFileSyncFn: execMock as any
    });

    expect(env.PATH).toContain('/opt/homebrew/bin');
    expect(env.PATH).toContain('/usr/local/bin');
    expect(env.PATH).not.toContain('./node_modules/.bin');
  });

  it('sanitizeRecentRemoteUrl strips embedded credentials and token params', () => {
    expect(
      sanitizeRecentRemoteUrl(
        'https://alice:s3cr3t@hub.example.org:8888/lab?token=abc123&view=main&AUTH_TOKEN=xyz'
      )
    ).toBe('https://hub.example.org:8888/lab?view=main');
  });

  it('writePrivateFileSync writes and tightens permissions to 0o600 on POSIX', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'neurodesk-priv-'));
    try {
      const target = path.join(dir, 'secret.json');
      fs.writeFileSync(target, '{}', { mode: 0o644 });
      writePrivateFileSync(target, '{"ok":true}');
      expect(fs.readFileSync(target, 'utf8')).toBe('{"ok":true}');
      if (process.platform !== 'win32') {
        expect(fs.statSync(target).mode & 0o777).toBe(0o600);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('resolveCatalogPublicKeyPem loads from env var or bundled key file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'neurodesk-key-'));
    try {
      const pemPath = path.join(dir, 'catalog-public-key.pem');
      expect(resolveCatalogPublicKeyPem({ env: {} }, pemPath)).toBeUndefined();

      fs.writeFileSync(pemPath, '-----BEGIN PUBLIC KEY-----\nFILE\n');
      expect(resolveCatalogPublicKeyPem({ env: {} }, pemPath)).toBe(
        '-----BEGIN PUBLIC KEY-----\nFILE'
      );

      expect(
        resolveCatalogPublicKeyPem(
          {
            env: {
              NEURODESK_CATALOG_PUBLIC_KEY:
                '-----BEGIN PUBLIC KEY-----\\nENV\\n-----END PUBLIC KEY-----'
            }
          },
          pemPath
        )
      ).toBe('-----BEGIN PUBLIC KEY-----\nENV\n-----END PUBLIC KEY-----');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
