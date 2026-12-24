import { EventEmitter } from 'events';
import { PassThrough } from 'stream';

const mockChild = Object.assign(new EventEmitter(), {
  pid: 4242,
  stdin: new PassThrough(),
  stdout: new PassThrough(),
  stderr: new PassThrough(),
  kill: jest.fn()
});

jest.mock('child_process', () => ({
  ...jest.requireActual('child_process'),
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
jest.mock('../telemetry', () => ({
  captureLocalSessionStartup: jest.fn(),
  captureMiniAppSelection: jest.fn()
}));

import { execFile, spawn } from 'child_process';
import {
  EngineType,
  SettingType,
  userSettings,
  WorkspaceSettings
} from '../config/settings';
import { CrumbleCracker } from '../crumblecracker';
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
    let destroyed = false;
    const window = Object.assign(new EventEmitter(), {
      isDestroyed: () => destroyed
    });
    Object.defineProperty(window, 'contentView', {
      get: () => {
        if (destroyed) {
          throw new Error('Object has been destroyed');
        }
        return { removeChildView: jest.fn() };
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
        setProgress: (title: string) => titles.push(title),
        view: { view: { webContents: page } }
      },
      _progressViewVisible: true,
      _contentViewType: 'welcome',
      _welcomeView: { view: { webContents: page } },
      _engineType: EngineType.Docker,
      _serverFactory: { createServer: () => factory.createServer(options) },
      _showProgressView: (title: string) => titles.push(title)
    });
    session._registerListeners();
    const send = (type: EventTypeMain, ...args: string[]) =>
      handlers[type]({ sender: page }, ...args);
    const launch = send(EventTypeMain.CreateNewSession, 'blank', 'neurodesk');
    await settle();
    expect(spawn).toHaveBeenCalled();
    return {
      launch,
      send,
      titles,
      close: () => {
        session._wsSettings.save = jest.fn();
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
    await launch;
    await send(EventTypeMain.CancelSessionLaunch);
    expect(titles[titles.length - 1]).toBe('The image download failed');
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
    const second = await factory.createServer({ ...options, port: 57024 });
    const stopped = expect(factory.stopServer(first.factoryId)).rejects.toThrow(
      'no engine'
    );
    finishRemoval(new Error('no engine'));
    await stopped;
    await settle();
    await expect(factory.stopServer(first.factoryId)).rejects.toThrow(
      'Invalid server id'
    );
    engine.mockClear();
    const other = factory.stopServer(second.factoryId);
    finishRemoval();
    await expect(other).resolves.toBeUndefined();
  });

  it('does not report a stopped virtual machine as started', async () => {
    process.env.NEURODESK_CC_BINARY = process.execPath;
    let respond: (operation: any) => void = () => undefined;
    const lastOperation = new Promise(resolve => (respond = resolve));
    const responses: Record<string, any> = {
      '/v1/info': { capabilities: { jupyter_first: true } },
      '/v1/images/pull': { operation_id: 'pull' },
      '/v1/operations/pull': {
        state: 'succeeded',
        result: { image_id: 'abc' }
      },
      '/v1/vms': { operation_id: 'vm' },
      '/v1/operations/vm': lastOperation,
      '/v1/shutdown': {}
    };
    jest
      .spyOn(CrumbleCracker.prototype as any, 'api')
      .mockImplementation(async route => responses[route as string]);
    const server = createServer(EngineType.CrumbleCracker);
    const started = expect(server.start()).rejects.toThrow(
      LaunchCancelledError
    );
    await print(
      JSON.stringify({
        event: 'ready',
        protocol: 'ndappx',
        api_version: 1,
        pid: mockChild.pid,
        token: 'a'.repeat(43),
        base_url: 'http://127.0.0.1:54000/'
      })
    );
    await settle();
    const stopped = server.stop();
    respond({
      state: 'succeeded',
      result: {
        vm_id: 'vm',
        jupyter: { token: 'a'.repeat(64), url: 'http://127.0.0.1:57023/lab' }
      }
    });
    await settle();
    mockChild.emit('exit', 0, null);
    await stopped;
    delete process.env.NEURODESK_CC_BINARY;
    await started;
  });
});
