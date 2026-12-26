import { EventEmitter } from 'events';
import { PassThrough } from 'stream';

const mockChild = Object.assign(new EventEmitter(), {
  // No real process group may get a signal from a test.
  pid: undefined as number | undefined,
  stdout: new PassThrough(),
  stderr: new PassThrough(),
  kill: jest.fn()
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
jest.mock('../telemetry', () => ({ captureLocalSessionStartup: jest.fn() }));

import { exec, execFile, execFileSync, execSync, spawn } from 'child_process';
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
import { pathToFileURL } from 'url';
import * as vm from 'vm';

// Set by Electron.
(process as any).resourcesPath = os.tmpdir();

// Jupyter is ready.
const answerAtOnce = (_url: unknown, respond: (response: unknown) => void) => {
  process.nextTick(respond, { statusCode: 200, resume: jest.fn() });
  return { on: jest.fn(), setTimeout: jest.fn(), end: jest.fn() };
};

describe('a session window', () => {
  const directory = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'open-file-'))
  );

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
    for (let i = 0; i < 100 && !done(); i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  };

  describe('with a storage folder and an additional directory', () => {
    const at = (...parts: string[]) => path.join(directory, 'host', ...parts);
    const lab: Record<string, string> = {};
    let showMessage: jest.SpyInstance;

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
      fs.symlinkSync(at('extra/deep'), at('shortcut'));
      fs.symlinkSync(at('extra/deep/a.ipynb'), at('link.ipynb'));
      fs.symlinkSync(at('other'), at('hidden'));
      // The desktop's own home folder.
      lab['a.ipynb'] = 'a file of the desktop';
    });

    beforeEach(() => {
      jest.clearAllMocks();
      useFolders(at('storage'), at('extra'));
      showMessage = jest
        .spyOn(dialog, 'showMessageBox')
        .mockResolvedValue({} as any);
    });

    it.each([
      'storage/a.ipynb',
      "storage/deep/Anna's a.ipynb",
      'extra/a.ipynb',
      'extra/deep/a.ipynb'
    ])('opens exactly the file %s', async file => {
      const { attach, opened } = createLab(lab);
      const session = createSession();
      attach(session);
      session.handleOpenFilesOrFolders([at(file)]);
      await waitFor(() => opened.length > 0);
      expect(opened).toEqual([file]);
      expect(showMessage).not.toHaveBeenCalled();
    });

    it.each(['handleOpenFilesOrFolders', 'openSession', 'load'])(
      'names a file that the desktop cannot see, and starts nothing (%s)',
      async way => {
        const session = createSession();
        const running = { server: { stop: jest.fn() } };
        session._server = running;
        const config = SessionConfig.createLocalForFilesOrFolders([
          at('other/a.ipynb')
        ]);
        if (way === 'load') {
          session._window.contentView = { addChildView: jest.fn() };
          session._window.on = jest.fn();
          session._contentViewType = 'lab';
          session._sessionConfig = config;
        }
        session[way](
          way === 'handleOpenFilesOrFolders' ? [at('other/a.ipynb')] : config
        );
        await waitFor(() => showMessage.mock.calls.length > 0);
        expect(showMessage.mock.calls[0][1].detail).toContain(
          at('other/a.ipynb')
        );
        expect(running.server.stop).not.toHaveBeenCalled();
        expect(session._contentViewType).toBe('welcome');
        for (const run of [exec, execFile, execFileSync, execSync, spawn]) {
          expect(run).not.toHaveBeenCalled();
        }
      }
    );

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

      it.each([
        ['a file', () => [at('storage/a.ipynb')]],
        ['a folder', () => [at('storage')]],
        ['a file in it', () => [keep]],
        ['nothing', () => []]
      ])('starts nothing for %s', async (_what, names) => {
        const session = createSession();
        const running = { server: { stop: jest.fn() } };
        session._server = running;
        const config =
          SessionConfig.createLocalForFilesOrFolders(names()) ??
          SessionConfig.createLocal();
        await session.openSession(config);
        session.handleOpenFilesOrFolders(names());
        session._window.contentView = { addChildView: jest.fn() };
        session._window.on = jest.fn();
        session._contentViewType = 'lab';
        session._sessionConfig = config;
        session.load();
        expect(showMessage).toHaveBeenCalledTimes(names().length ? 3 : 2);
        expect(showMessage.mock.calls[0][1].detail).toContain('TinyRange');
        expect(running.server.stop).not.toHaveBeenCalled();
        expect(spawn).not.toHaveBeenCalled();
        expect(execFile).not.toHaveBeenCalled();
        expect(fs.existsSync(keep)).toBe(true);
      });

      it('refuses a storage folder with ".." after a symlink and clears nothing', async () => {
        fs.mkdirSync(at('card/target/deep'), { recursive: true });
        fs.mkdirSync(at('card/target/build/persist'), { recursive: true });
        fs.symlinkSync(at('card/target/deep'), at('card/via'));
        const file = at('card/target/build/persist/user.txt');
        fs.writeFileSync(file, 'mine');
        jest
          .spyOn(userSettings, 'getValue')
          .mockImplementation((key: SettingType) =>
            key === SettingType.engineType
              ? EngineType.TinyRange
              : key === SettingType.neurodesktopStorageDirectory
              ? `${at('card/via')}/..`
              : ''
          );
        const { server } = await new JupyterServerFactory().createServer({
          workingDirectory: at('storage'),
          containerConfigName: 'neurodesk'
        });
        await expect(server.started).rejects.toThrow("can't be used");
        expect(fs.existsSync(file)).toBe(true);
      });

      it.each([
        ['a folder', 'extra', 'extra'],
        ['a link', 'shortcut', 'extra/deep'],
        ['a link before ..', 'shortcut/sub/..', 'extra/deep'],
        ['the home folder', 'home', null]
      ])(
        'never changes permissions of the additional directory with TinyRange (%s)',
        async (_what, additional, mounted) => {
          for (const folder of ['home', 'extra/deep/sub']) {
            fs.mkdirSync(at(folder), { recursive: true });
          }
          jest.spyOn(app, 'getPath').mockReturnValue(at('home'));
          jest.spyOn(utils, 'getUserHomeDir').mockReturnValue(at('home'));
          jest
            .spyOn(WorkspaceSettings.prototype, 'getValue')
            .mockImplementation((key: SettingType) =>
              key === SettingType.engineType
                ? EngineType.TinyRange
                : key === SettingType.serverArgs
                ? `${at()}/${additional}`
                : ''
            );
          const { server } = await new JupyterServerFactory().createServer({
            workingDirectory: at('storage'),
            containerConfigName: 'neurodesk'
          });
          await server.started;
          const { script } = (server as any)._launch;
          if (mounted) {
            expect(script).toContain(`${at(mounted)}":/data `);
          } else {
            expect(script).not.toContain(':/data');
          }
          expect(script).not.toContain('find /data');
          expect(script).not.toMatch(/chmod[^\n;]*\/data/);
        }
      );

      it('clears nothing when the server gets such a launch', async () => {
        const item = await new JupyterServerFactory().createServer({
          workingDirectory: at('storage')
        });
        await expect(item.server.started).rejects.toThrow('TinyRange');
        expect(fs.existsSync(keep)).toBe(true);
      });
    });

    it('opens the file that was chosen when the storage link changes', async () => {
      fs.symlinkSync(at('storage'), at('storage-link'));
      useFolders(at('storage-link'), '');
      const { server } = await new JupyterServerFactory().createServer({
        workingDirectory: at('storage')
      });
      await server.started;
      fs.unlinkSync(at('storage-link'));
      fs.symlinkSync(at('extra'), at('storage-link'));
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
        const name = chosen.replace(at('storage'), 'neurodesktop-storage');
        const before = lab[name];
        // The engine mounts the folder only after it has the image.
        ((spawn as unknown) as jest.Mock).mockImplementationOnce(() => {
          fs.renameSync(at(folder), at('moved'));
          fs.symlinkSync(at('extra'), at(folder));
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
        fs.symlinkSync(at('extra'), at('storage'));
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

    it.each([
      ['is missing', 'gone', undefined],
      ['is the home folder', 'home', undefined],
      ['is a link', 'shortcut', 'extra/deep']
    ])(
      'leaves the home folder private when the additional directory %s',
      async (_what, additional, mounted) => {
        fs.mkdirSync(at('home'), { recursive: true });
        fs.chmodSync(at('home'), 0o700);
        jest.spyOn(app, 'getPath').mockReturnValue(at('home'));
        jest.spyOn(utils, 'getUserHomeDir').mockReturnValue(at('home'));
        useFolders(at('storage'), at(additional));
        const { server } = await new JupyterServerFactory().createServer({
          workingDirectory: at('storage')
        });
        await server.started;
        expect(fs.statSync(at('home')).mode & 0o777).toBe(0o700);
        expect(
          server.info.mounts!.slice(1).map(({ hostDirectory }) => hostDirectory)
        ).toEqual(mounted ? [at(mounted)] : []);
      }
    );

    (process.platform === 'linux' ? it : it.skip).each([
      ['extra', 0o700],
      ['shortcut', 0o700],
      ['shortcut/', 0o700],
      ['shortcut/.', 0o700],
      ['shortcut/sub/..', 0o700],
      ['shortcut/../private', 0o700],
      ['shortcut/../private/', 0o700],
      ['.', 0o700]
    ])(
      'keeps the permissions of the additional directory %s private',
      async (additional, mode) => {
        fs.mkdirSync(at('extra/deep/sub'), { recursive: true });
        fs.mkdirSync(at('private'), { recursive: true });
        fs.rmSync(at('extra/private'), { force: true });
        fs.symlinkSync(at('private'), at('extra/private'));
        for (const folder of ['.', 'extra', 'extra/deep', 'private']) {
          fs.chmodSync(at(folder), 0o700);
        }
        useFolders(at('storage'), `${at()}/${additional}`);
        const { server } = await new JupyterServerFactory().createServer({
          workingDirectory: at('storage')
        });
        await server.started;
        expect(fs.statSync(`${at()}/${additional}`).mode & 0o777).toBe(mode);
      }
    );

    it('checks the default folder when the command line names it', () => {
      jest.spyOn(utils, 'getUserHomeDir').mockReturnValue(at('other'));
      const session = createSession();
      session._window.contentView = { addChildView: jest.fn() };
      session._window.on = jest.fn();
      session._contentViewType = 'lab';
      session._createSessionForLocal = jest.fn(async () => undefined);
      session._sessionConfig = SessionConfig.createFromArgs({
        _: [at('other')],
        $0: '',
        cwd: directory,
        workingDir: undefined
      });
      session.load();
      expect(showMessage.mock.calls[0]?.[1].detail).toContain(at('other'));
      expect(session._createSessionForLocal).not.toHaveBeenCalled();
    });

    describe('for each way into the app', () => {
      type Way = 'first start' | 'second start' | 'dialog or double click';

      // Each opens the names as the app does, from the storage folder.
      async function choose(way: Way, names: string[], workingDir?: string) {
        const { attach, opened } = createLab(lab);
        const session = createSession();
        attach(session);
        if (way === 'dialog or double click') {
          session.handleOpenFilesOrFolders(names);
        } else {
          const config = SessionConfig.createFromArgs({
            ...parseArgs(
              workingDir === undefined
                ? names
                : ['--working-dir', workingDir, ...names]
            ),
            cwd: at('storage')
          } as any);
          if (way === 'second start') {
            await session.openSession(config);
          } else {
            session._window.contentView = { addChildView: jest.fn() };
            session._window.on = jest.fn();
            session._contentViewType = 'lab';
            session._sessionConfig = config;
            session.load();
          }
        }
        await waitFor(
          () => opened.length > 0 || showMessage.mock.calls.length > 0
        );
        return { opened, messages: showMessage.mock.calls.length };
      }

      beforeAll(() => {
        fs.symlinkSync(at('extra/deep'), at('storage/via'));
        fs.symlinkSync(at('gone'), at('storage/broken'));
        // The same name wherever a wrong reading of a path could lead.
        for (const folder of ['extra/extra', 'storage/storage', '.']) {
          fs.mkdirSync(at(folder), { recursive: true });
          fs.writeFileSync(at(folder, 'a.ipynb'), '{}');
          lab[
            path
              .join(folder, 'a.ipynb')
              .replace(/^storage/, 'neurodesktop-storage')
              .replace(/^extra/, 'data')
          ] = 'the wrong file';
        }
        fs.writeFileSync(at('storage/only-here.ipynb'), '{}');
        for (const [folder, what] of [
          ['abc', 'the wrong file'],
          ['"abc"', 'a quoted folder'],
          ['abc,deep', 'the wrong file'],
          ['-', 'a dash as folder']
        ]) {
          fs.mkdirSync(at('storage', folder));
          fs.writeFileSync(at('storage', folder, 'a.ipynb'), '{}');
          lab[`neurodesktop-storage/${folder}/a.ipynb`] = what;
        }
        for (const folder of ['deep/sub', 'deep\\sub']) {
          fs.mkdirSync(at('storage', folder), { recursive: true });
        }
        fs.writeFileSync(at('storage/a.\tipynb'), '{}');
        lab['neurodesktop-storage/a.\tipynb'] = 'the wrong file';
        fs.writeFileSync(at('storage/deep/a.ipynb'), '{}');
        lab['neurodesktop-storage/deep/a.ipynb'] = 'the last folder';
        for (const name of ['1', '1.0', '16', '0x10']) {
          fs.writeFileSync(at('storage', name), '{}');
          lab[`neurodesktop-storage/${name}`] = name;
        }
        fs.writeFileSync(at('storage/x y#%41.ipynb'), '{}');
        lab['neurodesktop-storage/only-here.ipynb'] = 'the wrong file';
        lab['neurodesktop-storage/x y#%41.ipynb'] = 'an unusual name';
      });

      // Rows are filled up below, or Jest would pass its done() for a gap.
      const uri = (file: string) => pathToFileURL(at(file)).href;
      const absolute: Array<[string, () => string, string?]> = [
        ['a file', () => at('storage/a.ipynb'), 'storage/a.ipynb'],
        ['a linked folder', () => at('shortcut/a.ipynb'), 'extra/deep/a.ipynb'],
        ['a linked file', () => at('link.ipynb'), 'extra/deep/a.ipynb'],
        [
          '.. in it',
          () => `${at('storage')}/deep/../a.ipynb`,
          'storage/a.ipynb'
        ],
        [
          '.. after a link',
          () => `${at('shortcut')}/../a.ipynb`,
          'extra/a.ipynb'
        ],
        ['a file address', () => uri('extra/a.ipynb'), 'extra/a.ipynb'],
        [
          'a file address with .. after a link',
          () =>
            `${uri('shortcut').replace(
              'file://',
              'FILE://LOCALHOST'
            )}/../a.ipynb`,
          'extra/a.ipynb'
        ],
        ...[
          ['another localhost', 'file://local%68ost', '/via/../a.ipynb'],
          ['an encoded /', 'file://', '/deep%2Fsub/../a.ipynb'],
          ['a \\', 'file://', '/deep\\sub/../a.ipynb'],
          ['a query', 'file://', '/a.ipynb?b'],
          ['a tab', 'file://', '/a.\tipynb']
        ].map(([what, host, end]): [string, () => string] => [
          `a file address with ${what}`,
          () => uri('storage').replace('file://', host) + end
        ]),
        [
          'a special name',
          () => uri('storage/x y#%41.ipynb'),
          'an unusual name'
        ],
        ['a missing file', () => at('storage/deep/only-here.ipynb')],
        ['a missing folder', () => at('storage/gone/a.ipynb')],
        [
          'missing after .. and a link',
          () => `${at('storage/via')}/../only-here.ipynb`
        ],
        ['a broken link', () => `${at('storage/broken')}/../a.ipynb`],
        ['a file that is not visible', () => at('other/a.ipynb')]
      ];

      for (const way of [
        'first start',
        'second start',
        'dialog or double click'
      ] as Way[]) {
        it.each(
          absolute.map(([what, name, expected]) => [
            what,
            name,
            expected
          ]) as typeof absolute
        )(`${way}: %s`, async (_what, name, expected) => {
          expect(await choose(way, [name()])).toEqual({
            opened: expected ? [expected] : [],
            messages: expected ? 0 : 1
          });
        });
      }

      const relative: Array<[string | undefined, string, string?]> = [
        [undefined, 'a.ipynb', 'storage/a.ipynb'],
        [undefined, './deep/../a.ipynb', 'storage/a.ipynb'],
        [undefined, '1.0', '1.0'],
        ['"abc"', 'a.ipynb', 'a quoted folder'],
        [undefined, '0x10', '0x10'],
        [undefined, '../extra/a.ipynb', 'extra/a.ipynb'],
        [undefined, 'via/a.ipynb', 'extra/deep/a.ipynb'],
        [undefined, 'via/../a.ipynb', 'extra/a.ipynb'],
        [undefined, 'via/../only-here.ipynb'],
        [undefined, 'broken/../a.ipynb'],
        [undefined, 'gone.ipynb'],
        ['.', 'a.ipynb', 'storage/a.ipynb'],
        ['../extra', 'deep/a.ipynb', 'extra/deep/a.ipynb'],
        ['via', 'a.ipynb', 'extra/deep/a.ipynb'],
        ['via', '../a.ipynb', 'extra/a.ipynb'],
        ['via/..', 'a.ipynb', 'extra/a.ipynb'],
        ['via', 'only-here.ipynb'],
        ['gone', 'a.ipynb'],
        ['gone/..', 'a.ipynb'],
        ['a.ipynb', 'a.ipynb'],
        ['-', 'a.ipynb', 'a dash as folder'],
        ['', 'a.ipynb']
      ];

      for (const way of ['first start', 'second start'] as Way[]) {
        it.each(
          relative.map(([folder, name, expected]) => [
            folder,
            name,
            expected
          ]) as typeof relative
        )(
          `${way}: --working-dir %s, %s`,
          async (workingDir, name, expected) => {
            expect(await choose(way, [name], workingDir)).toEqual({
              opened: expected ? [expected] : [],
              messages: expected ? 0 : 1
            });
          }
        );

        it(`${way}: an absolute file with a linked --working-dir`, async () => {
          const { opened } = await choose(way, [at('storage/a.ipynb')], 'via');
          expect(opened).toEqual(['storage/a.ipynb']);
        });
      }

      it.each([
        [['--working-dir="abc"', 'a.ipynb'], '"abc"'],
        [['--working-dir', "'abc'", 'a.ipynb'], "'abc'"],
        [['--working-dir', 'abc', '--working-dir', 'deep', 'a.ipynb'], 'deep'],
        [['"abc"', '--log-level="info"'], undefined],
        [['--working-dir="deep"', '--', '--working-dir="abc"'], '"deep"'],
        [['--working-dir', '-', 'a.ipynb'], '-'],
        [['--workingDir', '--deep', 'a.ipynb'], '--deep'],
        [['a.ipynb', '--working-dir'], ''],
        [['--working-dir=', 'a.ipynb'], ''],
        [
          ['--working-dir', 'deep', '--_=x', '-_=x', '--no-_', 'a.ipynb'],
          'deep'
        ],
        [['--working-dir', 'deep', '--_.x=x', '--foo', 'a.ipynb'], 'deep'],
        [['a.ipynb', '--working-dir', 'deep', '--log-level', 'info'], 'deep']
      ])('reads %j as typed', (args, workingDir) => {
        const parsed = parseArgs(args);
        expect(parsed.workingDir).toBe(workingDir);
        expect(parsed._).toEqual([
          args.includes('--')
            ? args[2]
            : workingDir === undefined
            ? '"abc"'
            : 'a.ipynb'
        ]);
        expect(parsed.logLevel).toBe('info');
      });

      it('opens nothing when one of two files is missing', async () => {
        expect(
          await choose('second start', ['a.ipynb', 'gone.ipynb'])
        ).toEqual({ opened: [], messages: 1 });
        expect(showMessage.mock.calls[0][1].detail).toContain('gone.ipynb');
        expect(spawn).not.toHaveBeenCalled();
      });

      it('shows the start page when nothing was chosen', () => {
        expect(
          SessionConfig.createFromArgs({
            _: [],
            $0: '',
            cwd: at('storage'),
            workingDir: undefined
          })
        ).toBeUndefined();
        expect(
          SessionConfig.createLocalForFilesOrFolders([''])
        ).toBeUndefined();
      });
    });

    it.each([
      ['a linked folder', 'shortcut/a.ipynb', 'extra/deep/a.ipynb'],
      ['a link to the file', 'link.ipynb', 'extra/deep/a.ipynb'],
      ['a linked folder that is not visible', 'hidden/a.ipynb', undefined]
    ])('follows %s', async (_how, file, expected) => {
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
    });

    it('opens files from two folders', async () => {
      const { attach, opened } = createLab(lab);
      const session = createSession();
      attach(session);
      session.handleOpenFilesOrFolders([
        at('storage/a.ipynb'),
        at('extra/deep/a.ipynb')
      ]);
      await waitFor(() => opened.length > 1);
      expect(opened).toEqual(['storage/a.ipynb', 'extra/deep/a.ipynb']);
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
      session._disposeSession = async () =>
        fs.rmSync(at('storage/b.ipynb'), { force: true });
      session.handleOpenFilesOrFolders([at('storage/b.ipynb')]);
      await waitFor(() => showMessage.mock.calls.length > 0);
      expect(showMessage.mock.calls[0]?.[1].detail).toContain('b.ipynb');
      expect(opened).toEqual([]);
    });

    it.each(['other', 'home'])(
      'names the chosen folder %s that the desktop cannot see',
      folder => {
        fs.mkdirSync(at('home'), { recursive: true });
        jest.spyOn(utils, 'getUserHomeDir').mockReturnValue(at('home'));
        const session = createSession();
        session.handleOpenFilesOrFolders([at(folder)]);
        expect(showMessage.mock.calls[0][1].detail).toContain(at(folder));
        expect(spawn).not.toHaveBeenCalled();
      }
    );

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
    for (const run of [exec, execFile, execSync, spawn]) {
      ((run as unknown) as jest.Mock).mockClear();
    }
    const { server } = await new JupyterServerFactory().createServer({
      workingDirectory: directory
    });
    await server.started;
    env.DOCKER_HOST = 'unix:///changed-later.sock';
    void server.stop();
    const used = [spawn, exec, execSync, execFile]
      .flatMap(run => ((run as unknown) as jest.Mock).mock.calls)
      .filter(([command]) => !command.includes('lsb_release'))
      .map(args => args.find((arg: any) => arg?.env)?.env);
    expect(used.length).toBeGreaterThan(2);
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

    beforeEach(() => jest.clearAllMocks());

    it.each([
      ['card', 'file', card, file],
      ['file', 'card', file, card],
      ['card', 'card', card, card]
    ])(
      'leaves it alone (%s, then %s)',
      async (_first, _second, first, second) => {
        // Only a card starts a TinyRange desktop.
        const engines =
          first === card
            ? [EngineType.Docker, EngineType.TinyRange]
            : [EngineType.Docker];
        for (const engine of engines) {
          jest
            .spyOn(WorkspaceSettings.prototype, 'getValue')
            .mockImplementation(key =>
              key === SettingType.engineType ? engine : ''
            );
          const factory = new JupyterServerFactory();
          const { server } = await factory.createServer(first);
          await server.started;
          jest.clearAllMocks();
          await expect(factory.createServer(second)).rejects.toThrow(
            'already running'
          );
          expect(server.stopped).toBe(false);
          for (const run of [exec, execFile, execFileSync, execSync, spawn]) {
            expect(run).not.toHaveBeenCalled();
          }
        }
      }
    );

    it('leaves every TinyRange desktop alone', async () => {
      jest
        .spyOn(WorkspaceSettings.prototype, 'getValue')
        .mockImplementation(key =>
          key === SettingType.engineType ? EngineType.TinyRange : ''
        );
      const factory = new JupyterServerFactory();
      const { server } = await factory.createServer(card);
      await server.started;
      server.info.containerName = 'microscopy-1000';
      await expect(factory.createServer(card)).rejects.toThrow(
        'already running'
      );
    });

    it('starts the same desktop in another engine', async () => {
      const factory = new JupyterServerFactory();
      const { server } = await factory.createServer(card);
      await server.started;
      server.info.engine = EngineType.Podman;
      const other = await factory.createServer(card);
      await expect(other.server.started).resolves.toBe(true);
      expect(server.stopped).toBe(false);
    });

    it('restarts its own container after the catalog changed', async () => {
      const catalog = createCatalog('restart.json');
      setContainerCatalog(catalog);
      const scripts: string[] = [];
      (spawn as jest.Mock).mockImplementation((script: string) => {
        scripts.push(fs.readFileSync(script, 'utf-8'));
        return mockChild;
      });
      const { server } = await new JupyterServerFactory().createServer(file);
      await server.started;
      const { containerName } = server.info;
      await catalog.refresh();
      (exec as jest.Mock).mockClear();
      (execSync as jest.Mock).mockClear();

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
      (exec as jest.Mock).mockClear();
      (execSync as jest.Mock).mockClear();
      const other = await factory.createServer(file);
      await other.server.started;
      expect(catalog.getIds()).toEqual(['neuroimaging']);
      expect(other.server.info.containerName).toContain('neurodeskapp');
      expect(
        [
          ...(exec as jest.Mock).mock.calls,
          ...(execSync as jest.Mock).mock.calls
        ].filter(([command]) => command.includes(server.info.containerName))
      ).toEqual([]);
    });

    it('starts a desktop that has a container of its own', async () => {
      const factory = new JupyterServerFactory();
      const { server } = await factory.createServer(card);
      await server.started;
      server.info.containerName = 'microscopy-1000';
      const other = await factory.createServer(card);
      await expect(other.server.started).resolves.toBe(true);
      expect(server.stopped).toBe(false);
    });
  });

  describe('while a container is being removed', () => {
    const options = { workingDirectory: directory };
    const removals = () =>
      ((execFile as unknown) as jest.Mock).mock.calls.filter(([command]) =>
        command.includes('rm -f')
      );
    const finish = (index: number, error: Error | null = null) =>
      removals()[index][2](error, '', '');
    const settle = () => new Promise(resolve => setTimeout(resolve, 20));

    beforeEach(() => jest.clearAllMocks());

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
          await waitFor(() => (spawn as any).mock.calls.length > 0);
          mockChild.emit('error', new Error('broken'));
          await expect(server.started).rejects.toThrow('broken');
          (http.request as jest.Mock).mockImplementation(answerAtOnce);
        } else {
          await server.started;
          void server.stop();
        }
        (spawn as jest.Mock).mockClear();
        const next = factory.createServer(options);
        await settle();
        expect(spawn).not.toHaveBeenCalled();
        finish(0);
        await expect((await next).server.started).resolves.toBe(true);
        expect(removals()).toHaveLength(1);
      }
    );

    it('starts only one of two launches that waited', async () => {
      const factory = new JupyterServerFactory();
      const { server } = await factory.createServer(options);
      await server.started;
      void server.stop();
      const launches = Promise.allSettled([
        factory.createServer(options),
        factory.createServer(options)
      ]);
      await settle();
      finish(0);
      const results: any[] = await launches;
      expect(results.map(({ status }) => status)).toEqual([
        'fulfilled',
        'rejected'
      ]);
      await results[0].value.server.started;
    });

    it('gives a later launch a server of its own', async () => {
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
        ((spawn as unknown) as jest.Mock).mockClear();
        const { attach, opened } = createLab({ 'data/a.ipynb': 'chosen' });
        const session = createSession(factory);
        attach(session);
        const name = path.join(directory, 'closed.ipynb');
        fs.writeFileSync(name, '{}');
        jest.spyOn(session, '_describeUnreachable').mockReturnValue(undefined);
        if (way === 'an opened file') {
          session.handleOpenFilesOrFolders([name]);
        } else {
          session._window.contentView = { addChildView: jest.fn() };
          session._window.on = jest.fn();
          session._contentViewType = 'lab';
          session._sessionConfig = SessionConfig.createLocalForFilesOrFolders([
            name
          ]);
          session.load();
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
        ((spawn as unknown) as jest.Mock).mockClear();
        const showMessage = jest
          .spyOn(dialog, 'showMessageBox')
          .mockResolvedValue({ response: 0, checkboxChecked: false });
        const folder = fs.realpathSync(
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
      jest.spyOn(session, '_describeUnreachable').mockReturnValue(undefined);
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
        jest.spyOn(session, '_describeUnreachable').mockReturnValue(undefined);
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
        jest.spyOn(session, '_describeUnreachable').mockReturnValue(undefined);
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
        expect(JSON.stringify(session._showProgressView.mock.calls)).toMatch(
          failure ? /Closing.*no engine/ : /Closing the session"\]\]$/
        );
      }
    );

    it('starts nothing for a window that was closed while it waited', async () => {
      const factory = new JupyterServerFactory();
      const { server } = await factory.createServer(options);
      await server.started;
      void server.stop();
      (spawn as jest.Mock).mockClear();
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
      (spawn as jest.Mock).mockClear();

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
      await expect(quit).resolves.toBeUndefined();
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
    (exec as any).mockClear();
    (execFile as any).mockClear();
    (execFileSync as any).mockClear();
    (execSync as any).mockClear();
    (spawn as any).mockClear();
    session.handleOpenFilesOrFolders([file]);
    expect((await failed).message).toContain('already running');
    for (const run of [exec, execFile, execFileSync, execSync, spawn]) {
      expect(run).not.toHaveBeenCalled();
    }

    const stopped = server.stop();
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
