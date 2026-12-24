jest.mock('../telemetry', () => ({ captureMiniAppSelection: jest.fn() }));
jest.mock('child_process', () => ({
  ...jest.requireActual('child_process'),
  execFile: jest.fn()
}));
import { execFile } from 'child_process';
import { dialog } from 'electron';
import log from 'electron-log';
import { EventTypeMain } from '../eventtypes';
import { JupyterServer } from '../server';
import { SessionWindow } from '../sessionwindow/sessionwindow';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const containerRemovals = () =>
  (execFile as jest.Mock).mock.calls.filter(
    ([command, args]) =>
      command === 'docker' &&
      Array.isArray(args) &&
      args.join(' ') === 'rm -f test'
  );

describe('shutdown ownership', () => {
  function server() {
    const instance = Object.create(JupyterServer.prototype);
    instance._info = { engine: 'docker', containerName: 'test' };
    instance._nbServer = {
      pid: 1234,
      kill: jest.fn(),
      removeAllListeners: jest.fn()
    };
    return instance;
  }
  beforeEach(() => jest.clearAllMocks());
  it('preserves the pending stop through startup failure and duplicate stop', async () => {
    const instance = server();
    const pending = instance.stop();
    let settled = false;
    pending.then(() => {
      settled = true;
    });
    instance._serverStartFailed();
    expect(instance.stop()).toBe(pending);
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(containerRemovals()).toHaveLength(1);
    const [, , options, callback] = containerRemovals()[0];
    expect(options).toMatchObject({
      timeout: 10000
    });
    callback(null, '', '');
    await pending;
    instance._serverStartFailed();
    expect(instance.stop()).toBe(pending);
    expect(containerRemovals()).toHaveLength(1);
  });
  it.each([
    [null, '', false],
    [new Error('missing'), 'No such container: test', false],
    [new Error('missing'), 'no container with name or ID test found', false],
    [new Error('daemon'), 'permission denied', true],
    [
      Object.assign(new Error('missing binary'), { code: 'ENOENT' }),
      'No such container',
      true
    ],
    [
      Object.assign(new Error('interrupted'), { signal: 'SIGTERM' }),
      'No such container',
      true
    ],
    [
      Object.assign(new Error('timeout'), { killed: true }),
      'No such container',
      true
    ]
  ])('settles removal %#', async (error, stderr, rejects) => {
    const instance = server();
    const pending = instance.stop();
    const assertion = rejects
      ? expect(pending).rejects.toBe(error)
      : expect(pending).resolves.toBeUndefined();
    const [, , , callback] = containerRemovals()[0];
    callback(error, '', stderr);
    await assertion;
  });
  it('rejects disposal and cleans up all views', async () => {
    const instance = Object.create(SessionWindow.prototype);
    const failure = new Error('daemon unavailable');
    instance._evm = { dispose: jest.fn() };
    instance._wsSettings = { save: jest.fn() };
    instance._server = { server: { stop: () => Promise.reject(failure) } };
    instance._window = {
      isDestroyed: () => false,
      contentView: { removeChildView: jest.fn() }
    };
    const close = jest.fn();
    const wc = { isDestroyed: () => false, close };
    const dispose = jest.fn();
    instance._labView = { view: {}, dispose };
    instance._titleBarView = { view: { webContents: wc } };
    instance._welcomeView = { view: { webContents: wc } };
    instance._progressView = { view: { view: { webContents: wc } } };
    const pending = instance.dispose();
    expect(instance.dispose()).toBe(pending);
    await expect(pending).rejects.toBe(failure);
    expect(instance.dispose()).toBe(pending);
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledTimes(3);
  });

  it('reports a failed stop when closing a session', async () => {
    const instance = Object.create(SessionWindow.prototype);
    const failure = new Error('daemon unavailable');
    instance._disposeSession = jest.fn().mockRejectedValue(failure);
    instance._updateContentView = jest.fn();
    await expect(instance._closeSession()).resolves.toBeUndefined();
    expect(dialog.showErrorBox).toHaveBeenCalledWith(
      'Failed to stop session',
      String(failure)
    );
    expect(instance._updateContentView).not.toHaveBeenCalled();
  });
});

describe('window close event boundary', () => {
  it('handles disposal rejection in the registered close listener', async () => {
    const instance = Object.create(SessionWindow.prototype);
    const on = jest.fn();
    instance._window = { on };
    instance._evm = { registerEventHandler: jest.fn() };
    const failure = new Error('daemon unavailable');
    instance.dispose = jest.fn().mockRejectedValue(failure);
    instance._registerListeners();
    const close = on.mock.calls.find(call => call[0] === 'close')[1];
    close();
    await Promise.resolve();
    expect(instance.dispose).toHaveBeenCalledTimes(1);
    expect(log.error).toHaveBeenCalledWith(
      'Failed to dispose session window:',
      failure
    );
  });
});

describe('welcome page events', () => {
  const welcomePage = {};
  const labPage = {};

  function createWindow(contentViewType: string) {
    const handlers: Record<string, any> = {};
    const started = jest.fn();
    const instance = Object.assign(Object.create(SessionWindow.prototype), {
      _contentViewType: contentViewType,
      _evm: {
        registerEventHandler: (type: string, handler: any) =>
          (handlers[type] = handler)
      },
      _labView: { view: { webContents: labPage } },
      _progressView: {
        clearChildProcessLog: () => {
          started();
          throw new Error('stop here');
        }
      },
      _welcomeView: { view: { webContents: welcomePage } },
      _window: { on: jest.fn() },
      _handleFileOrFolderOpenSession: started,
      _selectRemoteServerUrl: started
    });
    instance._registerListeners();
    return {
      started,
      send: (type: EventTypeMain, sender: any) =>
        handlers[type]({ sender }, []).catch(() => undefined)
    };
  }

  it.each([
    EventTypeMain.CreateNewSession,
    EventTypeMain.CreateNewRemoteSession,
    EventTypeMain.OpenFile,
    EventTypeMain.OpenFileOrFolder,
    EventTypeMain.OpenFolder
  ])('accepts %s from the welcome page only', async type => {
    const lab = createWindow('lab');
    await lab.send(type, labPage);
    expect(lab.started).not.toHaveBeenCalled();

    const welcome = createWindow('welcome');
    await welcome.send(type, welcomePage);
    expect(welcome.started).toHaveBeenCalledTimes(1);
  });
});

describe('launch script clean-up', () => {
  it('removes the script together with its folder', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'sciget_app'));
    const script = path.join(directory, 'launch.sh');
    fs.writeFileSync(script, '');
    const server = Object.create(JupyterServer.prototype);
    server._launchScriptPath = script;
    server._cleanupLaunchScript();
    expect(fs.existsSync(directory)).toBe(false);
  });
});
