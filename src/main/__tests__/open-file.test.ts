import { EventEmitter } from 'events';
import { PassThrough } from 'stream';

const mockChild = Object.assign(new EventEmitter(), {
  // No real process group may get a signal from a test.
  pid: undefined as number | undefined,
  stdout: new PassThrough(),
  stderr: new PassThrough()
});

jest.mock('child_process', () => ({
  ...jest.requireActual('child_process'),
  exec: jest.fn((_cmd: string, _opts: any, cb?: any) => {
    const callback = typeof _opts === 'function' ? _opts : cb;
    callback?.(null, '', '');
    return mockChild;
  }),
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
jest.mock('../titlebarview/titlebarview', () => ({
  TitleBarView: class {
    view = { setBounds: jest.fn() };
    load() {
      // Nothing to load.
    }
  }
}));
jest.mock('../telemetry');

import { app, BrowserWindow, dialog } from 'electron';
import { SessionWindowManager } from '../app';
import { parseArgs } from '../cliargs';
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
import * as utils from '../utils';
import {
  DesktopRunningError,
  JupyterServerFactory,
  LaunchCancelledError
} from '../server';
import { SessionWindow } from '../sessionwindow/sessionwindow';
import { toJupyterPath } from '../config/containerMounts';
import { SessionConfig } from '../config/sessionconfig';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import * as vm from 'vm';

const { exec, execFile, execFileSync, execSync, spawn } = jest.requireMock<
  Record<'exec' | 'execFile' | 'execFileSync' | 'execSync' | 'spawn', jest.Mock>
>('child_process');

// Set by Electron.
(process as any).resourcesPath = os.tmpdir();

// Jupyter is ready.
const answerAtOnce = (_url: unknown, respond: (response: unknown) => void) => {
  process.nextTick(respond, { statusCode: 200, resume: jest.fn() });
  return { on: jest.fn(), setTimeout: jest.fn(), end: jest.fn() };
};

describe('a session window', () => {
  const directory = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), 'open-file-'))
  );

  const createCatalog = (
    cache = 'catalog.json',
    containerName = 'neurodesktop'
  ) =>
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
              containerName,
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
        setChildProcessLog: jest.fn(),
        setProgress: jest.fn()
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
    jest.clearAllMocks();
    spawn.mockImplementation(() => mockChild);
    jest.spyOn(utils, 'getFreePort').mockResolvedValue(18888);
    (http.request as jest.Mock).mockImplementation(answerAtOnce);
    jest.spyOn(jest.requireActual('os'), 'tmpdir').mockReturnValue(directory);
    mockChild.removeAllListeners();
    mockChild.stdout = new PassThrough();
    mockChild.stderr = new PassThrough();
    const getSetting = userSettings.getValue.bind(userSettings);
    jest
      .spyOn(userSettings, 'getValue')
      .mockImplementation(key =>
        key === SettingType.neurodesktopStorageDirectory
          ? directory
          : getSetting(key)
      );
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

  afterAll(() => fs.rmSync(directory, { recursive: true }));

  // The host files that the lab can see, by their path in Jupyter.
  function createLab(files: Record<string, string>) {
    const opened: string[] = [];
    const open = (path: string) => {
      if (!files[path]) {
        throw new Error(`${path} does not exist`);
      }
    };
    const jupyterapp = {
      commands: {
        execute: async (_command: string, args: { path: string }) => {
          open(args.path);
          opened.push(files[args.path]);
        }
      },
      serviceManager: { contents: { get: async (path: string) => open(path) } }
    };
    const attach = (session: any) => {
      session._updateContentView = () => {
        session._labView = Object.assign(Object.create(LabView.prototype), {
          _labUIReady: true,
          _sessionConfig: session._sessionConfig,
          _view: {
            webContents: {
              executeJavaScript: async (script: string) =>
                vm.runInNewContext(script, {
                  window: { jupyterapp },
                  console: { log: jest.fn(), error: jest.fn() }
                })
            }
          }
        });
      };
    };
    return { attach, opened };
  }

  function useFolders(storage: string, additional: string) {
    jest
      .spyOn(userSettings, 'getValue')
      .mockImplementation((key: SettingType) =>
        key === SettingType.neurodesktopStorageDirectory
          ? storage
          : key === SettingType.serverArgs
          ? additional
          : ''
      );
    jest
      .spyOn(WorkspaceSettings.prototype, 'getValue')
      .mockImplementation(key =>
        key === SettingType.engineType
          ? EngineType.Docker
          : key === SettingType.serverArgs
          ? additional
          : ''
      );
  }

  const waitFor = async (done: () => boolean) => {
    for (let i = 0; i < 200; i++) {
      if (done()) {
        return;
      }
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error('Timed out waiting for the session to settle');
  };

  function loadSession(session: any, config: SessionConfig) {
    session._window.contentView = { addChildView: jest.fn() };
    session._window.on = jest.fn();
    session._contentViewType = 'lab';
    session._sessionConfig = config;
    session.load();
  }

  describe('with a storage folder and an additional directory', () => {
    const at = (...parts: string[]) => path.join(directory, 'host', ...parts);
    const lab: Record<string, string> = {};
    let showMessage: jest.SpyInstance;
    const canSymlinkFiles = (() => {
      if (process.platform !== 'win32') {
        return true;
      }
      const probeTarget = path.join(directory, '.symlink-probe-target');
      const probeLink = path.join(directory, '.symlink-probe-link');
      fs.writeFileSync(probeTarget, '');
      try {
        fs.symlinkSync(probeTarget, probeLink);
        return true;
      } catch (error: any) {
        if (error?.code === 'EPERM') {
          return false;
        }
        throw error;
      } finally {
        fs.rmSync(probeLink, { force: true });
        fs.rmSync(probeTarget, { force: true });
      }
    })();

    beforeAll(() => {
      for (const file of [
        'storage/a.ipynb',
        "storage/deep/Anna's a.ipynb",
        'extra/a.ipynb',
        'extra/deep/a.ipynb',
        'other/a.ipynb'
      ]) {
        fs.mkdirSync(path.dirname(at(file)), { recursive: true });
        fs.writeFileSync(at(file), '{}');
        lab[
          file
            .replace(/^storage/, 'neurodesktop-storage')
            .replace(/^extra/, 'data')
        ] = file;
      }
      delete lab['other/a.ipynb'];
      fs.symlinkSync(at('extra/deep'), at('shortcut'), 'junction');
      if (canSymlinkFiles) {
        fs.symlinkSync(at('extra/deep/a.ipynb'), at('link.ipynb'));
      }
      fs.symlinkSync(at('other'), at('hidden'), 'junction');
      // The desktop's own home folder.
      lab['a.ipynb'] = 'a file of the desktop';
    });

    beforeEach(() => {
      useFolders(at('storage'), at('extra'));
      showMessage = jest
        .spyOn(dialog, 'showMessageBox')
        .mockResolvedValue({} as any);
    });

    it('passes a nested file with a quote in its name to Jupyter intact', async () => {
      const file = "storage/deep/Anna's a.ipynb";
      const { attach, opened } = createLab(lab);
      const session = createSession();
      attach(session);
      session.handleOpenFilesOrFolders([at(file)]);
      await waitFor(() => opened.length > 0);
      expect(opened).toEqual([file]);
      expect(showMessage).not.toHaveBeenCalled();
    });

    it('refuses a mixed selection before it closes the current desktop', () => {
      const session = createSession();
      const running = { server: { stop: jest.fn() } };
      session._server = running;
      session.handleOpenFilesOrFolders([
        at('storage/a.ipynb'),
        at('other/a.ipynb')
      ]);
      const { detail } = showMessage.mock.calls[0][1];
      expect(detail).toContain(at('other/a.ipynb'));
      expect(detail).not.toContain(at('storage/a.ipynb'));
      expect(running.server.stop).not.toHaveBeenCalled();
      expect(spawn).not.toHaveBeenCalled();
    });

    describe('with TinyRange, which clears a folder at every start', () => {
      const keep = at('storage/build/persist/keep.ipynb');

      beforeEach(() => {
        fs.mkdirSync(path.dirname(keep), { recursive: true });
        fs.writeFileSync(keep, '{}');
        for (const settings of [userSettings, WorkspaceSettings.prototype]) {
          jest
            .spyOn(settings, 'getValue')
            .mockImplementation((key: SettingType) =>
              key === SettingType.engineType
                ? EngineType.TinyRange
                : key === SettingType.neurodesktopStorageDirectory
                ? at('storage')
                : ''
            );
        }
      });

      afterEach(() => fs.rmSync(at('storage/build'), { recursive: true }));

      it('preserves the disk when a file inside it is opened', () => {
        const session = createSession();
        const running = { server: { stop: jest.fn() } };
        session._server = running;
        session.handleOpenFilesOrFolders([keep]);
        expect(showMessage.mock.calls[0][1].detail).toContain('TinyRange');
        expect(running.server.stop).not.toHaveBeenCalled();
        expect(spawn).not.toHaveBeenCalled();
        expect(fs.readFileSync(keep, 'utf8')).toBe('{}');
      });

      it('returns to the welcome page on automatic startup without a card', () => {
        const session = createSession();
        loadSession(session, SessionConfig.createLocal());
        expect(showMessage.mock.calls[0][1].detail).toContain('TinyRange');
        expect(session.contentViewType).toBe('welcome');
        expect(spawn).not.toHaveBeenCalled();
        expect(fs.readFileSync(keep, 'utf8')).toBe('{}');
      });

      it('protects the disk even for a direct server launch without a card', async () => {
        const item = await new JupyterServerFactory().createServer({
          workingDirectory: at('storage')
        });
        await expect(item.server.started).rejects.toThrow('TinyRange');
        expect(fs.readFileSync(keep, 'utf8')).toBe('{}');
      });
    });

    it('opens the file that was chosen when the storage link changes', async () => {
      fs.symlinkSync(at('storage'), at('storage-link'), 'junction');
      useFolders(at('storage-link'), '');
      const { server } = await new JupyterServerFactory().createServer({
        workingDirectory: at('storage')
      });
      await server.started;
      fs.unlinkSync(at('storage-link'));
      fs.symlinkSync(at('extra'), at('storage-link'), 'junction');
      const mounts = server.info.mounts!;
      expect(toJupyterPath(at('extra/a.ipynb'), mounts)).toBeUndefined();
      expect(toJupyterPath(at('storage/a.ipynb'), mounts)).toBe(
        'neurodesktop-storage/a.ipynb'
      );
    });

    it.each(['storage', 'storage/deep'])(
      'opens no other file when %s is replaced during the launch',
      async folder => {
        const { attach, opened } = createLab(lab);
        const session = createSession();
        attach(session);
        fs.writeFileSync(at(folder, 'a.ipynb'), '{}');
        const chosen = at(folder, 'a.ipynb');
        const name = chosen
          .replace(at('storage'), 'neurodesktop-storage')
          .replace(/\\/g, '/');
        const before = lab[name];
        // The engine mounts the folder only after it has the image.
        spawn.mockImplementationOnce(() => {
          fs.renameSync(at(folder), at('moved'));
          fs.symlinkSync(at('extra'), at(folder), 'junction');
          lab[name] = 'another file';
          return mockChild;
        });
        try {
          session.handleOpenFilesOrFolders([chosen]);
          await waitFor(
            () => opened.length > 0 || showMessage.mock.calls.length > 0
          );
          expect(opened).toEqual([]);
          expect(showMessage.mock.calls[0][1].detail).toContain(chosen);
        } finally {
          fs.unlinkSync(at(folder));
          fs.renameSync(at('moved'), at(folder));
          lab[name] = before;
        }
      }
    );

    it('opens the file that was chosen when the storage folder is replaced', async () => {
      const { attach, opened } = createLab(lab);
      const session = createSession();
      attach(session);
      const show = session._updateContentView;
      session._updateContentView = () => {
        fs.renameSync(at('storage'), at('moved'));
        fs.symlinkSync(at('extra'), at('storage'), 'junction');
        show();
      };
      try {
        session.handleOpenFilesOrFolders([at('extra/a.ipynb')]);
        await waitFor(() => opened.length > 0);
        expect(opened).toEqual(['extra/a.ipynb']);
      } finally {
        fs.unlinkSync(at('storage'));
        fs.renameSync(at('moved'), at('storage'));
      }
    });

    it('checks the default folder when the command line names it', () => {
      jest.spyOn(utils, 'getUserHomeDir').mockReturnValue(at('other'));
      const session = createSession();
      const config = SessionConfig.createFromArgs({
        _: [at('other')],
        $0: '',
        cwd: directory,
        workingDir: undefined
      });
      loadSession(session, config!);
      expect(showMessage.mock.calls[0][1].detail).toContain(at('other'));
      expect(session.contentViewType).toBe('welcome');
      expect(spawn).not.toHaveBeenCalled();
    });

    const fromCommandLine = (...args: string[]) =>
      SessionConfig.createFromArgs({
        ...parseArgs(args),
        cwd: at('storage')
      } as any)!;

    it('opens a relative file on first start from the selected working directory', async () => {
      const { attach, opened } = createLab(lab);
      const session = createSession();
      attach(session);
      loadSession(
        session,
        fromCommandLine('--working-dir', '../extra', 'deep/a.ipynb')
      );
      await waitFor(() => opened.length > 0);
      expect(opened).toEqual(['extra/deep/a.ipynb']);
      expect(showMessage).not.toHaveBeenCalled();
    });

    it('keeps an absolute file and a relative one distinct on a second start', async () => {
      const { attach, opened } = createLab(lab);
      const session = createSession();
      attach(session);
      await session.openSession(
        fromCommandLine(
          '--working-dir',
          '../shortcut',
          at('storage/a.ipynb'),
          'a.ipynb'
        )
      );
      await waitFor(() => opened.length === 2);
      expect(opened).toEqual(['storage/a.ipynb', 'extra/deep/a.ipynb']);
      expect(showMessage).not.toHaveBeenCalled();
    });

    it('opens nothing when one of two command-line files is missing', async () => {
      const session = createSession();
      await session.openSession(fromCommandLine('a.ipynb', 'gone.ipynb'));
      expect(showMessage.mock.calls[0][1].detail).toContain('gone.ipynb');
      expect(spawn).not.toHaveBeenCalled();
    });

    const expectFollows = async (
      file: string,
      expected: string | undefined
    ) => {
      // The home folder is also the storage folder, with a file of that name.
      useFolders(at('storage'), at('extra'));
      jest.spyOn(utils, 'getUserHomeDir').mockReturnValue(at('storage'));
      const { attach, opened } = createLab(lab);
      const session = createSession();
      attach(session);
      session.handleOpenFilesOrFolders([at(file)]);
      await waitFor(
        () => opened.length > 0 || showMessage.mock.calls.length > 0
      );
      expect(opened).toEqual(expected ? [expected] : []);
      expect(showMessage).toHaveBeenCalledTimes(expected ? 0 : 1);
    };

    it.each([
      ['a linked folder', 'shortcut/a.ipynb', 'extra/deep/a.ipynb'],
      ['a linked folder that is not visible', 'hidden/a.ipynb', undefined]
    ])('follows %s', async (_how, file, expected) => {
      await expectFollows(file, expected);
    });

    (canSymlinkFiles ? it : it.skip)('follows a link to the file', async () => {
      await expectFollows('link.ipynb', 'extra/deep/a.ipynb');
    });

    it('does not look elsewhere for a saved file whose folder is gone', () => {
      jest.spyOn(utils, 'getUserHomeDir').mockReturnValue(at('storage'));
      const saved = new SessionConfig();
      saved.deserialize({
        workingDirectory: at('gone'),
        filesToOpen: ['a.ipynb']
      });
      expect(saved.filesToOpen).toEqual([]);
    });

    it.each(['a file', 'a folder'])(
      'names %s that is gone before its launch, and starts nothing',
      async what => {
        fs.mkdirSync(at('storage/short'), { recursive: true });
        fs.writeFileSync(at('storage/short/b.ipynb'), '{}');
        const chosen = at(
          what === 'a file' ? 'storage/short/b.ipynb' : 'storage/short'
        );
        const config = SessionConfig.createLocalForFilesOrFolders([chosen])!;
        fs.rmSync(at('storage/short'), { recursive: true });
        await createSession().openSession(config);
        expect(showMessage.mock.calls[0]?.[1].detail).toContain(chosen);
        expect(spawn).not.toHaveBeenCalled();
      }
    );

    it('names a file that is gone when the lab is ready', async () => {
      const { attach, opened } = createLab(lab);
      const session = createSession();
      attach(session);
      fs.writeFileSync(at('storage/b.ipynb'), '{}');
      spawn.mockImplementationOnce(() => {
        fs.rmSync(at('storage/b.ipynb'));
        return mockChild;
      });
      session.handleOpenFilesOrFolders([at('storage/b.ipynb')]);
      await waitFor(() => showMessage.mock.calls.length > 0);
      expect(showMessage.mock.calls[0]?.[1].detail).toContain('b.ipynb');
      expect(opened).toEqual([]);
    });

    it('names a selected home folder even when it is the default', () => {
      fs.mkdirSync(at('home'), { recursive: true });
      jest.spyOn(utils, 'getUserHomeDir').mockReturnValue(at('home'));
      createSession().handleOpenFilesOrFolders([at('home')]);
      expect(showMessage.mock.calls[0][1].detail).toContain(at('home'));
      expect(spawn).not.toHaveBeenCalled();
    });

    it('names only what the user chose', () => {
      jest
        .spyOn(userSettings, 'getValue')
        .mockImplementation((key: SettingType) =>
          key === SettingType.defaultWorkingDirectory ? at('old') : ''
        );
      const session = createSession();
      session.handleOpenFilesOrFolders([at('gone.ipynb')]);
      const { detail } = showMessage.mock.calls[0][1];
      expect(detail).toContain(at('gone.ipynb'));
      expect(detail).not.toContain(at('old'));
    });

    it('says so when the lab does not find the file', async () => {
      const { attach, opened } = createLab({ 'a.ipynb': 'another file' });
      const session = createSession();
      attach(session);
      session.handleOpenFilesOrFolders([at('extra/a.ipynb')]);
      await waitFor(() => showMessage.mock.calls.length > 0);
      expect(showMessage.mock.calls[0][1].detail).toBe(at('extra/a.ipynb'));
      expect(opened).toEqual([]);
    });
  });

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
    const [, , { env }] = spawn.mock.calls[0];
    expect(env).not.toHaveProperty('FROM_FOLDER');
    expect(server.info).toMatchObject({
      serverArgs: '',
      overrideDefaultServerArgs: false
    });
  });

  it('uses one engine environment for a launch and its removal', async () => {
    const env = { DOCKER_HOST: 'unix:///other.sock', PATH: '/engine:{PATH}' };
    jest
      .spyOn(WorkspaceSettings.prototype, 'getValue')
      .mockImplementation(key =>
        key === SettingType.engineType
          ? EngineType.Docker
          : key === SettingType.serverEnvVars
          ? env
          : ''
      );
    const { server } = await new JupyterServerFactory().createServer({
      workingDirectory: directory
    });
    await server.started;
    env.DOCKER_HOST = 'unix:///changed-later.sock';
    execFile.mockImplementationOnce((_cmd, _opts, done) => done(null, '', ''));
    await server.stop();
    expect(execFile).toHaveBeenCalledWith(
      expect.stringContaining('docker rm -f'),
      expect.any(Object),
      expect.any(Function)
    );
    const used = [spawn, exec, execSync, execFile, execFileSync]
      .flatMap(run => run.mock.calls)
      .filter(([command]) => !command.includes('lsb_release'))
      .map(args => args.find((arg: any) => arg?.env)?.env);
    expect(exec).toHaveBeenCalledWith(
      expect.stringContaining('docker rm -f'),
      expect.any(Object),
      expect.any(Function)
    );
    for (const each of used) {
      expect(each).toMatchObject({
        DOCKER_HOST: 'unix:///other.sock',
        PATH: `/engine:${process.env.PATH}`
      });
    }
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

  describe('while a desktop runs in another window', () => {
    const file = { workingDirectory: directory };
    const card = { ...file, containerConfigName: 'neurodesk' };

    it('blocks a second card for the same container even when its catalog ID changes', async () => {
      const catalog = createCatalog('renamed.json', 'neurodeskapp');
      setContainerCatalog(catalog);
      const factory = new JupyterServerFactory();
      const { server } = await factory.createServer(card);
      await server.started;
      await catalog.refresh();
      jest.clearAllMocks();
      await expect(
        factory.createServer({
          ...file,
          containerConfigName: 'neuroimaging'
        })
      ).rejects.toThrow(DesktopRunningError);
      expect(server.stopping).toBe(false);
      for (const run of [exec, execFile, execFileSync, execSync, spawn]) {
        expect(run).not.toHaveBeenCalled();
      }
    });

    it('protects the shared TinyRange disk across cards with different container names', async () => {
      const catalog = createCatalog('tiny.json');
      setContainerCatalog(catalog);
      jest
        .spyOn(WorkspaceSettings.prototype, 'getValue')
        .mockImplementation(key =>
          key === SettingType.engineType ? EngineType.TinyRange : ''
        );
      const factory = new JupyterServerFactory();
      const { server } = await factory.createServer(card);
      await server.started;
      await catalog.refresh();
      await expect(
        factory.createServer({
          ...file,
          containerConfigName: 'neuroimaging'
        })
      ).rejects.toThrow(DesktopRunningError);
      expect(spawn).toHaveBeenCalledTimes(1);
    });

    it('checks conflicts against the engine currently selected on disk', async () => {
      const profile = fs.mkdtempSync(path.join(directory, 'settings-'));
      jest.spyOn(app, 'getPath').mockReturnValue(profile);
      (WorkspaceSettings.prototype.getValue as jest.Mock).mockRestore();
      const factory = new JupyterServerFactory();
      const { server } = await factory.createServer(card);
      await server.started;
      expect(server.info.engine).toBe(EngineType.Docker);

      fs.writeFileSync(
        path.join(profile, 'settings.json'),
        JSON.stringify({ engineType: EngineType.Podman })
      );
      const other = await factory.createServer(card);
      await other.server.started;
      expect(other.server.info.engine).toBe(EngineType.Podman);
      expect(server.stopping).toBe(false);
      await expect(factory.createServer(card)).rejects.toThrow(
        DesktopRunningError
      );
      expect(spawn).toHaveBeenCalledTimes(2);
    });

    it('restarts its own container after the catalog changed', async () => {
      const catalog = createCatalog('restart.json');
      setContainerCatalog(catalog);
      const scripts: string[] = [];
      spawn.mockImplementation((_command, _args, { env }) => {
        scripts.push(fs.readFileSync(env.SCIGET_LAUNCH_SCRIPT, 'utf-8'));
        return mockChild;
      });
      const { server } = await new JupyterServerFactory().createServer(file);
      await server.started;
      const { containerName } = server.info;
      await catalog.refresh();
      exec.mockClear();
      execSync.mockClear();

      mockChild.emit('exit', 1, null);
      mockChild.emit('close', 1, null);
      await waitFor(() => scripts.length === 2);
      await server.started;

      expect(scripts[1]).toBe(scripts[0]);
      expect(server.info.containerName).toBe(containerName);
      expect(exec).not.toHaveBeenCalled();
      expect(execSync).not.toHaveBeenCalled();
    });

    it('removes no container that the check did not cover', async () => {
      const catalog = createCatalog('late.json');
      setContainerCatalog(catalog);
      const factory = new JupyterServerFactory();
      const { server } = await factory.createServer(card);
      await server.started;
      server.info.containerName = `neurodesktop-${os.userInfo().uid}`;
      jest.spyOn(utils, 'getFreePort').mockImplementation(async () => {
        await catalog.refresh();
        return 18888;
      });
      exec.mockClear();
      execSync.mockClear();
      const other = await factory.createServer(file);
      await other.server.started;
      expect(catalog.getIds()).toEqual(['neuroimaging']);
      expect(other.server.info.containerName).toContain('neurodeskapp');
      expect(
        [...exec.mock.calls, ...execSync.mock.calls].filter(([command]) =>
          command.includes(server.info.containerName)
        )
      ).toEqual([]);
    });

    it('allows a new desktop with a different container name on the same engine', async () => {
      const catalog = createCatalog('other.json');
      setContainerCatalog(catalog);
      const factory = new JupyterServerFactory();
      const { server } = await factory.createServer(card);
      await server.started;
      await catalog.refresh();
      const other = await factory.createServer(file);
      await other.server.started;
      expect(other.server.info.containerName).not.toBe(
        server.info.containerName
      );
      expect(server.stopping).toBe(false);
    });
  });

  describe('while a container is being removed', () => {
    const options = { workingDirectory: directory };
    const removals = () =>
      execFile.mock.calls.filter(([command]) => command.includes('rm -f'));
    const finish = (index: number, error: Error | null = null) =>
      removals()[index][2](error, '', '');
    // Stop completion is under the test's control. Drain pending promises
    // without guessing how long the engine would take.
    const settle = () => new Promise<void>(resolve => setImmediate(resolve));

    it.each(['ended', 'failed'])(
      'waits before it uses the name of a session that %s',
      async how => {
        const factory = new JupyterServerFactory();
        if (how === 'failed') {
          (http.request as jest.Mock).mockImplementation(() => ({
            on: jest.fn(),
            setTimeout: jest.fn(),
            end: jest.fn()
          }));
        }
        const { server } = await factory.createServer(options);
        if (how === 'failed') {
          await waitFor(() => spawn.mock.calls.length > 0);
          mockChild.emit('error', new Error('broken'));
          await expect(server.started).rejects.toThrow('broken');
          (http.request as jest.Mock).mockImplementation(answerAtOnce);
        } else {
          await server.started;
          void server.stop();
        }
        spawn.mockClear();
        const next = factory.createServer(options);
        await settle();
        expect(spawn).not.toHaveBeenCalled();
        finish(0);
        await expect((await next).server.started).resolves.toBe(true);
        expect(removals()).toHaveLength(1);
      }
    );

    it('cancels a waiting launch if the app quits during removal', async () => {
      const factory = new JupyterServerFactory();
      const { server } = await factory.createServer(options);
      await server.started;
      const stopped = server.stop();
      const next = expect(factory.createServer(options)).rejects.toThrow(
        LaunchCancelledError
      );
      await settle();
      const quit = factory.dispose();
      finish(0);
      await Promise.all([stopped, quit, next]);
      expect(spawn).toHaveBeenCalledTimes(1);
    });

    it('admits one waiting launch per container while another engine starts immediately', async () => {
      const factory = new JupyterServerFactory();
      const { server } = await factory.createServer(options);
      await server.started;
      void server.stop();
      const first = factory.createServer(options);
      await settle();
      const second = expect(factory.createServer(options)).rejects.toThrow(
        DesktopRunningError
      );
      await settle();
      jest
        .spyOn(WorkspaceSettings.prototype, 'getValue')
        .mockImplementation(key =>
          key === SettingType.engineType ? EngineType.Podman : ''
        );
      const other = await factory.createServer(options);
      expect(other.server.info.engine).toBe(EngineType.Podman);
      await other.server.started;
      finish(0);
      const { server: started } = await first;
      expect(started.info.engine).toBe(EngineType.Docker);
      await started.started;
      await second;
    });

    it('ends every removal when the app quits, also after one failed', async () => {
      const factory = new JupyterServerFactory();
      const one = await factory.createServer(options);
      await one.server.started;
      one.server.info.containerName = 'microscopy-1000';
      const two = await factory.createServer(options);
      await two.server.started;
      let ended = false;
      const quit = factory.killAllServers().catch(() => (ended = true));
      finish(0, new Error('no engine'));
      await settle();
      expect(ended).toBe(false);
      finish(1);
      await quit;
      expect(ended).toBe(true);
      expect(two.server.stopped).toBe(true);
    });

    it.each(['an opened file', 'a first start'])(
      'starts nothing for %s when the session is closed while it waits',
      async way => {
        const factory = new JupyterServerFactory();
        const { server } = await factory.createServer(options);
        await server.started;
        void server.stop();
        spawn.mockClear();
        const { attach, opened } = createLab({ 'data/a.ipynb': 'chosen' });
        const session = createSession(factory);
        attach(session);
        const name = path.join(directory, 'closed.ipynb');
        fs.writeFileSync(name, '{}');
        if (way === 'an opened file') {
          session.handleOpenFilesOrFolders([name]);
        } else {
          loadSession(
            session,
            SessionConfig.createLocalForFilesOrFolders([name])!
          );
        }
        await settle();
        expect(session.isLaunching).toBe(true);
        session._closeSession();
        await settle();
        finish(0);
        await waitFor(() => !session.isLaunching);
        await settle();
        expect(session.contentViewType).toBe('welcome');
        expect(opened).toEqual([]);
        expect(spawn).not.toHaveBeenCalled();
        const next = await factory.createServer(options);
        await expect(next.server.started).resolves.toBe(true);
      }
    );

    it.each([
      ['a file', 'disappears'],
      ['a folder', 'disappears'],
      ['a working directory', 'disappears'],
      ['a file', 'becomes a folder'],
      ['a folder', 'becomes a file'],
      ['a working directory', 'becomes a file']
    ])(
      'starts nothing for %s that %s while the launch waits',
      async (what, change) => {
        const factory = new JupyterServerFactory();
        const { server } = await factory.createServer(options);
        await server.started;
        void server.stop();
        spawn.mockClear();
        const showMessage = jest
          .spyOn(dialog, 'showMessageBox')
          .mockResolvedValue({ response: 0, checkboxChecked: false });
        const folder = fs.realpathSync.native(
          fs.mkdtempSync(path.join(directory, 'chosen-'))
        );
        const name = what === 'a file' ? path.join(folder, 'a.ipynb') : folder;
        if (what === 'a file') {
          fs.writeFileSync(name, '{}');
        }
        const session = createSession(factory);
        const showWelcome = jest.spyOn(session, '_showWelcomeView');
        if (what === 'a working directory') {
          const beside = path.join(directory, 'beside.ipynb');
          fs.writeFileSync(beside, '{}');
          void session.openSession(
            SessionConfig.createFromArgs({
              ...parseArgs(['--working-dir', name, beside]),
              cwd: directory
            } as any)
          );
        } else {
          session.handleOpenFilesOrFolders([name]);
        }
        await settle();
        expect(session.isLaunching).toBe(true);
        expect(showMessage).not.toHaveBeenCalled();
        fs.rmSync(name, { recursive: true });
        if (change === 'becomes a folder') {
          fs.mkdirSync(name);
        } else if (change === 'becomes a file') {
          fs.writeFileSync(name, '');
        }
        finish(0);
        await waitFor(() => !session.isLaunching);
        await settle();
        expect(showMessage).toHaveBeenCalledTimes(1);
        expect((showMessage.mock.calls[0] as any)[1].detail).toContain(name);
        expect(showWelcome).toHaveBeenCalledTimes(1);
        expect(spawn).not.toHaveBeenCalled();
        await expect(
          (await factory.createServer(options)).server.started
        ).resolves.toBe(true);
      }
    );

    it('starts the next launch when the one before it was closed', async () => {
      const factory = new JupyterServerFactory();
      const { server } = await factory.createServer(options);
      await server.started;
      void server.stop();
      const session = createSession(factory);
      session._wsSettings = new WorkspaceSettings(directory);
      session._sessionConfig = SessionConfig.createLocal(directory);
      session._beginLaunch();
      const closed = expect(session._createServerForSession()).rejects.toThrow(
        LaunchCancelledError
      );
      await settle();
      session._closeSession();
      const next = factory.createServer(options);
      await settle();
      finish(0);
      await closed;
      await expect((await next).server.started).resolves.toBe(true);
    });

    it('shows no error of a launch whose session was closed', async () => {
      const factory = new JupyterServerFactory();
      const { server } = await factory.createServer(options);
      await server.started;
      server.stop().catch(() => undefined);
      const session = createSession(factory);
      const name = path.join(directory, 'closed.ipynb');
      fs.writeFileSync(name, '{}');
      session.handleOpenFilesOrFolders([name]);
      await settle();
      session._closeSession();
      session._showProgressView.mockClear();
      finish(0, new Error('no engine'));
      await waitFor(() => !session.isLaunching);
      await settle();
      expect(session._showProgressView).not.toHaveBeenCalled();
    });

    it.each([
      ['closed', true],
      ['gone', false]
    ])(
      'starts nothing when the window is %s while an older session stops',
      async (_what, isOpen) => {
        const factory = new JupyterServerFactory();
        const session = createSession(factory);
        session._server = await factory.createServer(options);
        await session._server.server.started;
        session._sessionConfig = SessionConfig.createLocal(directory);
        const createServer = jest.spyOn(factory, 'createServer');
        const showWelcome = jest.spyOn(session, '_showWelcomeView');
        const name = path.join(directory, 'closed.ipynb');
        fs.writeFileSync(name, '{}');
        session.handleOpenFilesOrFolders([name]);
        await settle();
        if (isOpen) {
          session._closeSession();
        } else {
          session._disposed = true;
        }
        await settle();
        // Nothing else can start here yet.
        expect(session.isLaunching).toBe(true);
        expect(showWelcome).not.toHaveBeenCalled();
        finish(0);
        await waitFor(() => !session.isLaunching);
        await settle();
        expect(showWelcome).toHaveBeenCalledTimes(isOpen ? 1 : 0);
        expect(createServer).not.toHaveBeenCalled();
      }
    );

    it.each([
      ['the welcome page', undefined],
      ['the reason', new Error('no engine')]
    ])(
      'shows %s when a session that became ready was closed',
      async (_what, failure) => {
        let ready: () => void;
        (http.request as jest.Mock).mockImplementation((url, respond) => {
          ready = () => answerAtOnce(url, respond);
          return { on: jest.fn(), setTimeout: jest.fn(), end: jest.fn() };
        });
        const session = createSession();
        const showWelcome = jest.spyOn(session, '_showWelcomeView');
        const name = path.join(directory, 'closed.ipynb');
        fs.writeFileSync(name, '{}');
        session.handleOpenFilesOrFolders([name]);
        await waitFor(() => ready !== undefined);
        session._closeSession();
        ready!();
        await settle();
        expect(session.isLaunching).toBe(true);
        expect(session._updateContentView).not.toHaveBeenCalled();
        finish(0, failure);
        await waitFor(() => !session.isLaunching);
        await settle();
        expect(showWelcome).toHaveBeenCalledTimes(failure ? 0 : 1);
        expect(session._showProgressView).toHaveBeenCalledWith(
          'Closing the session'
        );
        if (failure) {
          expect(session._showProgressView).toHaveBeenLastCalledWith(
            expect.any(String),
            expect.stringContaining('no engine'),
            expect.any(Boolean)
          );
        }
      }
    );

    it('starts nothing for a window that was closed while it waited', async () => {
      const factory = new JupyterServerFactory();
      const { server } = await factory.createServer(options);
      await server.started;
      void server.stop();
      spawn.mockClear();
      const session = createSession(factory);
      session._sessionConfig = SessionConfig.createLocal(directory);
      session._wsSettings = new WorkspaceSettings(directory);
      const launch = expect(session._createServerForSession()).rejects.toThrow(
        LaunchCancelledError
      );
      await settle();
      session._disposed = true;
      finish(0);
      await launch;
      expect(spawn).not.toHaveBeenCalled();
      const next = await factory.createServer(options);
      await expect(next.server.started).resolves.toBe(true);
    });

    it('tries a failed removal again before the next launch', async () => {
      const factory = new JupyterServerFactory();
      const { server } = await factory.createServer(options);
      await server.started;
      const stopped = expect(server.stop()).rejects.toThrow('may still be');
      finish(0, new Error('no engine'));
      await stopped;
      expect(server.stopped).toBe(false);
      spawn.mockClear();

      const refused = expect(factory.createServer(options)).rejects.toThrow(
        'no engine'
      );
      await settle();
      finish(1, new Error('no engine'));
      await refused;
      expect(spawn).not.toHaveBeenCalled();

      const next = factory.createServer(options);
      await settle();
      finish(2);
      await expect((await next).server.started).resolves.toBe(true);
      expect(server.stopped).toBe(true);
    });

    it('tries a failed removal again when the app quits', async () => {
      const factory = new JupyterServerFactory();
      const { server } = await factory.createServer(options);
      await server.started;
      const stopped = expect(server.stop()).rejects.toThrow('no engine');
      finish(0, new Error('no engine'));
      await stopped;
      const quit = factory.dispose();
      finish(1);
      await quit;
      expect(server.stopped).toBe(true);
    });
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
    jest.clearAllMocks();
    session.handleOpenFilesOrFolders([file]);
    expect((await failed).message).toContain('already running');
    for (const run of [exec, execFile, execFileSync, execSync, spawn]) {
      expect(run).not.toHaveBeenCalled();
    }

    const stopped = server.stop();
    const [removal] = execFile.mock.calls;
    expect(removal[0]).toContain('rm -f');
    removal[removal.length - 1](null, '', '');
    await stopped;
    const next = await factory.createServer({ workingDirectory: directory });
    await expect(next.server.started).resolves.toBe(true);
  });

  it('opens the first file when two windows request the same desktop at once', async () => {
    const factory = new JupyterServerFactory();
    const starting = createSession(factory);
    const first = path.join(directory, 'first.ipynb');
    const otherFile = path.join(directory, 'other.ipynb');
    fs.writeFileSync(first, '{}');
    fs.writeFileSync(otherFile, '{}');
    const { attach, opened } = createLab({
      'neurodesktop-storage/first.ipynb': first,
      'neurodesktop-storage/other.ipynb': otherFile
    });
    attach(starting);
    const other = createSession(factory);
    const manager = new SessionWindowManager({ serverFactory: factory } as any);
    manager.windows.push(starting);
    jest.spyOn(manager, 'createNewEmptyWindow').mockReturnValue(other);
    const refused = new Promise<Error>(resolve => {
      other._setProgress = (_title: string, detail: string) =>
        resolve(new Error(detail));
      other._showSessionFailure = resolve;
    });
    manager.getOrCreateEmptyWindow().handleOpenFilesOrFolders([first]);
    manager.getOrCreateEmptyWindow().handleOpenFilesOrFolders([otherFile]);

    expect((await refused).message).toContain('already running');
    await waitFor(() => opened.length > 0);
    expect(opened).toEqual([first]);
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

  it('opens a window while others are still closing', async () => {
    const createWindow = () => {
      let destroyed = false;
      const window = Object.assign(new EventEmitter(), {
        isDestroyed: () => destroyed,
        getBounds: () => {
          if (destroyed) {
            throw new TypeError('Object has been destroyed');
          }
          return { x: 0, y: 0, width: 1, height: 1 };
        },
        setMenuBarVisibility: jest.fn(),
        show: jest.fn(),
        close: () => {
          window.emit('close');
          destroyed = true;
        }
      });
      return window;
    };
    (BrowserWindow as any).mockImplementation(createWindow);
    jest.spyOn(SessionWindow.prototype, 'load').mockReturnValue(undefined);
    jest
      .spyOn(SessionWindow.prototype as any, '_createProgressView')
      .mockReturnValue(undefined);
    const closing: Array<() => void> = [];
    jest
      .spyOn(SessionWindow.prototype as any, '_disposeSession')
      .mockImplementation(
        () => new Promise<void>(resolve => closing.push(resolve))
      );
    const app = {
      closeSettingsDialog: jest.fn(),
      closeAboutDialog: jest.fn()
    };
    const manager = new SessionWindowManager({ app } as any);
    jest
      .spyOn(manager as any, '_getNewWindowRect')
      .mockImplementation(() => ({ x: 0, y: 0, width: 1, height: 1 }));
    const first = manager.createNewEmptyWindow();
    const second = manager.createNewEmptyWindow();
    first.window.close();
    second.window.close();

    const third = manager.getOrCreateEmptyWindow();
    expect([first, second]).not.toContain(third);

    closing.forEach(finish => finish());
    await waitFor(() => manager.windows.length === 1);
    expect(manager.windows).toEqual([third]);
    expect(app.closeSettingsDialog).not.toHaveBeenCalled();
  });

  it('keeps a replacement session and its lab when the previous server finishes stopping', async () => {
    const session = createSession();
    let finish: () => void;
    session._server = {
      server: { stop: () => new Promise<void>(done => (finish = done)) }
    };
    session._labView = { view: {}, dispose: jest.fn() };
    const closing = session._disposeSession();
    const server = { server: { stop: jest.fn() } };
    const lab = { view: {}, dispose: jest.fn() };
    session._server = server;
    session._labView = lab;
    finish!();
    await closing;

    expect(session._server).toBe(server);
    expect(session._labView).toBe(lab);
    expect(lab.dispose).not.toHaveBeenCalled();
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
