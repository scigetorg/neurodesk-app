import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { app, net, powerMonitor } from 'electron';

const mockAutoUpdater = Object.assign(new EventEmitter(), {
  autoDownload: true,
  autoInstallOnAppQuit: true,
  checkForUpdates: jest.fn(),
  downloadUpdate: jest.fn(),
  quitAndInstall: jest.fn()
});
jest.mock('electron-updater', () => ({ autoUpdater: mockAutoUpdater }));

import { AppUpdater, IAppUpdaterOptions } from '../updates/appUpdater';

describe('AppUpdater lifecycle', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const originalResources = process.resourcesPath;
  const version = '2.3.0';
  let updater: AppUpdater;
  let directory: string;

  function start(options: Partial<IAppUpdaterOptions> = {}, os = 'win32') {
    Object.defineProperty(process, 'platform', { value: os });
    updater = new AppUpdater({
      shouldCheckAutomatically: () => false,
      shouldAutoDownload: () => false,
      beforeInstall: async () => undefined,
      ...options
    });
    updater.start();
  }

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'updater-'));
    fs.writeFileSync(
      path.join(directory, 'app-update.yml'),
      'provider: github\npublisherName:\n  - SignPath Foundation\n'
    );
    (process as any).resourcesPath = directory;
    jest.replaceProperty(app, 'isPackaged', true);
    jest.spyOn(app, 'getVersion').mockReturnValue('2.2.3');
    jest.clearAllMocks();
    mockAutoUpdater.checkForUpdates.mockReset().mockResolvedValue(undefined);
    mockAutoUpdater.downloadUpdate.mockReset().mockResolvedValue(undefined);
    mockAutoUpdater.autoDownload = true;
    mockAutoUpdater.autoInstallOnAppQuit = true;
  });

  afterEach(() => {
    updater?.dispose();
    jest.useRealTimers();
    jest.restoreAllMocks();
    Object.defineProperty(process, 'platform', platform);
    (process as any).resourcesPath = originalResources;
    fs.rmSync(directory, { recursive: true, force: true });
  });

  it('keeps unsigned Windows builds on manual releases even when auto-download is enabled', async () => {
    fs.writeFileSync(
      path.join(directory, 'app-update.yml'),
      'provider: github\n'
    );
    const onUpdatePrompt = jest.fn();
    start({ onUpdatePrompt, shouldAutoDownload: () => true });
    (net.fetch as jest.Mock)
      .mockResolvedValueOnce(new Response('version: 2.2.3'))
      .mockResolvedValueOnce(new Response('version: 2.10.0'));
    expect((await updater.checkForUpdates('background')).status).toBe(
      'up-to-date'
    );
    await updater.checkForUpdates('background');
    expect(onUpdatePrompt).toHaveBeenCalledTimes(1);
    expect(onUpdatePrompt).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'manual',
        availableVersion: '2.10.0',
        canAutoUpdate: false
      })
    );
    expect(mockAutoUpdater.checkForUpdates).not.toHaveBeenCalled();
    expect(mockAutoUpdater.downloadUpdate).not.toHaveBeenCalled();
  });

  it('prompts once per version in the background and leaves interactive results in the dialog', async () => {
    const onUpdatePrompt = jest.fn();
    start({ onUpdatePrompt });
    let latest = version;
    mockAutoUpdater.checkForUpdates.mockImplementation(async () => {
      mockAutoUpdater.emit('update-available', { version: latest });
    });
    await updater.checkForUpdates('interactive');
    expect(onUpdatePrompt).not.toHaveBeenCalled();
    await updater.checkForUpdates('background');
    await updater.checkForUpdates('background');
    latest = '2.4.0';
    await updater.checkForUpdates('background');
    expect(
      onUpdatePrompt.mock.calls.map(([state]) => state.availableVersion)
    ).toEqual([version, latest]);
    expect(mockAutoUpdater.downloadUpdate).not.toHaveBeenCalled();
  });

  it('recovers from a failed automatic download and offers the completed update once', async () => {
    const onUpdatePrompt = jest.fn();
    start({ shouldAutoDownload: () => true, onUpdatePrompt });
    mockAutoUpdater.checkForUpdates.mockImplementation(async () => {
      mockAutoUpdater.emit('update-available', {
        version,
        releaseNotes:
          '<p>Fixes &amp; <b>speedups</b></p><ul><li>Faster startup</li></ul>'
      });
    });
    mockAutoUpdater.downloadUpdate.mockRejectedValueOnce(
      new Error('network reset')
    );
    await updater.checkForUpdates('background');
    expect(updater.state).toMatchObject({
      status: 'available',
      availableVersion: version,
      canRetry: true,
      errorMessage: 'network reset',
      releaseNotes: 'Fixes & speedups\n• Faster startup'
    });
    expect(onUpdatePrompt).not.toHaveBeenCalled();

    const retry = updater.downloadUpdate();
    mockAutoUpdater.emit('download-progress', { percent: 42.6 });
    expect(updater.state).toMatchObject({
      status: 'downloading',
      downloadPercent: 43,
      errorMessage: null
    });
    mockAutoUpdater.emit('update-downloaded', { version });
    await retry;
    mockAutoUpdater.emit('update-downloaded', { version });
    expect(mockAutoUpdater.downloadUpdate).toHaveBeenCalledTimes(2);
    expect(onUpdatePrompt).toHaveBeenCalledTimes(1);
    expect(onUpdatePrompt).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'downloaded',
        downloadedVersion: version,
        downloadPercent: 100
      })
    );
  });

  it('honors a changed setting at the next poll and retries a transient failure', async () => {
    jest.useFakeTimers();
    let enabled = false;
    start({ shouldCheckAutomatically: () => enabled });
    await jest.advanceTimersByTimeAsync(15000);
    expect(mockAutoUpdater.checkForUpdates).not.toHaveBeenCalled();
    enabled = true;
    mockAutoUpdater.checkForUpdates.mockRejectedValueOnce(new Error('offline'));
    await jest.advanceTimersByTimeAsync(60 * 60 * 1000 - 15000);
    expect(updater.state.status).toBe('error');
    mockAutoUpdater.checkForUpdates.mockImplementationOnce(async () => {
      mockAutoUpdater.emit('update-not-available');
    });
    await jest.advanceTimersByTimeAsync(2 * 60 * 1000);
    expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(2);
    expect(updater.state).toMatchObject({
      status: 'up-to-date',
      errorMessage: null
    });
  });

  it('coalesces wake events and cancels pending checks when the app closes', async () => {
    jest.useFakeTimers();
    let enabled = false;
    start({ shouldCheckAutomatically: () => enabled });
    await jest.advanceTimersByTimeAsync(15000);
    enabled = true;
    const resume = (powerMonitor.on as jest.Mock).mock.calls.find(
      ([event]) => event === 'resume'
    )[1];
    resume();
    await jest.advanceTimersByTimeAsync(10000);
    resume();
    await jest.advanceTimersByTimeAsync(5000);
    expect(mockAutoUpdater.checkForUpdates).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(10000);
    expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
    resume();
    updater.dispose();
    await jest.advanceTimersByTimeAsync(60 * 60 * 1000);
    expect(mockAutoUpdater.checkForUpdates).toHaveBeenCalledTimes(1);
    expect(powerMonitor.removeListener).toHaveBeenCalledWith('resume', resume);
  });

  it('holds installer handoff until teardown completes and surfaces asynchronous installer errors', async () => {
    let finish: () => void;
    const onInstallError = jest.fn();
    start(
      {
        beforeInstall: () => new Promise<void>(resolve => (finish = resolve)),
        onInstallError
      },
      'darwin'
    );
    mockAutoUpdater.emit('update-downloaded', { version });
    const installing = updater.installUpdate();
    expect(updater.isTearingDownForInstall).toBe(true);
    expect(mockAutoUpdater.autoInstallOnAppQuit).toBe(false);
    expect(mockAutoUpdater.quitAndInstall).not.toHaveBeenCalled();
    finish!();
    await installing;
    expect(updater.isReadyForInstallerQuit).toBe(true);
    expect(mockAutoUpdater.quitAndInstall).toHaveBeenCalledWith(true, true);
    mockAutoUpdater.emit('error', new Error('installer binary missing'));
    expect(onInstallError).toHaveBeenCalledWith('installer binary missing');
    expect(updater.installStage).toBe('idle');
  });

  it('bounds the wait for a hung container stop without handing off twice', async () => {
    jest.useFakeTimers();
    let finish: () => void;
    const onFailure = jest.fn();
    start({
      onFailure,
      beforeInstall: () => new Promise<void>(resolve => (finish = resolve))
    });
    mockAutoUpdater.emit('update-downloaded', { version });
    const installing = updater.installUpdate();
    await jest.advanceTimersByTimeAsync(14999);
    expect(mockAutoUpdater.quitAndInstall).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    await installing;
    finish!();
    await jest.advanceTimersByTimeAsync(1);
    expect(mockAutoUpdater.quitAndInstall).toHaveBeenCalledTimes(1);
    expect(onFailure.mock.calls).toEqual([
      ['teardown', 'interactive', expect.any(Error)]
    ]);
  });

  it('settles a delayed check before teardown without treating its rejection as an install error', async () => {
    let rejectCheck: (err: Error) => void;
    mockAutoUpdater.checkForUpdates.mockImplementationOnce(
      () => new Promise<void>((_resolve, reject) => (rejectCheck = reject))
    );
    const onInstallError = jest.fn();
    const beforeInstall = jest.fn().mockResolvedValue(undefined);
    start({ onInstallError, beforeInstall }, 'darwin');
    const pending = updater.checkForUpdates('background');
    mockAutoUpdater.emit('update-downloaded', { version });
    const installing = updater.installUpdate();
    expect(beforeInstall).not.toHaveBeenCalled();
    rejectCheck!(new Error('transient feed timeout'));
    await Promise.all([pending, installing]);
    expect(beforeInstall).toHaveBeenCalledTimes(1);
    expect(onInstallError).not.toHaveBeenCalled();
    expect(mockAutoUpdater.quitAndInstall).toHaveBeenCalledTimes(1);
  });

  it('reports each check, download and installation failure once even when the updater also emits an error', async () => {
    const onFailure = jest.fn();
    const onInstallError = jest.fn();
    start({ onFailure, onInstallError }, 'darwin');

    const check = new Error('HTTP 503 checking feed');
    const download = new Error('ECONNRESET during download');
    const install = new Error('Squirrel failed');
    mockAutoUpdater.checkForUpdates.mockImplementationOnce(async () => {
      mockAutoUpdater.emit('error', check);
      throw check;
    });
    await updater.checkForUpdates('interactive');

    mockAutoUpdater.emit('update-available', { version });
    mockAutoUpdater.downloadUpdate.mockImplementationOnce(async () => {
      mockAutoUpdater.emit('error', download);
      throw download;
    });
    await updater.downloadUpdate('interactive');

    mockAutoUpdater.emit('update-downloaded', { version });
    await updater.installUpdate();
    mockAutoUpdater.emit('error', install);
    expect(onFailure.mock.calls).toEqual([
      ['check', 'interactive', check],
      ['download', 'interactive', download],
      ['install', 'interactive', install]
    ]);
    expect(onInstallError).toHaveBeenCalledTimes(1);
  });
});
