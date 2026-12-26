import { EventEmitter } from 'events';
import { PassThrough } from 'stream';

const mockChild = Object.assign(new EventEmitter(), {
  // No real process group may get a signal from a test.
  pid: undefined as number | undefined,
  stdin: new PassThrough(),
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
  execSync: jest.fn(() => ''),
  spawn: jest.fn(() => mockChild)
}));
jest.mock('http', () => ({
  ...jest.requireActual('http'),
  request: jest.fn(() => ({
    on: jest.fn(),
    setTimeout: jest.fn(),
    end: jest.fn()
  }))
}));
jest.mock('../../package.json', () => ({ version: 'test' }), { virtual: true });
jest.mock('../telemetry', () => ({
  captureLocalSessionStartup: jest.fn(),
  captureMiniAppSelection: jest.fn()
}));

jest.mock('../welcomeview/welcomeview', () => ({
  WelcomeView: class {
    view = {
      setBounds: jest.fn(),
      webContents: { isDestroyed: () => false, close: jest.fn() }
    };
    load() {
      // Nothing to load.
    }
  }
}));

import { execFile, spawn } from 'child_process';
import { SessionWindowManager } from '../app';
import {
  EngineType,
  SettingType,
  userSettings,
  WorkspaceSettings
} from '../config/settings';
import { EventTypeMain } from '../eventtypes';
import {
  JupyterServer,
  JupyterServerFactory,
  LaunchCancelledError
} from '../server';
import { SessionWindow } from '../sessionwindow/sessionwindow';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// Set by Electron.
(process as any).resourcesPath = os.tmpdir();

