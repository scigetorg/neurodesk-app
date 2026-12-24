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

  function createSession() {
    const factory = new JupyterServerFactory();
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

  afterEach(() => jest.restoreAllMocks());

  afterAll(() => fs.rmSync(directory, { recursive: true }));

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
