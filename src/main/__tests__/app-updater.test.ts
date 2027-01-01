import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { app } from 'electron';

const mockAutoUpdater = Object.assign(new EventEmitter(), {
  logger: null as any,
  autoDownload: true,
  autoInstallOnAppQuit: true,
  allowPrerelease: false,
  allowDowngrade: false,
  checkForUpdates: jest.fn(() => Promise.resolve()),
  downloadUpdate: jest.fn(() => Promise.resolve()),
  quitAndInstall: jest.fn()
});

jest.mock('electron-updater', () => ({
  autoUpdater: mockAutoUpdater
}));

import { AppUpdater } from '../updates/appUpdater';

function withPlatform<T>(platform: NodeJS.Platform, fn: () => T): T {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: platform });
  try {
    return fn();
  } finally {
    if (original) {
      Object.defineProperty(process, 'platform', original);
    }
  }
}

describe('AppUpdater lifecycle', () => {
  const resourcesDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'app-updater-res-')
  );

  beforeAll(() => {
    fs.writeFileSync(
      path.join(resourcesDir, 'app-update.yml'),
      'provider: github\nowner: scigetorg\nrepo: neurodesk-app\npublisherName:\n  - SignPath Foundation\n'
    );
  });

  afterAll(() => {
    fs.rmSync(resourcesDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockAutoUpdater.removeAllListeners();
    (app as any).isPackaged = true;
    (process as any).resourcesPath = resourcesDir;
  });

  afterEach(() => {
    (app as any).isPackaged = false;
  });

  it('transitions from tearing-down to ready-to-install and surfaces async quitAndInstall errors', async () => {
    await withPlatform('darwin', async () => {
      let stageDuringTeardown = '';
      const onInstallError = jest.fn();
      const updater = new AppUpdater({
        shouldCheckAutomatically: () => false,
        shouldAutoDownload: () => false,
        beforeInstall: async () => {
          stageDuringTeardown = updater.installStage;
          expect(updater.isTearingDownForInstall).toBe(true);
          expect(updater.isReadyForInstallerQuit).toBe(false);
        },
        onInstallError
      });
      updater.start();

      mockAutoUpdater.emit('update-downloaded', { version: '2.3.0' });
      const started = await updater.installUpdate();
      expect(started).toBe(true);
      expect(stageDuringTeardown).toBe('tearing-down');
      expect(updater.isReadyForInstallerQuit).toBe(true);
      expect(mockAutoUpdater.quitAndInstall).toHaveBeenCalledWith(true, true);

      // Simulate Squirrel/NSIS emitting an asynchronous error event.
      mockAutoUpdater.emit('error', new Error('installer binary missing'));
      expect(onInstallError).toHaveBeenCalledWith('installer binary missing');
      expect(updater.installStage).toBe('idle');
      updater.dispose();
    });
  });

  it('prompts at most once per version across repeated background checks', async () => {
    await withPlatform('win32', async () => {
      const onUpdatePrompt = jest.fn();
      const updater = new AppUpdater({
        shouldCheckAutomatically: () => true,
        shouldAutoDownload: () => false,
        beforeInstall: async () => undefined,
        onUpdatePrompt
      });
      updater.start();

      mockAutoUpdater.checkForUpdates.mockImplementation(async () => {
        mockAutoUpdater.emit('update-available', { version: '2.3.0' });
      });

      await updater.checkForUpdates('background');
      await updater.checkForUpdates('background');
      expect(onUpdatePrompt).toHaveBeenCalledTimes(1);

      // A newer version prompts again once.
      mockAutoUpdater.checkForUpdates.mockImplementation(async () => {
        mockAutoUpdater.emit('update-available', { version: '2.4.0' });
      });
      await updater.checkForUpdates('background');
      expect(onUpdatePrompt).toHaveBeenCalledTimes(2);
      updater.dispose();
    });
  });

  it('checks automatically after the setting is turned on without a restart', async () => {
    jest.useFakeTimers();
    try {
      await withPlatform('win32', async () => {
        let enabled = false;
        const updater = new AppUpdater({
          shouldCheckAutomatically: () => enabled,
          shouldAutoDownload: () => false,
          beforeInstall: async () => undefined
        });
        updater.start();

        // Startup timer fires while disabled -> no check.
        await jest.advanceTimersByTimeAsync(15000);
        expect(mockAutoUpdater.checkForUpdates).not.toHaveBeenCalled();

        // User enables automatic checks later -> next hourly poll runs.
        enabled = true;
        await jest.advanceTimersByTimeAsync(60 * 60 * 1000);
        expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
        updater.dispose();
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it('keeps Windows in manual mode when app-update.yml has no publisherName', () => {
    const unsignedDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'app-updater-unsigned-')
    );
    try {
      fs.writeFileSync(
        path.join(unsignedDir, 'app-update.yml'),
        'provider: github\nowner: scigetorg\nrepo: neurodesk-app\n'
      );
      (process as any).resourcesPath = unsignedDir;
      withPlatform('win32', () => {
        const updater = new AppUpdater({
          shouldCheckAutomatically: () => false,
          shouldAutoDownload: () => false,
          beforeInstall: async () => undefined
        });
        expect(updater.canAutoUpdate).toBe(false);
        updater.dispose();
      });
    } finally {
      (process as any).resourcesPath = resourcesDir;
      fs.rmSync(unsignedDir, { recursive: true, force: true });
    }
  });

  it('does not let a delayed rejected check abort an in-progress install', async () => {
    await withPlatform('darwin', async () => {
      let rejectCheck!: (err: Error) => void;
      mockAutoUpdater.checkForUpdates.mockImplementationOnce(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectCheck = reject;
          })
      );

      const onInstallError = jest.fn();
      const updater = new AppUpdater({
        shouldCheckAutomatically: () => false,
        shouldAutoDownload: () => false,
        beforeInstall: async () => undefined,
        onInstallError
      });
      updater.start();

      // Start a check that stays pending, then receive a downloaded update
      // and begin installing.
      const pendingCheck = updater.checkForUpdates('background');
      mockAutoUpdater.emit('update-downloaded', { version: '2.3.0' });

      const installPromise = updater.installUpdate();
      // The delayed check rejects before teardown finishes -> must NOT abort install.
      rejectCheck(new Error('transient feed timeout'));
      await pendingCheck;
      const started = await installPromise;

      expect(started).toBe(true);
      expect(onInstallError).not.toHaveBeenCalled();
      expect(mockAutoUpdater.quitAndInstall).toHaveBeenCalledWith(true, true);

      // Additional checks while downloaded are skipped.
      mockAutoUpdater.checkForUpdates.mockClear();
      await updater.checkForUpdates('background');
      expect(mockAutoUpdater.checkForUpdates).not.toHaveBeenCalled();
      updater.dispose();
    });
  });

  it('reports check, download, teardown timeout, and install failures via onFailure without double-reporting', async () => {
    await withPlatform('darwin', async () => {
      const onFailure = jest.fn();
      const onInstallError = jest.fn();
      const updater = new AppUpdater({
        shouldCheckAutomatically: () => false,
        shouldAutoDownload: () => false,
        beforeInstall: async () => undefined,
        onFailure,
        onInstallError
      });
      updater.start();

      mockAutoUpdater.checkForUpdates.mockImplementationOnce(async () => {
        const err = new Error('HTTP 503 checking feed');
        mockAutoUpdater.emit('error', err);
        throw err;
      });
      await updater.checkForUpdates('interactive');
      expect(onFailure).toHaveBeenCalledTimes(1);
      expect(onFailure).toHaveBeenCalledWith(
        'check',
        'interactive',
        expect.any(Error)
      );

      mockAutoUpdater.emit('update-available', { version: '2.4.0' });
      mockAutoUpdater.downloadUpdate.mockImplementationOnce(async () => {
        const err = new Error('ECONNRESET during download');
        mockAutoUpdater.emit('error', err);
        throw err;
      });
      await updater.downloadUpdate('interactive');
      expect(onFailure).toHaveBeenCalledTimes(2);
      expect(onFailure).toHaveBeenLastCalledWith(
        'download',
        'interactive',
        expect.any(Error)
      );

      mockAutoUpdater.emit('update-downloaded', { version: '2.4.0' });
      await updater.installUpdate();
      mockAutoUpdater.emit('error', new Error('Squirrel failed'));
      expect(onFailure).toHaveBeenCalledTimes(3);
      expect(onFailure).toHaveBeenLastCalledWith(
        'install',
        'interactive',
        expect.any(Error)
      );
      expect(onInstallError).toHaveBeenCalledTimes(1);
      updater.dispose();
    });
  });
});