describe('ending a launch', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'launch-cancel-'));
  const engine = (execFile as unknown) as jest.Mock;
  const options = {
    port: 57023,
    token: 'test',
    workingDirectory: directory,
    containerConfigName: 'neurodesk'
  };

  function createServer(engineType: EngineType, progressView: any = null) {
    const server = new JupyterServer(options, progressView);
    server.info.engine = engineType;
    return server;
  }

  const settle = () => jest.advanceTimersByTimeAsync(1000);

  async function print(line: string) {
    mockChild.stdout.write(line + '\n');
    await jest.advanceTimersByTimeAsync(0);
  }

  // Finishes the container removal that stop() asked for.
  function finishRemoval(error: Error | null = null) {
    const removal = engine.mock.calls.find(([command]) =>
      command.includes(' rm -f ')
    );
    removal[2](error, '', '');
  }

  // Launches from the welcome page of a window that can be destroyed.
  async function launchInWindow() {
    const handlers: Record<string, (...args: any[]) => Promise<void>> = {};
    const titles: string[] = [];
    const page = { isDestroyed: () => false, close: jest.fn() };
    const views: any[] = [];
    let destroyed = false;
    const window = Object.assign(new EventEmitter(), {
      isDestroyed: () => destroyed,
      setTitle: jest.fn()
    });
    Object.defineProperty(window, 'contentView', {
      get: () => {
        if (destroyed) {
          throw new Error('Object has been destroyed');
        }
        return {
          addChildView: (view: any) => views.push(view),
          removeChildView: (view: any) => views.splice(views.indexOf(view), 1)
        };
      }
    });
    const factory = new JupyterServerFactory();
    const session = Object.assign(Object.create(SessionWindow.prototype), {
      _evm: {
        registerEventHandler: (type: string, handler: any) =>
          (handlers[type] = handler),
        dispose: jest.fn()
      },
      _window: window,
      _progressView: {
        clearChildProcessLog: jest.fn(),
        setChildProcessLog: jest.fn(),
        setProgress: (title: string) => titles.push(title),
        setStartupProgress: jest.fn(),
        view: { view: { webContents: page } }
      },
      _progressViewVisible: false,
      _titleBarView: { showServerStatus: jest.fn(), setTitle: jest.fn() },
      _resizeViews: jest.fn(),
      _sessionConfigChanged: { emit: jest.fn() },
      _contentViewType: 'welcome',
      _engineType: EngineType.Docker,
      _serverFactory: { createServer: () => factory.createServer(options) },
      _showProgressView: (title: string) => titles.push(title)
    });
    session._registerListeners();
    session._updateContentView();
    const send = (type: EventTypeMain, ...args: string[]) =>
      handlers[type]({ sender: page }, ...args);
    const launchAgain = () =>
      handlers[EventTypeMain.CreateNewSession](
        { sender: session._welcomeView.view.webContents },
        'blank',
        'neurodesk'
      );
    const launch = launchAgain();
    await settle();
    session._wsSettings.save = jest.fn();
    expect(spawn).toHaveBeenCalled();
    return {
      handlers,
      launch,
      launchAgain,
      send,
      session,
      titles,
      views,
      close: () => {
        window.emit('close');
        destroyed = true;
      }
    };
  }

  beforeEach(() => {
    jest.clearAllMocks();
    mockChild.removeAllListeners();
    mockChild.stdin = new PassThrough();
    mockChild.stdout = new PassThrough();
    mockChild.stderr = new PassThrough();
    jest.spyOn(userSettings, 'getValue').mockReturnValue(directory);
    const getValue = WorkspaceSettings.prototype.getValue;
    jest
      .spyOn(WorkspaceSettings.prototype, 'getValue')
      .mockImplementation(function (this: WorkspaceSettings, key) {
        return key === SettingType.engineType
          ? EngineType.Docker
          : getValue.call(this, key);
      });
    jest.useFakeTimers();
  });

  afterEach(() => {
    engine.mockImplementation(() => mockChild);
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  afterAll(() => fs.rmSync(directory, { recursive: true }));

  it('leaves a window alone that was closed during the launch', async () => {
    const { launch, close } = await launchInWindow();
    mockChild.emit('exit', 0, null);
    close();
    await settle();
    finishRemoval();
    await expect(launch).resolves.toBeUndefined();
  });

  it('keeps the error on screen when Cancel is clicked too late', async () => {
    const { launch, send, titles } = await launchInWindow();
    await print('[neurodesk-app] Image download started');
    mockChild.emit('exit', 1, null);
    mockChild.emit('close', 1, null);
    await launch;
    await send(EventTypeMain.CancelSessionLaunch);
    expect(titles[titles.length - 1]).toBe('The image download failed');
  });

  it.each([null, new Error('no engine')])(
    'closes the session on the way to the welcome page (error: %s)',
    async error => {
      const { launch, send, session, titles, views } = await launchInWindow();
      const { server } = session._server;
      // The server runs, but its lab page did not load.
      server._launching = false;
      session._isLaunching = false;
      session._contentViewType = 'lab';
      session._progressViewVisible = true;
      await send(EventTypeMain.ShowWelcomeView);
      expect(engine.mock.calls[0][0]).toContain('rm -f');
      expect(session._progressViewVisible).toBe(true);
      finishRemoval(error);
      await launch;
      await settle();
      expect(server.stopped).toBe(error === null);
      expect(session._server).toBeNull();
      expect(session._contentViewType).toBe('welcome');
      expect(session._progressViewVisible).toBe(false);
      expect(views).toHaveLength(1);
      expect(titles.includes('The session could not be closed')).toBe(
        error !== null
      );
    }
  );

  it('leaves a failed launch on the first click', async () => {
    const { launch, send, session, titles } = await launchInWindow();
    engine.mockImplementation((_command, _options, done) => {
      done?.(new Error('no engine'), '', '');
      return mockChild;
    });
    mockChild.emit('exit', 1, null);
    mockChild.emit('close', 1, null);
    await launch;
    expect(titles[titles.length - 1]).toContain('Failed to create session');
    session._progressViewVisible = true;
    await send(EventTypeMain.ShowWelcomeView);
    await settle();
    expect(session._progressViewVisible).toBe(false);
    expect(titles).not.toContain('The session could not be closed');
  });

  it('says so when Cancel could not remove the container', async () => {
    const { launch, send, titles } = await launchInWindow();
    const cancelling = send(EventTypeMain.CancelSessionLaunch);
    finishRemoval(new Error('no engine'));
    await Promise.all([cancelling, launch]);
    expect(titles[titles.length - 1]).toBe('Failed to create session');
  });

  it('shows the reason of a failed launch as text', async () => {
    const { launch, session } = await launchInWindow();
    const details: string[] = [];
    session._showProgressView = (_title: string, detail: string) =>
      details.push(detail);
    mockChild.stderr.write('no <b>engine</b>');
    await settle();
    mockChild.emit('exit', 1, null);
    mockChild.emit('close', 1, null);
    await launch;
    expect(details[0]).toContain('no &lt;b&gt;engine&lt;/b&gt;');
    expect(details[0]).not.toContain('<b>');
  });

  it('takes only three messages from the progress page', async () => {
    const { handlers, launch, session, titles } = await launchInWindow();
    session._app = { showSettingsDialog: jest.fn() };
    session._progressViewVisible = true;
    const sender = session._progressView.view.view.webContents;
    const shown = [...titles];
    for (const type of Object.keys(handlers)) {
      if (
        type !== EventTypeMain.CancelSessionLaunch &&
        type !== EventTypeMain.ShowLogs &&
        type !== EventTypeMain.ShowWelcomeView
      ) {
        await handlers[type]({ sender }, 'value');
      }
    }
    expect(session._app.showSettingsDialog).not.toHaveBeenCalled();
    expect(session._progressViewVisible).toBe(true);
    expect(titles).toEqual(shown);
    const stopped = session._server.server.stop();
    finishRemoval();
    await Promise.all([stopped, launch]);
  });

  it('opens files in another window while one is starting', async () => {
    const { launch, send, session } = await launchInWindow();
    const manager = new SessionWindowManager({} as any);
    (manager as any)._windows = [session];
    const other = {} as SessionWindow;
    jest.spyOn(manager, 'createNewEmptyWindow').mockReturnValue(other);
    expect(manager.getOrCreateEmptyWindow()).toBe(other);

    const cancelling = send(EventTypeMain.CancelSessionLaunch);
    finishRemoval();
    await Promise.all([cancelling, launch]);
    expect(manager.getOrCreateEmptyWindow()).toBe(session);
  });

  it('starts one desktop when two are chosen quickly', async () => {
    const { launch, launchAgain, send, session } = await launchInWindow();
    const { server } = session._server;
    (spawn as jest.Mock).mockClear();
    void launchAgain();
    await settle();
    expect(spawn).not.toHaveBeenCalled();
    expect(session._server.server).toBe(server);

    const cancelling = send(EventTypeMain.CancelSessionLaunch);
    finishRemoval();
    await Promise.all([cancelling, launch]);
    expect(server.stopped).toBe(true);
    void launchAgain();
    await settle();
    expect(spawn).toHaveBeenCalled();
  });

  it('keeps the launch when a file is chosen', async () => {
    const { launch, send, session } = await launchInWindow();
    const { server } = session._server;
    engine.mockClear();
    const file = path.join(directory, 'chosen.ipynb');
    fs.writeFileSync(file, '{}');
    session.handleOpenFilesOrFolders([file]);
    await settle();
    // Nothing is stopped or removed.
    expect(engine).not.toHaveBeenCalled();
    expect(session._server.server).toBe(server);

    const cancelling = send(EventTypeMain.CancelSessionLaunch);
    finishRemoval();
    await Promise.all([cancelling, launch]);
  });

  it('opens no remote server dialog during a launch', async () => {
    const { handlers, session } = await launchInWindow();
    session._selectRemoteServerUrl = jest.fn();
    const click = () =>
      handlers[EventTypeMain.CreateNewRemoteSession]({
        sender: session._welcomeView.view.webContents
      });
    await click();
    expect(session._selectRemoteServerUrl).not.toHaveBeenCalled();
    session._isLaunching = false;
    await click();
    expect(session._selectRemoteServerUrl).toHaveBeenCalled();
  });

  it.each([
    ['during a launch', true, 'welcome', 0],
    ['after a desktop has started', false, 'lab', 0],
    ['on the welcome page', false, 'welcome', 1]
  ])(
    'handles a remote server that is chosen %s',
    async (_when, isLaunching, content, connections) => {
      const { send, session } = await launchInWindow();
      session._isLaunching = isLaunching;
      session._contentViewType = content;
      session._createSessionForRemoteUrl = jest.fn();
      const close = jest.fn();
      const { webContents } = session._progressView.view.view;
      session._remoteServerSelectDialog = { window: { webContents, close } };
      await send(
        EventTypeMain.SetRemoteServerOptions,
        'https://example.org/lab'
      );
      expect(close).toHaveBeenCalled();
      expect(session._createSessionForRemoteUrl).toHaveBeenCalledTimes(
        connections
      );
    }
  );

  it('shows that the settings could not be read, and can launch again', async () => {
    const {
      launch,
      launchAgain,
      send,
      session,
      titles
    } = await launchInWindow();
    const cancelling = send(EventTypeMain.CancelSessionLaunch);
    finishRemoval();
    await Promise.all([cancelling, launch]);
    const read = jest
      .spyOn(WorkspaceSettings.prototype, 'read')
      .mockImplementation(() => {
        throw new Error('broken settings');
      });
    const showProgress = session._showProgressView;
    const details: string[] = [];
    session._showProgressView = (title: string, detail: string) => {
      titles.push(title);
      details.push(detail);
    };
    await launchAgain();
    session._showProgressView = showProgress;
    expect(titles[titles.length - 1]).toContain('Failed to create session');
    expect(details[details.length - 1]).toContain('broken settings');
    expect(details[details.length - 1]).toContain(
      EventTypeMain.ShowWelcomeView
    );
    read.mockRestore();
    expect(session.isLaunching).toBe(false);
    (spawn as jest.Mock).mockClear();
    void launchAgain();
    await settle();
    expect(spawn).toHaveBeenCalled();
  });

  it('returns to one welcome page after each Cancel', async () => {
    const { launch, launchAgain, send, views } = await launchInWindow();
    const cancel = async (cancelled: Promise<void>) => {
      const cancelling = send(EventTypeMain.CancelSessionLaunch);
      finishRemoval();
      await Promise.all([cancelling, cancelled]);
      expect(views).toHaveLength(1);
      engine.mockClear();
    };
    await cancel(launch);
    const second = launchAgain();
    await settle();
    await cancel(second);
  });

  it('opens a file after a Cancel that could not clean up', async () => {
    const { launch, send, session } = await launchInWindow();
    const cancelling = send(EventTypeMain.CancelSessionLaunch);
    finishRemoval(new Error('no engine'));
    await Promise.all([cancelling, launch]);
    const create = jest
      .spyOn(session, '_createSessionForLocal')
      .mockResolvedValue(undefined);
    const file = path.join(directory, 'notebook.ipynb');
    fs.writeFileSync(file, '{}');
    session.handleOpenFilesOrFolders([file]);
    await settle();
    expect(create).toHaveBeenCalled();
  });

  it('shows no more progress after Cancel', async () => {
    const progressView = {
      setProgress: jest.fn(),
      setChildProcessLog: jest.fn()
    };
    const server = createServer(EngineType.Docker, progressView);
    const started = expect(server.start()).rejects.toThrow(
      LaunchCancelledError
    );
    await print('[neurodesk-app] Image download started');
    server.stop();
    finishRemoval();
    await started;
    progressView.setProgress.mockClear();
    await print('c606c8e8b92d: Downloading [=>] 1MB/12MB');
    expect(progressView.setProgress).not.toHaveBeenCalled();
  });

  it('does not start a server that was stopped', async () => {
    const server = createServer(EngineType.Docker);
    await server.stop();
    await expect(server.start()).rejects.toThrow(LaunchCancelledError);
    expect(spawn).not.toHaveBeenCalled();
  });

  it('keeps track of the other servers when one cannot be stopped', async () => {
    const factory = new JupyterServerFactory();
    const first = await factory.createServer(options);
    await settle();
    first.server.info.containerName = 'another-desktop';
    const second = await factory.createServer({ ...options, port: 57024 });
    await settle();
    const stopped = expect(factory.stopServer(first.factoryId)).rejects.toThrow(
      'no engine'
    );
    finishRemoval(new Error('no engine'));
    await stopped;
    await settle();
    engine.mockClear();
    const again = factory.stopServer(first.factoryId);
    finishRemoval();
    await expect(again).resolves.toBeUndefined();
    engine.mockClear();
    const other = factory.stopServer(second.factoryId);
    finishRemoval();
    await expect(other).resolves.toBeUndefined();
  });

  it.each([EngineType.Docker, EngineType.Podman])(
    'removes the container that the launch has marked (%s)',
    async engineType => {
      const server = createServer(engineType);
      const started = expect(server.start()).rejects.toThrow(
        LaunchCancelledError
      );
      await settle();
      const [scriptPath] = (spawn as jest.Mock).mock.calls[0];
      const labels = fs
        .readFileSync(scriptPath, 'utf8')
        .match(/--label sciget-launch-[0-9a-f]{32} /g);
      expect(labels?.length).toBeGreaterThan(0);
      const [label] = [...new Set(labels)].map(text => text.split(' ')[1]);
      const stopped = server.stop();
      expect(engine.mock.calls[0][0]).toContain(`"label=${label}"`);
      finishRemoval();
      await Promise.all([stopped, started]);
    }
  );

  it('keeps folder names out of the Windows script file', async () => {
    const storage = path.join(directory, 'José 日本');
    fs.mkdirSync(storage);
    (userSettings.getValue as jest.Mock).mockReturnValue(storage);
    const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      const server = createServer(EngineType.Docker);
      const started = expect(server.start()).rejects.toThrow(
        LaunchCancelledError
      );
      await settle();
      const [scriptPath, , { env }] = (spawn as jest.Mock).mock.calls[0];
      const script = fs.readFileSync(scriptPath, 'utf8');
      expect(script).toMatch(/^[\0-\x7f]*$/);
      expect(
        script.replace(/%(SCIGET_TEXT_\d+)%/g, (_, name) => env[name])
      ).toContain(`"${storage}":/neurodesktop-storage`);
      const stopped = server.stop();
      finishRemoval();
      await Promise.all([stopped, started]);
    } finally {
      Object.defineProperty(process, 'platform', original);
    }
  });

  it('stops only its own TinyRange processes', async () => {
    jest.spyOn(process, 'kill').mockReturnValue(true);
    mockChild.pid = 4242;
    const server = createServer(EngineType.TinyRange);
    const started = expect(server.start()).rejects.toThrow(
      LaunchCancelledError
    );
    await settle();
    await server.stop();
    await started;
    expect((spawn as jest.Mock).mock.calls[0][2].detached).toBe(true);
    mockChild.pid = undefined;
    expect(engine).toHaveBeenCalledTimes(1);
    const [command] = engine.mock.calls[0];
    expect(command).toMatch(/^kill -TERM -- -4242 /);
    expect(new Set(command.match(/kill -\w+ -- \S+/g))).toEqual(
      new Set(['TERM', '0', 'KILL'].map(name => `kill -${name} -- -4242`))
    );
  });
});
