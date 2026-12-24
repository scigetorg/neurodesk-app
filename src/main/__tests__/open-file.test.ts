import { EventEmitter } from 'events';
import { PassThrough } from 'stream';

const mockChild = Object.assign(new EventEmitter(), {
  pid: 4242,
  stdout: new PassThrough(),
  stderr: new PassThrough(),
  kill: jest.fn()
});

jest.mock('child_process', () => ({
  ...jest.requireActual('child_process'),
  execFile: jest.fn(() => mockChild),
  execFileSync: jest.fn(() => ''),
  execSync: jest.fn(() => ''),
  spawn: jest.fn(() => mockChild)
}));
// Jupyter answers at once.
jest.mock('http', () => ({
  ...jest.requireActual('http'),
  request: jest.fn((_url, respond) => {
    process.nextTick(respond, { statusCode: 200, resume: jest.fn() });
    return { on: jest.fn(), setTimeout: jest.fn(), end: jest.fn() };
  })
}));
jest.mock('../telemetry', () => ({ captureLocalSessionStartup: jest.fn() }));

import { execFile, execFileSync, execSync, spawn } from 'child_process';
import { ContainerCatalog } from '../config/containerCatalog';
import {
  bundledContainerDir,
  setContainerCatalog
} from '../config/catalogInstance';
import {
  EngineType,
  SettingType,
  userSettings,
  WorkspaceSettings
} from '../config/settings';
import { LabView } from '../labview/labview';
import { JupyterServerFactory } from '../server';
import { SessionWindow } from '../sessionwindow/sessionwindow';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vm from 'vm';

// Set by Electron.
(process as any).resourcesPath = os.tmpdir();

describe('a session window', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'open-file-'));

  function createSession(factory = new JupyterServerFactory()) {
    const session: any = Object.assign(Object.create(SessionWindow.prototype), {
      _contentViewType: 'welcome',
      _progressView: {
        clearChildProcessLog: jest.fn(),
        setChildProcessLog: jest.fn()
      },
      _serverFactory: factory,
      _sessionConfigChanged: { emit: jest.fn() },
      _window: { isDestroyed: () => false },
      _wsSettings: { save: jest.fn() },
      _hideProgressView: jest.fn(),
      _showProgressView: jest.fn(),
      _updateContentView: jest.fn(),
      _updateSessionWindowPositionConfig: jest.fn()
    });
    return session;
  }

  beforeEach(() => {
    mockChild.removeAllListeners();
    jest.spyOn(userSettings, 'getValue').mockReturnValue(directory);
    const getValue = WorkspaceSettings.prototype.getValue;
    jest
      .spyOn(WorkspaceSettings.prototype, 'getValue')
      .mockImplementation(function (this: WorkspaceSettings, key) {
        return key === SettingType.engineType
          ? EngineType.Docker
          : getValue.call(this, key);
      });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    setContainerCatalog(null);
  });

  afterAll(async () => {
    // Let the launch deadlines, which are polled every second, run out.
    const now = jest.spyOn(Date, 'now').mockReturnValue(Infinity);
    await new Promise(resolve => setTimeout(resolve, 1100));
    now.mockRestore();
    fs.rmSync(directory, { recursive: true });
  });

  it.each(['notebook.ipynb', "Anna's notebook.ipynb"])(
    'opens the file %s in a new Docker session',
    async name => {
      const file = path.join(directory, name);
      fs.writeFileSync(file, '{}');
      const session = createSession();
      const opened = new Promise((resolve, reject) => {
        const jupyterapp = {
          commands: {
            execute: async (_command: string, args: { path: string }) =>
              resolve(args.path)
          },
          serviceManager: { contents: { get: async () => ({}) } }
        };
        session._showSessionFailure = reject;
        // The lab page of the session that was started.
        session._updateContentView = () => {
          session._labView = Object.assign(Object.create(LabView.prototype), {
            _labUIReady: true,
            _sessionConfig: session._sessionConfig,
            _view: {
              webContents: {
                executeJavaScript: async (script: string) =>
                  vm.runInNewContext(script, {
                    window: { jupyterapp },
                    console: { log: jest.fn(), error: reject }
                  })
              }
            }
          });
        };
      });
      session.handleOpenFilesOrFolders([file]);
      await expect(opened).resolves.toBe(name);
    }
  );

  it('opens a file with the hosted catalog and after a restart', async () => {
    const createCatalog = () =>
      new ContainerCatalog({
        url: 'https://catalog.example.org/domains.json',
        bundledDir: bundledContainerDir(),
        cacheFile: path.join(directory, 'catalog.json'),
        appVersion: '2.3.0',
        fetchText: async () =>
          JSON.stringify({
            schemaVersion: 1,
            domains: {
              neuroimaging: {
                title: 'neurodesk',
                description: 'Neuroimaging tools',
                registry: 'docker.io/vnmd/neurodesktop',
                defaultVersion: '2026-12-18',
                containerName: 'neurodesktop',
                volumeMount: 'neurodesk-home',
                defaultStorageMount: 'neurodesktop-storage'
              }
            }
          })
      });
    const refreshed = createCatalog();
    await refreshed.refresh();
    for (const catalog of [refreshed, createCatalog()]) {
      expect(catalog.getIds()).toEqual(['neuroimaging']);
      setContainerCatalog(catalog);
      const { server } = await new JupyterServerFactory().createServer({
        workingDirectory: directory
      });
      await expect(server.started).resolves.toBe(true);
      expect(server.info.containerName).toContain('neurodesktop');
    }
  });

  it('leaves a session alone that runs in another window', async () => {
    const factory = new JupyterServerFactory();
    const { server } = await factory.createServer({
      workingDirectory: directory,
      containerConfigName: 'neurodesk'
    });
    await server.started;
    const file = path.join(directory, 'second.ipynb');
    fs.writeFileSync(file, '{}');
    const session = createSession(factory);
    const failed = new Promise<Error>(resolve => {
      session._setProgress = (_title: string, detail: string) =>
        resolve(new Error(detail));
      session._showSessionFailure = resolve;
    });
    (execFile as any).mockClear();
    (execFileSync as any).mockClear();
    (execSync as any).mockClear();
    (spawn as any).mockClear();
    session.handleOpenFilesOrFolders([file]);
    expect((await failed).message).toContain('already running');
    for (const run of [execFile, execFileSync, execSync, spawn]) {
      expect(run).not.toHaveBeenCalled();
    }

    void server.stop().catch(() => undefined);
    const next = await factory.createServer({ workingDirectory: directory });
    await expect(next.server.started).resolves.toBe(true);
  });

  it('stays closed when it is closed right after its session', async () => {
    const session = createSession();
    let finishStop: () => void = () => undefined;
    session._server = {
      server: { stop: () => new Promise<void>(done => (finishStop = done)) }
    };
    session._closeSession();
    session._window.isDestroyed = () => true;
    finishStop();
    await new Promise(resolve => setImmediate(resolve));
    expect(session._updateContentView).not.toHaveBeenCalled();
  });
});
