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
jest.mock('http', () => ({
  ...jest.requireActual('http'),
  request: jest.fn()
}));
jest.mock('../../package.json', () => ({ version: 'test' }), { virtual: true });
jest.mock('../telemetry', () => ({ captureLocalSessionStartup: jest.fn() }));

import { execFile, execFileSync, execSync, spawn } from 'child_process';
import { SessionWindowManager } from '../app';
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
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import * as vm from 'vm';

// Set by Electron.
(process as any).resourcesPath = os.tmpdir();

// Jupyter is ready.
const answerAtOnce = (_url: unknown, respond: (response: unknown) => void) => {
  process.nextTick(respond, { statusCode: 200, resume: jest.fn() });
  return { on: jest.fn(), setTimeout: jest.fn(), end: jest.fn() };
};

describe('a session window', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'open-file-'));

  const createCatalog = (cache = 'catalog.json') =>
    new ContainerCatalog({
      url: 'https://catalog.example.org/domains.json',
      bundledDir: bundledContainerDir(),
      cacheFile: path.join(directory, cache),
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
    (http.request as jest.Mock).mockImplementation(answerAtOnce);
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

  it('does not take launch settings from the opened folder', async () => {
    const folder = fs.mkdtempSync(path.join(directory, 'project-'));
    fs.mkdirSync(path.join(folder, '.jupyter'));
    fs.writeFileSync(
      path.join(folder, '.jupyter', 'desktop-settings.json'),
      JSON.stringify({
        serverArgs: folder,
        overrideDefaultServerArgs: true,
        serverEnvVars: { FROM_FOLDER: 'yes' }
      })
    );
    jest.clearAllMocks();
    const { server } = await new JupyterServerFactory().createServer({
      workingDirectory: folder
    });
    await expect(server.started).resolves.toBe(true);
    const [launch] = [execFile, spawn].flatMap(
      start => ((start as unknown) as jest.Mock).mock.calls
    );
    const { env } = launch[launch.length - 1];
    expect(env).not.toHaveProperty('FROM_FOLDER');
    expect(server.info).toMatchObject({
      serverArgs: '',
      overrideDefaultServerArgs: false
    });
  });

  it('opens a file with the hosted catalog and after a restart', async () => {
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

  it('leaves any TinyRange session alone', async () => {
    const factory = new JupyterServerFactory();
    const { server } = await factory.createServer({
      workingDirectory: directory,
      containerConfigName: 'neurodesk'
    });
    await server.started;
    server.info.engine = EngineType.TinyRange;
    server.info.containerConfigName = 'microscopy';
    await expect(
      factory.createServer({ workingDirectory: directory })
    ).rejects.toThrow('already running');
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

    // The old container is still being removed.
    const stopped = server.stop();
    await expect(
      factory.createServer({ workingDirectory: directory })
    ).rejects.toThrow('already running');

    const [removal] = (execFile as any).mock.calls;
    expect(removal[0]).toContain('rm -f');
    removal[removal.length - 1](null, '', '');
    await stopped;
    const next = await factory.createServer({ workingDirectory: directory });
    await expect(next.server.started).resolves.toBe(true);
  });

  it('keeps a launch running when another file is opened', async () => {
    const factory = new JupyterServerFactory();
    const starting = createSession(factory);
    starting._setProgress = jest.fn();
    starting._showSessionFailure = jest.fn();
    const other = createSession(factory);
    const manager = new SessionWindowManager({ serverFactory: factory } as any);
    manager.windows.push(starting);
    jest.spyOn(manager, 'createNewEmptyWindow').mockReturnValue(other);
    const refused = new Promise<Error>(resolve => {
      other._setProgress = (_title: string, detail: string) =>
        resolve(new Error(detail));
      other._showSessionFailure = resolve;
    });
    // Jupyter does not answer yet, as during an image download.
    (http.request as jest.Mock).mockImplementation(() => ({
      on: jest.fn(),
      setTimeout: jest.fn(),
      end: jest.fn()
    }));
    const file = path.join(directory, 'third.ipynb');
    fs.writeFileSync(file, '{}');
    mockChild.kill.mockClear();

    // Both files arrive at once.
    manager.getOrCreateEmptyWindow().handleOpenFilesOrFolders([file]);
    manager.getOrCreateEmptyWindow().handleOpenFilesOrFolders([file]);

    expect((await refused).message).toContain('already running');
    expect(starting._server.server.stopped).toBe(false);
    expect(mockChild.kill).not.toHaveBeenCalled();
    void starting._server.server.stop().catch(() => undefined);
  });

  it('frees the window when a launch fails', async () => {
    const session = createSession();
    const failed = new Promise(resolve => {
      session._setProgress = resolve;
      session._showSessionFailure = resolve;
    });
    session._serverFactory = {
      createServer: async () => {
        throw new Error('no engine');
      }
    };
    const file = path.join(directory, 'fourth.ipynb');
    fs.writeFileSync(file, '{}');
    session.handleOpenFilesOrFolders([file]);
    expect(session.isLaunching).toBe(true);
    await failed;
    expect(session.isLaunching).toBe(false);
  });

  it("leaves the folder's own settings file as it is", () => {
    const folder = fs.mkdtempSync(path.join(directory, 'settings-'));
    const file = path.join(folder, '.jupyter', 'desktop-settings.json');
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, '{"serverArgs": "mine"}');
    new WorkspaceSettings(folder).save();
    expect(fs.readFileSync(file, 'utf8')).toBe('{"serverArgs": "mine"}');
  });

  it('frees the window when the old session cannot be closed', async () => {
    const session = createSession();
    session._server = {
      server: { stop: () => Promise.reject(new Error('no engine')) }
    };
    const file = path.join(directory, 'fifth.ipynb');
    fs.writeFileSync(file, '{}');
    session.handleOpenFilesOrFolders([file]);
    expect(session.isLaunching).toBe(true);
    await new Promise(resolve => setImmediate(resolve));
    expect(session._showProgressView).toHaveBeenCalled();
    expect(session.isLaunching).toBe(false);
  });

  it('starts one of two launches that arrive at once', async () => {
    const factory = new JupyterServerFactory();
    const launches = await Promise.allSettled([
      factory.createServer({ workingDirectory: directory }),
      factory.createServer({ workingDirectory: directory })
    ]);
    expect(launches.map(({ status }) => status)).toEqual([
      'fulfilled',
      'rejected'
    ]);
    await (launches[0] as any).value.server.started;
  });

  it('starts when the catalog is refreshed during the launch', async () => {
    const catalog = createCatalog('refresh.json');
    setContainerCatalog(catalog);
    const { server } = await new JupyterServerFactory().createServer({
      workingDirectory: directory
    });
    expect(server.info.containerConfigName).toBe('neurodesk');
    await catalog.refresh();
    expect(catalog.getIds()).toEqual(['neuroimaging']);
    await expect(server.started).resolves.toBe(true);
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
