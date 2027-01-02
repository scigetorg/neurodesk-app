/* eslint-disable camelcase -- field names follow the NeurodeskAppX HTTP API */
import { app } from 'electron';
import log from 'electron-log';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { getNdappxBinaryPath } from '../appPaths';
import { ContainerCatalog } from '../config/containerCatalog';
import { setContainerCatalog } from '../config/catalogInstance';
import { EngineType, SettingType, userSettings } from '../config/settings';
import { EventTypeMain } from '../eventtypes';
import { DesktopRunningError, LaunchCancelledError } from '../launchErrors';
import {
  buildJupyterLabUrl,
  isNdappxSupported,
  NdappxServer,
  selectNdappxDisplayMode
} from '../ndappx/server';
import { NdappxSession } from '../ndappx/session';
import { JupyterServerFactory } from '../server';
import { ContentViewType, SessionWindow } from '../sessionwindow/sessionwindow';
import { ALLOWED_ENGINES } from '../telemetryEvents';

const FAKE = path.join(__dirname, '../../__mocks__/fake-ndappx.js');
const BUNDLED_DIR = path.join(__dirname, '../../../container_installer');

let tmpDir: string;
let storageDir: string;
let extraDir: string;
let logFile: string;
let activeServers: NdappxServer[] = [];

beforeEach(() => {
  activeServers = [];
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ndappx-server-'));
  storageDir = path.join(tmpDir, 'storage');
  extraDir = path.join(tmpDir, 'extra-data');
  fs.mkdirSync(storageDir, { recursive: true });
  fs.mkdirSync(extraDir, { recursive: true });
  logFile = path.join(tmpDir, 'requests.jsonl');

  jest.spyOn(app, 'getPath').mockReturnValue(tmpDir);
  jest.spyOn(app, 'getVersion').mockReturnValue('2.3.6');
  userSettings.setValue(SettingType.neurodesktopStorageDirectory, storageDir);
  userSettings.setValue(SettingType.serverArgs, extraDir);
  userSettings.save();
  setContainerCatalog(
    new ContainerCatalog({
      url: '',
      bundledDir: BUNDLED_DIR,
      appVersion: '2.3.6'
    })
  );
});

