import { EventEmitter } from 'events';
import {
  classifyLaunchFailure,
  DesktopRunningError,
  ImageDownloadError,
  ServerAuthError,
  TINYRANGE_NEEDS_CARD
} from '../launchErrors';

jest.mock('../telemetry', () => ({
  captureSessionViewFailed: jest.fn(),
  captureSessionViewLoaded: jest.fn(),
  captureTeardownFailed: jest.fn(),
  registerWebContentsViewType: jest.fn()
}));

import { LabView } from '../labview/labview';
import {
  captureSessionViewFailed,
  captureSessionViewLoaded
} from '../telemetry';

describe('classifyLaunchFailure', () => {
  it.each([
    [
      new ServerAuthError('rejected'),
      { stage: 'jupyter_startup' as const },
      'jupyter_auth_rejected',
      true
    ],
    [
      new DesktopRunningError('already running'),
      { stage: 'prepare' as const },
      'desktop_already_running',
      false
    ],
    [
      new ImageDownloadError('No data was received for 10 minutes'),
      { stage: 'image_download' as const, timedOut: true },
      'download_stalled',
      false
    ],
    [
      new Error('docker: command not found'),
      { stage: 'engine_check' as const, engineMissing: true },
      'engine_not_installed',
      false
    ],
    [
      new Error(
        'permission denied while trying to connect to the Docker daemon socket'
      ),
      { stage: 'engine_check' as const },
      'engine_permission_denied',
      false
    ],
    [
      new Error(
        'Cannot connect to the Docker daemon at unix:///var/run/docker.sock'
      ),
      { stage: 'engine_check' as const },
      'engine_not_running',
      false
    ],
    [
      new Error('TinyRange is not supported on Intel Macs.'),
      { stage: 'prepare' as const },
      'unsupported_platform',
      false
    ],
    [
      new Error(TINYRANGE_NEEDS_CARD),
      { stage: 'prepare' as const },
      'tinyrange_needs_card',
      false
    ],
    [
      new Error('Error response from daemon: manifest unknown'),
      { stage: 'image_download' as const },
      'image_not_found',
      true
    ],
    [
      new Error('no matching manifest for linux/arm64/v8'),
      { stage: 'image_download' as const },
      'image_arch_unsupported',
      true
    ],
    [
      new Error('toomanyrequests: You have reached your pull rate limit'),
      { stage: 'image_download' as const },
      'registry_rate_limited',
      false
    ],
    [
      new Error('x509: certificate signed by unknown authority'),
      { stage: 'image_download' as const },
      'tls_certificate',
      false
    ],
    [
      new Error('Bind for 127.0.0.1:8888 failed: port is already allocated'),
      { stage: 'container_start' as const },
      'port_in_use',
      false
    ],
    [
      new Error('write /var/lib/docker: no space left on device'),
      { stage: 'image_download' as const },
      'disk_full',
      false
    ],
    [
      new Error('docker run timed out'),
      { stage: 'container_start' as const, exitCode: 124 },
      'container_start_timeout',
      true
    ],
    [
      new Error('Failed to launch container from Promise'),
      { stage: 'jupyter_startup' as const, timedOut: true },
      'jupyter_startup_timeout',
      true
    ],
    [
      new Error('Failed to launch container from Promise'),
      { stage: 'jupyter_startup' as const, launcherExitedEarly: true },
      'container_exited_during_startup',
      true
    ]
  ])(
    'classifies %p into %s (captureException=%s)',
    (error, diagnostics, expectedReason, expectedCapture) => {
      const result = classifyLaunchFailure(error, diagnostics);
      expect(result.failureReason).toBe(expectedReason);
      expect(result.shouldCaptureException).toBe(expectedCapture);
    }
  );
});

describe('LabView load failure telemetry', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  function createLabView(isRemote: boolean) {
    const wc = Object.assign(new EventEmitter(), {
      loadURL: jest.fn(() => Promise.resolve()),
      executeJavaScript: jest.fn(() => Promise.resolve()),
      setWindowOpenHandler: jest.fn(),
      isDestroyed: jest.fn(() => false),
      close: jest.fn(),
      session: {
        clearCache: jest.fn(() => Promise.resolve()),
        clearAuthCache: jest.fn(() => Promise.resolve()),
        clearStorageData: jest.fn(() => Promise.resolve()),
        flushStorageData: jest.fn(() => Promise.resolve())
      }
    });
    const { WebContentsView } = require('electron');
    (WebContentsView as jest.Mock).mockImplementationOnce(() => ({
      setBackgroundColor: jest.fn(),
      setBounds: jest.fn(),
      webContents: wc
    }));

    const view = new LabView({
      isDarkTheme: false,
      parent: { window: { isDestroyed: () => false } } as any,
      sessionConfig: {
        isRemote,
        persistSessionData: false,
        workingDirectory: '',
        url: new URL('http://127.0.0.1:8888/lab?token=secret')
      } as any
    });
    return { view, wc };
  }

  it('ignores subframe failures and ERR_ABORTED, then still catches a subsequent main-frame failure', () => {
    const { view, wc } = createLabView(true);
    const errorCallback = jest.fn();
    view.load(errorCallback);

    // Subframe failure must not consume the handler or report failure
    wc.emit(
      'did-fail-load',
      {},
      -105,
      'ERR_NAME_NOT_RESOLVED',
      'https://x',
      false
    );
    expect(errorCallback).not.toHaveBeenCalled();
    expect(captureSessionViewFailed).not.toHaveBeenCalled();

    // Main-frame ERR_ABORTED (-3) must be ignored
    wc.emit('did-fail-load', {}, -3, 'ERR_ABORTED', 'https://x', true);
    expect(errorCallback).not.toHaveBeenCalled();
    expect(captureSessionViewFailed).not.toHaveBeenCalled();

    // Real main-frame failure is reported once
    wc.emit(
      'did-fail-load',
      {},
      -102,
      'ERR_CONNECTION_REFUSED',
      'https://x',
      true
    );
    expect(errorCallback).toHaveBeenCalledWith(-102, 'ERR_CONNECTION_REFUSED');
    expect(captureSessionViewFailed).toHaveBeenCalledTimes(1);
    expect(captureSessionViewFailed).toHaveBeenCalledWith({
      sessionType: 'remote',
      kind: 'load',
      errorCode: -102,
      errorName: 'ERR_CONNECTION_REFUSED'
    });
    void view.dispose();
  });

  it('reports HTTP 502 navigation failures and successful loads cleanly', () => {
    const { view: failView, wc: failWc } = createLabView(true);
    failView.load();
    failWc.emit(
      'did-navigate',
      {},
      'https://hub.example/lab',
      502,
      'Bad Gateway'
    );
    expect(captureSessionViewFailed).toHaveBeenCalledWith({
      sessionType: 'remote',
      kind: 'http',
      httpStatus: 502
    });
    void failView.dispose();

    const { view: okView, wc: okWc } = createLabView(false);
    okView.load();
    okWc.emit('did-finish-load');
    expect(captureSessionViewLoaded).toHaveBeenCalledWith(
      'local',
      expect.any(Number)
    );
    void okView.dispose();
  });
});
