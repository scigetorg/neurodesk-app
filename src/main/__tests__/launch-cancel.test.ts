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
  execFileSync: jest.fn(() => ''),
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
jest.mock('../telemetry');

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

import { exec, execFile, spawn } from 'child_process';
import { SessionWindowManager } from '../app';
import {
  EngineType,
  SettingType,
  userSettings,
  WorkspaceSettings
} from '../config/settings';
import { EventTypeMain } from '../eventtypes';
import {
  getUserScopedContainerName,
  JupyterServer,
  JupyterServerFactory,
  LaunchCancelledError
} from '../server';
import { SessionWindow } from '../sessionwindow/sessionwindow';
import * as utils from '../utils';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';

// Set by Electron.
(process as any).resourcesPath = os.tmpdir();

describe('ending a launch', () => {
  const directory = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), 'launch-cancel-'))
  );
  const engine = (execFile as unknown) as jest.Mock;
  let storage: string;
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
      _showProgressView: jest.fn((title: string) => titles.push(title))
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
    jest.spyOn(jest.requireActual('os'), 'tmpdir').mockReturnValue(directory);
    mockChild.removeAllListeners();
    mockChild.stdin = new PassThrough();
    mockChild.stdout = new PassThrough();
    mockChild.stderr = new PassThrough();
    storage = directory;
    const getSetting = userSettings.getValue.bind(userSettings);
    jest
      .spyOn(userSettings, 'getValue')
      .mockImplementation(key =>
        key === SettingType.neurodesktopStorageDirectory
          ? storage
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
    jest.useFakeTimers();
  });

  afterEach(() => {
    engine.mockImplementation(() => mockChild);
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  afterAll(() => fs.rmSync(directory, { recursive: true }));

  it('rejects a bad custom image tag before removing the previous desktop', async () => {
    const server = new JupyterServer(
      { ...options, imageVersion: 'latest;echo unexpected' },
      null
    );
    const failed = expect(server.start()).rejects.toThrow(/Invalid image tag/);
    await settle();
    expect(exec).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
    await failed;
  });

  it('cancels both callers waiting for a port without touching a new desktop', async () => {
    let assignPort: (port: number) => void;
    const port = new Promise<number>(resolve => (assignPort = resolve));
    const lookup = jest.spyOn(utils, 'getFreePort').mockReturnValue(port);
    const server = new JupyterServer({ ...options, port: undefined }, null);
    const starts = [server.start(), server.start()].map(start =>
      expect(start).rejects.toThrow(LaunchCancelledError)
    );
    await server.stop();
    // Another window may own the desktop by the time the port arrives.
    assignPort(57101);
    await settle();
    await Promise.all(starts);
    expect(lookup).toHaveBeenCalledTimes(1);
    expect(exec).not.toHaveBeenCalled();
    expect(spawn).not.toHaveBeenCalled();
  });

  it('leaves a window alone that was closed during the launch', async () => {
    const { launch, close, session, titles } = await launchInWindow();
    const { server } = session._server;
    const beforeClose = [...titles];
    mockChild.emit('exit', 0, null);
    close();
    await settle();
    finishRemoval();
    await launch;
    expect(server.stopped).toBe(true);
    expect(session.isLaunching).toBe(false);
    expect(titles).toEqual(beforeClose);
  });

  it('offers logs and a working way back when Jupyter asks for another sign-in', async () => {
    (http.request as jest.Mock).mockImplementationOnce((_url, respond) => {
      process.nextTick(respond, {
        statusCode: 302,
        headers: { location: '/login?next=%2Flab' },
        resume: jest.fn()
      });
      return { on: jest.fn(), setTimeout: jest.fn(), end: jest.fn() };
    });
    const { launch, send, session, views } = await launchInWindow();
    await launch;
    finishRemoval();
    const [title, message, animate] = session._showProgressView.mock.lastCall;
    expect(title).toBe('Could not sign in to the desktop');
    expect(animate).toBe(false);
    expect(message).toContain('sign-in token');
    expect(message).toContain(EventTypeMain.ShowLogs);
    expect(message).toContain(EventTypeMain.ShowWelcomeView);
    expect(message).not.toContain('Install Docker');

    await send(EventTypeMain.ShowWelcomeView);
    expect(views).toEqual([session._welcomeView.view]);
    expect(session.isLaunching).toBe(false);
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

  it.each([
    ['succeeds', null],
    ['fails', new Error('no engine')]
  ] as const)(
    'returns to the welcome page when closing the session %s',
    async (_outcome, error) => {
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
    const { handlers, session, send, launch } = await launchInWindow();
    session._selectRemoteServerUrl = jest.fn();
    const click = () =>
      handlers[EventTypeMain.CreateNewRemoteSession]({
        sender: session._welcomeView.view.webContents
      });
    await click();
    expect(session._selectRemoteServerUrl).not.toHaveBeenCalled();
    const cancelling = send(EventTypeMain.CancelSessionLaunch);
    finishRemoval();
    await Promise.all([cancelling, launch]);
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
    await again;
    expect(first.server.stopped).toBe(true);
    expect(second.server.stopping).toBe(false);
    engine.mockClear();
    const other = factory.stopServer(second.factoryId);
    finishRemoval();
    await other;
    expect(second.server.stopped).toBe(true);
  });

  it.each([EngineType.Docker, EngineType.Podman])(
    'removes the container that the launch has marked (%s)',
    async engineType => {
      const server = createServer(engineType);
      const started = expect(server.start()).rejects.toThrow(
        LaunchCancelledError
      );
      await settle();
      const [, , { env }] = (spawn as jest.Mock).mock.calls[0];
      const labels = fs
        .readFileSync(env.SCIGET_LAUNCH_SCRIPT, 'utf8')
        .match(/--label sciget-launch-[0-9a-f]{32} /g);
      expect(labels?.length).toBeGreaterThan(0);
      const unique = new Set(labels);
      expect(unique.size).toBe(1);
      const label = labels![0].split(' ')[1];
      const stopped = server.stop();
      expect(engine.mock.calls[0][0]).toContain(`"label=${label}"`);
      finishRemoval();
      await Promise.all([stopped, started]);
    }
  );

  it('keeps folder names out of the Windows script file', async () => {
    storage = path.join(directory, 'José 日本');
    fs.mkdirSync(storage);
    const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      const server = createServer(EngineType.Docker);
      const started = expect(server.start()).rejects.toThrow(
        LaunchCancelledError
      );
      await settle();
      const [, , { env }] = (spawn as jest.Mock).mock.calls[0];
      const script = fs.readFileSync(env.SCIGET_LAUNCH_SCRIPT, 'utf8');
      expect(script).toMatch(/^[\0-\x7f]*$/);
      expect(
        script.replace(/%(SCIGET_TEXT_\d+)%/g, (_, name) => env[name])
      ).toContain(`"${storage.replace(/\\/g, '//')}":/neurodesktop-storage`);
      const stopped = server.stop();
      finishRemoval();
      await Promise.all([stopped, started]);
    } finally {
      Object.defineProperty(process, 'platform', original);
    }
  });

  it('stops only its own TinyRange processes', async () => {
    const isWin = process.platform === 'win32';
    jest.spyOn(process, 'kill').mockReturnValue(true);
    mockChild.pid = 4242;
    try {
      const server = createServer(EngineType.TinyRange);
      const started = expect(server.start()).rejects.toThrow(
        LaunchCancelledError
      );
      await settle();
      await server.stop();
      await started;
      expect(server.info.containerName).toBe(
        getUserScopedContainerName('neurodeskapp')
      );
      const commands = ((exec as unknown) as jest.Mock).mock.calls.map(
        ([command]) => command
      );
      expect(commands).not.toContainEqual(
        expect.stringMatching(/\b(rm -f|ps -q)\b/)
      );
      expect((spawn as jest.Mock).mock.calls[0][2].detached).toBe(!isWin);
      expect(engine).toHaveBeenCalledTimes(1);
      const [command] = engine.mock.calls[0];
      if (isWin) {
        expect(command).toBe('taskkill /PID 4242 /T /F >NUL 2>&1 & ');
      } else {
        expect(command).toMatch(/^kill -TERM -- -4242 /);
        expect(new Set(command.match(/kill -\w+ -- \S+/g))).toEqual(
          new Set(['TERM', '0', 'KILL'].map(name => `kill -${name} -- -4242`))
        );
      }
    } finally {
      mockChild.pid = undefined;
    }
  });

  it('leaves no pending timers after a launch becomes ready, fails, or is stopped', async () => {
    // Ready: deadline and readiness timers are cleared on resolve.
    (http.request as jest.Mock).mockImplementationOnce((_url, respond) => {
      Promise.resolve().then(() =>
        respond({ statusCode: 200, resume: jest.fn() })
      );
      return { on: jest.fn(), setTimeout: jest.fn(), end: jest.fn() };
    });
    const readyServer = createServer(EngineType.Docker);
    await readyServer.start();
    expect(jest.getTimerCount()).toBe(0);

    // Failed: deadline and readiness timers are cleared on error.
    const failedServer = createServer(EngineType.Docker);
    const failed = expect(failedServer.start()).rejects.toThrow('broken');
    await settle();
    mockChild.emit('error', new Error('broken'));
    finishRemoval();
    await failed;
    expect(jest.getTimerCount()).toBe(0);

    // Stopped: early exit diagnostics are preserved and exit timers are cleared,
    // and an exit arriving after stop() starts no new timer.
    engine.mockClear();
    const stoppedServer = createServer(EngineType.Docker);
    const cancelled = expect(stoppedServer.start()).rejects.toThrow(
      LaunchCancelledError
    );
    await settle();
    mockChild.emit('exit', 1, null);
    const stopping = stoppedServer.stop();
    mockChild.emit('exit', 1, null);
    finishRemoval();
    await Promise.all([stopping, cancelled]);
    expect(stoppedServer.launchDiagnostics.launcherExitedEarly).toBe(true);
    expect(stoppedServer.launchDiagnostics.exitCode).toBe(1);
    expect(jest.getTimerCount()).toBe(0);
  });
});