afterEach(async () => {
  await Promise.all(activeServers.map(s => s.stop().catch(() => undefined)));
  activeServers = [];
  setContainerCatalog(null);
  userSettings.setValue(SettingType.neurodesktopStorageDirectory, '');
  userSettings.setValue(SettingType.serverArgs, '');
  userSettings.setValue(SettingType.engineType, EngineType.Docker);
  jest.restoreAllMocks();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

function createFakeServer(
  scenario: string,
  options: {
    platform?: string;
    arch?: string;
    modeOverride?: string;
    containerConfigName?: string;
    command?: string;
  } = {}
) {
  const progressCalls: Array<{ title: string; detail: string }> = [];
  const progressView = {
    setProgress: (title: string, detail: string) =>
      progressCalls.push({ title, detail }),
    setChildProcessLog: jest.fn()
  } as any;

  const targetPlatform = options.platform ?? 'linux';
  const server = new NdappxServer(
    {
      workingDirectory: tmpDir,
      containerConfigName: options.containerConfigName ?? 'neurodesk',
      imageVersion: '2026-09-23'
    },
    progressView,
    {
      platform: targetPlatform,
      arch: options.arch ?? 'x64',
      modeOverride: options.modeOverride,
      createSession: sessionOpts =>
        new NdappxSession({
          ...sessionOpts,
          command: options.command ?? process.execPath,
          commandArgsPrefix: options.command ? [] : [FAKE],
          env: {
            ...process.env,
            FAKE_NDAPPX_SCENARIO: scenario,
            FAKE_NDAPPX_LOG: logFile,
            FAKE_NDAPPX_OS:
              targetPlatform === 'win32' ? 'windows' : targetPlatform
          },
          pollIntervalMs: 5,
          watchIntervalMs: 10,
          readyTimeoutMs: 10000
        })
    }
  );
  activeServers.push(server);
  return { server, progressCalls };
}

function recordedRequests(): any[] {
  if (!fs.existsSync(logFile)) {
    return [];
  }
  return fs
    .readFileSync(logFile, 'utf8')
    .trim()
    .split('\n')
    .map(l => JSON.parse(l));
}

describe('NdappxServer helpers', () => {
  it('detects supported host architectures and gates Windows until NEURODESK_NDAPPX_PATH is set', () => {
    expect(isNdappxSupported('darwin', 'arm64', {})).toBe(true);
    expect(isNdappxSupported('darwin', 'x64', {})).toBe(false);
    expect(isNdappxSupported('linux', 'x64', {})).toBe(true);
    expect(isNdappxSupported('linux', 'arm64', {})).toBe(true);
    expect(isNdappxSupported('win32', 'x64', {})).toBe(false);
    expect(
      isNdappxSupported('win32', 'x64', {
        NEURODESK_NDAPPX_PATH: 'C:/nd/NeurodeskAppX.exe'
      })
    ).toBe(true);
    expect(isNdappxSupported('win32', 'arm64', {})).toBe(false);
  });

  it('includes ndappx in telemetry ALLOWED_ENGINES', () => {
    expect(ALLOWED_ENGINES.has(EngineType.NeurodeskAppX)).toBe(true);
  });

  it('resolves getNdappxBinaryPath in dev, packaged, and env-override modes', () => {
    const origNodeEnv = process.env.NODE_ENV;
    const origOverride = process.env.NEURODESK_NDAPPX_PATH;
    const origResources = (process as any).resourcesPath;
    try {
      process.env.NEURODESK_NDAPPX_PATH = '/custom/NeurodeskAppX';
      expect(getNdappxBinaryPath('linux')).toBe('/custom/NeurodeskAppX');
      delete process.env.NEURODESK_NDAPPX_PATH;

      process.env.NODE_ENV = 'development';
      expect(getNdappxBinaryPath('win32')).toMatch(
        /ndappx[\\/]NeurodeskAppX\.exe$/
      );
      expect(getNdappxBinaryPath('darwin')).toMatch(
        /ndappx[\\/]NeurodeskAppX\.app[\\/]Contents[\\/]MacOS[\\/]NeurodeskAppX$/
      );
      expect(getNdappxBinaryPath('linux')).toMatch(/ndappx[\\/]NeurodeskAppX$/);

      process.env.NODE_ENV = 'production';
      Object.defineProperty(process, 'resourcesPath', {
        value: '/opt/ScigetApp/resources',
        configurable: true
      });
      expect(getNdappxBinaryPath('linux')).toBe(
        path.join('/opt/ScigetApp/resources', 'app', 'ndappx', 'NeurodeskAppX')
      );
      expect(getNdappxBinaryPath('win32')).toBe(
        path.join(
          '/opt/ScigetApp/resources',
          'app',
          'ndappx',
          'NeurodeskAppX.exe'
        )
      );
    } finally {
      if (origNodeEnv === undefined) {
        delete process.env.NODE_ENV;
      } else {
        process.env.NODE_ENV = origNodeEnv;
      }
      if (origOverride === undefined) {
        delete process.env.NEURODESK_NDAPPX_PATH;
      } else {
        process.env.NEURODESK_NDAPPX_PATH = origOverride;
      }
      Object.defineProperty(process, 'resourcesPath', {
        value: origResources,
        configurable: true
      });
    }
  });

  it('prefers jupyter_first, gates Windows without jupyter_first, and honors explicit overrides', () => {
    const both = {
      max_active_vms: 1 as const,
      native_glass: true,
      gpu_acceleration: true,
      jupyter_first: true
    };
    const glassOnly = {
      max_active_vms: 1 as const,
      native_glass: true,
      gpu_acceleration: false
    };
    expect(selectNdappxDisplayMode(both, undefined, 'linux')).toBe('lab');
    expect(selectNdappxDisplayMode(both, undefined, 'win32')).toBe('lab');
    expect(selectNdappxDisplayMode(both, 'native', 'win32')).toBe('native');
    expect(selectNdappxDisplayMode(glassOnly, undefined, 'linux')).toBe(
      'native'
    );
    expect(() =>
      selectNdappxDisplayMode(glassOnly, undefined, 'win32')
    ).toThrow(/Windows requires a build with Jupyter-first support/);
    expect(selectNdappxDisplayMode(glassOnly, 'native', 'win32')).toBe(
      'native'
    );
    expect(() =>
      selectNdappxDisplayMode(glassOnly, 'jupyter', 'linux')
    ).toThrow(/Jupyter-first/);
  });

  it('normalizes and validates loopback Jupyter URLs and port match without leaking tokens', () => {
    const token = 'c'.repeat(64);
    const url = buildJupyterLabUrl(
      { url: `http://127.0.0.1:18891/?token=${token}`, token },
      18891
    );
    expect(url.href).toBe(`http://127.0.0.1:18891/lab?token=${token}`);

    expect(() =>
      buildJupyterLabUrl(
        { url: `http://127.0.0.1:19999/?token=${token}`, token },
        18891
      )
    ).toThrow(/did not match requested port/);

    expect(() =>
      buildJupyterLabUrl(
        { url: `http://example.com:8888/?token=${token}`, token },
        8888
      )
    ).toThrow(/loopback/);
    try {
      buildJupyterLabUrl(
        { url: `http://example.com:8888/?token=${token}`, token },
        8888
      );
    } catch (err) {
      expect((err as Error).message).not.toContain(token);
    }
  });
});

describe('NdappxServer lifecycle', () => {
  it('starts in jupyter_first mode on Windows with ephemeral home, mounts, and no Glass', async () => {
    const infoLog = jest.spyOn(log, 'info').mockImplementation(() => undefined);
    const { server } = createFakeServer('windows_jupyter_first', {
      platform: 'win32',
      arch: 'x64'
    });

    const info = await server.start(18892);
    expect(info.displayMode).toBe('lab');
    expect(info.port).toBe(18892);
    expect(info.token).toMatch(/^[0-9a-f]{64}$/);
    expect(info.url?.href).toBe(
      `http://127.0.0.1:18892/lab?token=${info.token}`
    );
    expect(info.mounts).toHaveLength(2);
    expect(info.mounts[0].jupyterFolder).toBe('neurodesktop-storage');
    expect(info.mounts[1].jupyterFolder).toBe('data');
    expect(server.imageReference).toBe(
      'ghcr.io/tinyrange/neurodesktop-glass:latest-estargz'
    );

    const reqs = recordedRequests();
    const vmReq = reqs.find(r => r.method === 'POST' && r.url === '/v1/vms');
    expect(vmReq.body.home).toEqual({ mode: 'ephemeral' });
    expect(vmReq.body.jupyter).toEqual({ host_port: 18892 });
    expect(reqs.find(r => r.url === '/v1/vms/vm_1/glass')).toBeUndefined();

    // Token must never be logged.
    const loggedText = infoLog.mock.calls.flat().join('\n');
    expect(loggedText).not.toContain(info.token);

    await server.stop();
    expect(server.stopped).toBe(true);
  });

  it('falls back to native Glass mode on POSIX with per-entry persistent homeId when jupyter_first is absent', async () => {
    const { server } = createFakeServer('ok', {
      platform: 'linux',
      arch: 'x64'
    });

    const info = await server.start();
    expect(info.displayMode).toBe('native');
    expect(info.url).toBeNull();
    expect(server.status).toEqual({ state: 'open' });

    const reqs = recordedRequests();
    const vmReq = reqs.find(r => r.method === 'POST' && r.url === '/v1/vms');
    expect(vmReq.body.home).toEqual({
      mode: 'persistent',
      id: 'neurodesk-home'
    });
    expect(vmReq.body.jupyter).toBeUndefined();
    expect(reqs.find(r => r.url === '/v1/vms/vm_1/glass')).toBeDefined();

    await server.stop();
    expect(server.stopped).toBe(true);
  });

  it('fails fast on Windows when the binary lacks jupyter_first without pulling an image', async () => {
    const { server } = createFakeServer('ok', {
      platform: 'win32',
      arch: 'x64'
    });
    await expect(server.start()).rejects.toThrow(
      /Windows requires a build with Jupyter-first support/
    );
    const reqs = recordedRequests();
    expect(reqs.find(r => r.url === '/v1/images/pull')).toBeUndefined();
    expect(server.stopped).toBe(true);
  });

  it('falls back to info.defaults.image when a remote neuroimaging entry omits ndappx', async () => {
    const remoteDir = fs.mkdtempSync(path.join(tmpDir, 'remote-'));
    fs.writeFileSync(
      path.join(remoteDir, 'neuroimaging.yml'),
      [
        'title: Neuroimaging',
        'description: Neuroimaging tools',
        'registry: docker.io/vnmd/neurodesktop',
        'defaultVersion: "2026-09-23"',
        'containerName: neurodeskapp',
        'volumeMount: neurodesk-home',
        'defaultStorageMount: neurodesktop-storage'
      ].join('\n')
    );
    setContainerCatalog(
      new ContainerCatalog({
        url: '',
        bundledDir: remoteDir,
        appVersion: '2.3.6'
      })
    );

    const { server } = createFakeServer('jupyter_first', {
      containerConfigName: 'neuroimaging'
    });
    await server.start(18893);

    const pullReq = recordedRequests().find(
      r => r.method === 'POST' && r.url === '/v1/images/pull'
    );
    expect(pullReq.body.reference).toBe(
      'ghcr.io/tinyrange/neurodesktop-glass:latest-estargz'
    );
    await server.stop();
  });

  it('rejects non-default catalog entries without an ndappx block before spawning', async () => {
    const remoteDir = fs.mkdtempSync(path.join(tmpDir, 'remote-micro-'));
    fs.writeFileSync(
      path.join(remoteDir, 'microscopy.yml'),
      [
        'title: Microscopy',
        'description: Microscopy tools',
        'registry: ghcr.io/scigetorg/microdesktop',
        'defaultVersion: "2026-09-23"',
        'containerName: microscopyapp',
        'volumeMount: microscopy-home',
        'defaultStorageMount: microscopy-storage'
      ].join('\n')
    );
    setContainerCatalog(
      new ContainerCatalog({
        url: '',
        bundledDir: remoteDir,
        appVersion: '2.3.6'
      })
    );

    const { server } = createFakeServer('jupyter_first', {
      containerConfigName: 'microscopy'
    });
    await expect(server.start()).rejects.toThrow(
      /"Microscopy" is not yet supported by NeurodeskAppX/
    );
    expect(recordedRequests()).toHaveLength(0);
    expect(server.stopped).toBe(true);
  });

  it('rejects invalid or relative storage paths before spawning', async () => {
    userSettings.setValue(
      SettingType.neurodesktopStorageDirectory,
      '../relative-storage'
    );
    userSettings.save();

    const { server } = createFakeServer('jupyter_first');
    await expect(server.start()).rejects.toThrow(/storage directory/i);
    expect(recordedRequests()).toHaveLength(0);
    expect(server.stopped).toBe(true);
  });

  it('fails fast with engineMissing=true when the NeurodeskAppX binary is missing', async () => {
    const { server } = createFakeServer('ok', {
      command: path.join(tmpDir, 'missing-ndappx-binary')
    });
    const startedAt = Date.now();
    await expect(server.start()).rejects.toMatchObject({ code: 'ENOENT' });
    expect(Date.now() - startedAt).toBeLessThan(3000);
    expect(server.launchDiagnostics.engineMissing).toBe(true);
    expect(server.stopped).toBe(true);
  });

  it('cancels cleanly with LaunchCancelledError when stopped during image pull', async () => {
    const { server, progressCalls } = createFakeServer('slow_pull');
    const startPromise = server.start();

    // Wait until pull progress arrives, then cancel.
    for (let i = 0; i < 100 && progressCalls.length < 3; i++) {
      await new Promise(r => setTimeout(r, 20));
    }
    expect(server.launching).toBe(true);
    await server.stop();
    await expect(startPromise).rejects.toBeInstanceOf(LaunchCancelledError);
    expect(server.stopped).toBe(true);
    expect(server.launching).toBe(false);
  });

  it('emits ended status when the daemon exits unexpectedly in lab mode', async () => {
    const { server } = createFakeServer('jupyter_first');
    const info = await server.start(18894);
    expect(info.displayMode).toBe('lab');

    const ended = new Promise<any>(resolve => {
      server.statusChanged.connect((_sender, status) => {
        if (status.state === 'ended') {
          resolve(status);
        }
      });
    });
    const pid = (server as any)._session.pid;
    process.kill(pid, 'SIGKILL');
    const status = await ended;
    expect(status.state).toBe('ended');
    expect(status.message).toMatch(/exited unexpectedly/i);
    expect(server.stopped).toBe(true);
  });
});

describe('JupyterServerFactory with NeurodeskAppX', () => {
  it('creates NdappxServer when engineType is ndappx and enforces the one-VM conflict rule', async () => {
    userSettings.setValue(SettingType.engineType, EngineType.NeurodeskAppX);
    userSettings.save();

    const factory = new JupyterServerFactory();
    const startSpy = jest
      .spyOn(NdappxServer.prototype, 'start')
      .mockImplementation(function (this: NdappxServer) {
        return Promise.resolve(this.info);
      });
    const stopSpy = jest
      .spyOn(NdappxServer.prototype, 'stop')
      .mockImplementation(async function (this: any) {
        this._stopping = true;
        this._stopped = true;
      });

    const first = await factory.createServer({
      workingDirectory: tmpDir,
      containerConfigName: 'neurodesk'
    });
    expect(first.server).toBeInstanceOf(NdappxServer);
    expect(factory.hasRunningEngine(EngineType.NeurodeskAppX)).toBe(true);
    expect(startSpy).toHaveBeenCalledTimes(1);

    await expect(
      factory.createServer({
        workingDirectory: tmpDir,
        containerConfigName: 'neurodesk'
      })
    ).rejects.toBeInstanceOf(DesktopRunningError);

    await factory.stopServer(first.factoryId);
    expect(stopSpy).toHaveBeenCalledTimes(1);
    expect(factory.hasRunningEngine(EngineType.NeurodeskAppX)).toBe(false);
  });
});

describe('SessionWindow NeurodeskAppX status handling', () => {
  it('shows the session-ended panel in lab mode and handles native panel states', () => {
    const progressCalls: Array<{
      title: string;
      detail: string;
      anim: boolean;
    }> = [];
    const { server } = createFakeServer('jupyter_first');
    (server as any)._imageReference =
      'ghcr.io/tinyrange/neurodesktop-glass:latest-estargz';

    const win: any = Object.create(SessionWindow.prototype);
    win._window = {
      isDestroyed: () => false,
      setTitle: jest.fn()
    };
    win._titleBarView = { setTitle: jest.fn() };
    win._server = { server };
    win._ndappxStatusServer = null;
    win._showProgressView = (title: string, detail: string, anim: boolean) =>
      progressCalls.push({ title, detail, anim });

    // Lab mode: ignores 'open'/'closed', shows 'Neurodesk session ended' on 'ended'.
    server.info.displayMode = 'lab';
    win._connectNdappxStatus(server);
    (server as any)._setStatus({ state: 'open' });
    (server as any)._setStatus({ state: 'closed' });
    expect(progressCalls).toHaveLength(0);

    (server as any)._setStatus({
      state: 'ended',
      message: 'VM exited unexpectedly'
    });
    expect(progressCalls).toHaveLength(1);
    expect(progressCalls[0].title).toBe('Neurodesk session ended');
    expect(progressCalls[0].detail).toContain('VM exited unexpectedly');
    expect(progressCalls[0].detail).toContain(EventTypeMain.ShowWelcomeView);
    expect(progressCalls[0].detail).toContain(
      'ghcr.io/tinyrange/neurodesktop-glass:latest-estargz'
    );

    // Native mode: shows running, closed (with Reopen desktop), and ended panels.
    progressCalls.length = 0;
    const { server: nativeServer } = createFakeServer('ok');
    nativeServer.info.displayMode = 'native';
    (nativeServer as any)._imageReference =
      'ghcr.io/tinyrange/neurodesktop-glass:latest-estargz';
    (nativeServer as any)._status = { state: 'open' };
    win._server = { server: nativeServer };
    win._contentViewType = ContentViewType.Lab;
    win._loadNativeSessionView();

    expect(progressCalls[0].title).toBe('Neurodesk desktop is running');
    expect(progressCalls[0].detail).toContain(EventTypeMain.ShowWelcomeView);

    (nativeServer as any)._setStatus({ state: 'closed' });
    expect(progressCalls[1].title).toBe('Neurodesk desktop window closed');
    expect(progressCalls[1].detail).toContain(
      EventTypeMain.NativeReopenDesktop
    );
  });
});
