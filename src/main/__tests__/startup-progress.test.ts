import { EventEmitter } from 'events';
import { runInNewContext } from 'vm';
import { SessionConfig } from '../config/sessionconfig';
import { EngineType } from '../config/settings';
import { LabView } from '../labview/labview';
import { imageProgress } from '../progressview/startup';
import { SessionWindow } from '../sessionwindow/sessionwindow';

jest.mock('../telemetry', () => ({}));

test('reports downloaded bytes without a percentage while transfers are planned', () => {
  const transfer = imageProgress('downloading', {
    completed_bytes: 1048576,
    total_bytes: 2097152,
    rate_bytes_per_second: 1048576,
    eta_seconds: null,
    planning_complete: false,
    artifacts: [{ artifact_id: 'kernel:linux', state: 'cached' }]
  }).transfer;

  expect(transfer.fraction).toBeUndefined();
  expect(transfer.amount).toBe('1.0 MiB downloaded');
  expect(transfer.estimate).toBe('1.0 MiB/s');
  expect(transfer.artifacts).toEqual([
    { name: 'Linux kernel', status: 'Cached' }
  ]);
});

test('reports a determinate transfer once all sizes are known', () => {
  const transfer = imageProgress('downloading', {
    completed_bytes: 1048576,
    total_bytes: 2097152,
    rate_bytes_per_second: 1048576,
    eta_seconds: 1,
    planning_complete: true,
    artifacts: []
  }).transfer;

  expect(transfer.fraction).toBe(0.5);
  expect(transfer.amount).toBe('1.0 MiB of 2.0 MiB');
  expect(transfer.estimate).toBe('1.0 MiB/s · 1s left');
});

test('a successful navigation clears an earlier main-frame failure', async () => {
  const webContents = Object.assign(new EventEmitter(), {
    loadURL: jest.fn().mockResolvedValue(undefined),
    isDestroyed: () => false,
    isLoadingMainFrame: () => false,
    setBackgroundThrottling: jest.fn(),
    executeJavaScript: jest.fn().mockResolvedValue(true)
  });
  const lab = Object.assign(Object.create(LabView.prototype) as LabView, {
    _view: { webContents },
    _sessionConfig: { url: new URL('http://localhost/lab') }
  });
  const reportFailure = jest.fn();
  lab.load(reportFailure);
  webContents.emit('did-fail-load', {}, -102, 'Connection refused', '', true);
  expect(await lab.waitForWorkspace(100)).toBe('failed');
  expect(reportFailure).toHaveBeenCalledTimes(1);

  webContents.emit('did-start-navigation', {
    isMainFrame: true,
    isSameDocument: false
  });
  webContents.emit('did-fail-load', {}, -3, 'Aborted', '', true);
  expect(await lab.waitForWorkspace(100)).toBe('ready');
  expect(reportFailure).toHaveBeenCalledTimes(1);
});

test('an open JupyterLab dialog is ready for interaction while the workspace is hidden', async () => {
  const dialog = { getBoundingClientRect: () => ({ width: 300, height: 200 }) };
  const webContents = {
    isDestroyed: () => false,
    isLoadingMainFrame: () => false,
    setBackgroundThrottling: jest.fn(),
    executeJavaScript: (source: string) =>
      Promise.resolve(
        runInNewContext(source, {
          document: {
            getElementById: () => null,
            querySelectorAll: () => [],
            querySelector: (selector: string) =>
              selector === 'dialog.jp-Dialog[open]' ? dialog : null
          },
          getComputedStyle: () => ({ visibility: 'visible' })
        })
      )
  };
  const lab = Object.assign(Object.create(LabView.prototype) as LabView, {
    _view: { webContents }
  });
  expect(await lab.waitForWorkspace(100)).toBe('ready');
});

test('a workspace that loads after both startup deadlines still dismisses the overlay', async () => {
  const contents = {
    reloadIgnoringCache: jest.fn(),
    invalidate: jest.fn()
  };
  const lab = {
    view: { webContents: contents },
    waitForWorkspace: jest
      .fn()
      .mockResolvedValueOnce('timeout')
      .mockResolvedValueOnce('timeout')
      .mockResolvedValueOnce('ready')
  };
  const hideProgress = jest.fn();
  const window = Object.assign(Object.create(SessionWindow.prototype), {
    _labView: lab,
    _window: { isDestroyed: () => false },
    _progressView: { setStartupProgress: jest.fn() },
    _setProgress: jest.fn(),
    _hideProgressView: hideProgress
  });

  await window._finishCrumbleLabStartup();
  expect(contents.reloadIgnoringCache).toHaveBeenCalledTimes(1);
  expect(hideProgress).toHaveBeenCalledTimes(1);
});

test.each([EngineType.Docker, EngineType.Podman])(
  '%s keeps startup progress visible until JupyterLab is ready with no files to open',
  async engine => {
    let ready: () => void;
    const lab = {
      labUIReady: new Promise<void>(resolve => {
        ready = resolve;
      }),
      openFiles: jest.fn()
    };
    const hideProgress = jest.fn();
    const window = Object.assign(Object.create(SessionWindow.prototype), {
      _labView: lab,
      _window: { isDestroyed: () => false },
      _server: { server: { info: { engine } } },
      _sessionConfigChanged: { emit: jest.fn() },
      _createServerForSession: jest.fn(),
      _updateContentView: jest.fn(),
      _updateSessionWindowPositionConfig: jest.fn(),
      _progressView: { clearChildProcessLog: jest.fn() },
      _showProgressView: jest.fn(),
      _hideProgressView: hideProgress
    });

    await window._createSessionForLocal(SessionConfig.createLocal());
    expect(hideProgress).not.toHaveBeenCalled();
    ready();
    await lab.labUIReady;
    expect(hideProgress).toHaveBeenCalledTimes(1);
  }
);
