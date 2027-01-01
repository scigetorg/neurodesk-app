import * as fs from 'fs';
import * as path from 'path';
import { app, net, powerMonitor } from 'electron';
import log from 'electron-log';
import * as yaml from 'js-yaml';
import * as semver from 'semver';
import { autoUpdater } from 'electron-updater';
import {
  createInitialUpdateState,
  IUpdateState,
  reduceOnCheckStart,
  reduceOnDownloadComplete,
  reduceOnDownloadProgress,
  reduceOnDownloadStart,
  reduceOnError,
  reduceOnNoUpdate,
  reduceOnUpdateAvailable
} from './updateMachine';

const STARTUP_CHECK_DELAY_MS = 15 * 1000;
const POLL_INTERVAL_MS = 60 * 60 * 1000;
const RESUME_CHECK_DELAY_MS = 15 * 1000;
const RETRY_CHECK_DELAY_MS = 2 * 60 * 1000;
const INSTALL_TEARDOWN_TIMEOUT_MS = 15 * 1000;
const LATEST_YML_URL =
  'https://github.com/scigetorg/neurodesk-app/releases/latest/download/latest.yml';

export type InstallStage = 'idle' | 'tearing-down' | 'ready-to-install';

export type UpdateFailureStage = 'check' | 'download' | 'install' | 'teardown';
export type UpdateFailureTrigger = 'background' | 'interactive' | 'automatic';

export interface IAppUpdaterOptions {
  shouldCheckAutomatically: () => boolean;
  shouldAutoDownload: () => boolean;
  beforeInstall: () => Promise<void>;
  onStateChange?: (state: IUpdateState) => void;
  onUpdatePrompt?: (state: IUpdateState) => void;
  onFailure?: (
    stage: UpdateFailureStage,
    trigger: UpdateFailureTrigger,
    error: unknown
  ) => void;
  onInstallError?: (message: string) => void;
}

export function isPlatformAutoUpdateSupported(
  platform: NodeJS.Platform = process.platform
): boolean {
  return platform === 'darwin' || platform === 'win32';
}

export function hasPackagedUpdateFeed(
  platform: NodeJS.Platform = process.platform
): boolean {
  if (!app.isPackaged || !process.resourcesPath) {
    return false;
  }
  const feedPath = path.join(process.resourcesPath, 'app-update.yml');
  if (!fs.existsSync(feedPath)) {
    return false;
  }
  // On Windows, only enable in-app NSIS updates when the packaged feed carries
  // a publisherName (indicating a signed release with signature verification).
  // Unsigned Windows builds stay on manual check-only updates.
  if (platform === 'win32') {
    try {
      const parsed = yaml.load(fs.readFileSync(feedPath, 'utf8')) as {
        publisherName?: string | string[];
      } | null;
      const publisher = parsed?.publisherName;
      if (Array.isArray(publisher)) {
        return publisher.some(
          name => typeof name === 'string' && name.trim().length > 0
        );
      }
      return typeof publisher === 'string' && publisher.trim().length > 0;
    } catch {
      return false;
    }
  }
  return true;
}

export class AppUpdater {
  constructor(options: IAppUpdaterOptions) {
    this._options = options;
    this._canAutoUpdate =
      isPlatformAutoUpdateSupported() && hasPackagedUpdateFeed();
    this._state = createInitialUpdateState(
      app.getVersion(),
      this._canAutoUpdate
    );
  }

  get state(): IUpdateState {
    return this._state;
  }

  get installStage(): InstallStage {
    return this._installStage;
  }

  /** True while containers/telemetry are shutting down prior to quitAndInstall. */
  get isTearingDownForInstall(): boolean {
    return this._installStage === 'tearing-down';
  }

  /** True only after teardown has finished and quitAndInstall is handing off. */
  get isReadyForInstallerQuit(): boolean {
    return this._installStage === 'ready-to-install';
  }

  get isInstallingUpdate(): boolean {
    return this._installStage !== 'idle';
  }

  get canAutoUpdate(): boolean {
    return this._canAutoUpdate;
  }

  start(): void {
    if (this._started) {
      return;
    }
    this._started = true;

    if (this._canAutoUpdate) {
      this._configureElectronUpdater();
    }

    // Always arm schedulers and check the setting when each fires, so turning
    // automatic checks on in Settings works without requiring an extra restart.
    this._startupTimer = setTimeout(() => {
      if (this._options.shouldCheckAutomatically()) {
        void this._runScheduledCheck('startup');
      }
    }, STARTUP_CHECK_DELAY_MS);
    this._startupTimer.unref();

    this._pollTimer = setInterval(() => {
      if (this._options.shouldCheckAutomatically()) {
        void this._runScheduledCheck('poll');
      }
    }, POLL_INTERVAL_MS);
    this._pollTimer.unref();

    this._resumeListener = () => {
      if (!this._options.shouldCheckAutomatically()) {
        return;
      }
      if (this._resumeTimer) {
        clearTimeout(this._resumeTimer);
      }
      this._resumeTimer = setTimeout(() => {
        if (this._options.shouldCheckAutomatically()) {
          void this._runScheduledCheck('resume');
        }
      }, RESUME_CHECK_DELAY_MS);
      this._resumeTimer.unref();
    };
    powerMonitor.on('resume', this._resumeListener);
  }

  dispose(): void {
    this._disposed = true;
    for (const timer of [
      this._startupTimer,
      this._resumeTimer,
      this._retryTimer
    ]) {
      if (timer) {
        clearTimeout(timer);
      }
    }
    if (this._pollTimer) {
      clearInterval(this._pollTimer);
    }
    this._startupTimer = null;
    this._resumeTimer = null;
    this._retryTimer = null;
    this._pollTimer = null;

    if (this._resumeListener) {
      powerMonitor.removeListener('resume', this._resumeListener);
      this._resumeListener = null;
    }
    for (const cleanup of this._updaterCleanups) {
      cleanup();
    }
    this._updaterCleanups = [];
  }

  async checkForUpdates(
    mode: 'background' | 'interactive' = 'interactive'
  ): Promise<IUpdateState> {
    if (this._disposed || this.isInstallingUpdate) {
      return this._state;
    }
    if (
      this._checking ||
      this._downloading ||
      this._state.status === 'downloading' ||
      this._state.status === 'downloaded'
    ) {
      return this._state;
    }

    this._checking = true;
    this._interactiveCheck = mode === 'interactive';
    const now = new Date().toISOString();
    this._setState(reduceOnCheckStart(this._state, now));

    const run = (async () => {
      try {
        if (this._canAutoUpdate) {
          await autoUpdater.checkForUpdates();
        } else {
          await this._checkManuallyViaGitHub(mode);
        }
      } catch (error) {
        if (this.isInstallingUpdate) {
          log.warn('Ignoring update check error during update install:', error);
          return;
        }
        const message =
          error instanceof Error
            ? error.message
            : String(error || 'Unknown error');
        log.error('Failed to check for updates:', error);
        this._options.onFailure?.('check', mode, error);
        this._setState(
          reduceOnError(this._state, message, new Date().toISOString())
        );
      } finally {
        this._checking = false;
        this._activeCheckPromise = null;
      }
    })();
    this._activeCheckPromise = run;
    await run;

    return this._state;
  }

  async downloadUpdate(
    trigger: UpdateFailureTrigger = 'interactive'
  ): Promise<IUpdateState> {
    if (
      this._disposed ||
      this.isInstallingUpdate ||
      !this._canAutoUpdate ||
      this._downloading
    ) {
      return this._state;
    }
    if (
      this._state.status !== 'available' &&
      !(this._state.status === 'error' && this._state.availableVersion)
    ) {
      return this._state;
    }

    this._downloading = true;
    this._lastLoggedMilestone = -1;
    this._setState(reduceOnDownloadStart(this._state));

    try {
      await autoUpdater.downloadUpdate();
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : String(error || 'Unknown error');
      log.error('Failed to download update:', error);
      this._options.onFailure?.('download', trigger, error);
      this._setState(
        reduceOnError(this._state, message, new Date().toISOString())
      );
    } finally {
      this._downloading = false;
    }

    return this._state;
  }

  async installUpdate(): Promise<boolean> {
    if (
      this._disposed ||
      this.isInstallingUpdate ||
      !this._canAutoUpdate ||
      this._state.status !== 'downloaded'
    ) {
      return false;
    }

    this._installStage = 'tearing-down';
    try {
      // Wait for any in-flight check to settle before entering install handoff
      // so a late check failure cannot trigger onInstallError during quitAndInstall.
      if (this._activeCheckPromise) {
        await this._activeCheckPromise;
      }
      // Stop running containers/VMs and flush telemetry BEFORE quitAndInstall
      // because NSIS starts before app.quit(). Enforce a bounded teardown
      // timeout so a wedged container stop cannot hang the update forever.
      await this._runBeforeInstallWithTimeout();

      // Only permit Electron's will-quit to exit once teardown is complete.
      this._installStage = 'ready-to-install';

      // On macOS, Squirrel replaces the .app bundle with the new productName
      // (ScigetApp.app), so a legacy NeurodeskApp.app path would no longer exist.
      if (process.platform === 'darwin') {
        const newExecPath = process.execPath
          .replace(/NeurodeskApp\.app/g, 'ScigetApp.app')
          .replace(/\/MacOS\/NeurodeskApp$/, '/MacOS/ScigetApp');
        if (newExecPath !== process.execPath) {
          app.relaunch({ execPath: newExecPath });
        }
      }

      autoUpdater.quitAndInstall(true, true);
      return true;
    } catch (error) {
      const message =
        error instanceof Error
          ? error.message
          : String(error || 'Unknown error');
      this._handleInstallFailure(message, error);
      return false;
    }
  }

  private async _runBeforeInstallWithTimeout(): Promise<void> {
    let timeoutHandle: NodeJS.Timeout | null = null;
    try {
      await Promise.race([
        this._options.beforeInstall(),
        new Promise<void>(resolve => {
          timeoutHandle = setTimeout(() => {
            log.warn(
              `Update teardown timed out after ${INSTALL_TEARDOWN_TIMEOUT_MS}ms; continuing with install`
            );
            this._options.onFailure?.(
              'teardown',
              'interactive',
              new Error('Update teardown timed out')
            );
            resolve();
          }, INSTALL_TEARDOWN_TIMEOUT_MS);
          timeoutHandle.unref();
        })
      ]);
    } finally {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }
    }
  }

  private _handleInstallFailure(message: string, error?: unknown): void {
    if (this._installFailedHandled) {
      return;
    }
    this._installFailedHandled = true;
    log.error('Failed to install update:', error || message);
    this._options.onFailure?.(
      'install',
      'interactive',
      error || new Error(message)
    );
    this._installStage = 'idle';
    this._setState(
      reduceOnError(this._state, message, new Date().toISOString())
    );
    this._options.onInstallError?.(message);
  }

  private _promptOnce(kind: 'available' | 'downloaded', version: string): void {
    if (kind === 'available') {
      if (this._promptedAvailableVersion === version) {
        return;
      }
      this._promptedAvailableVersion = version;
    } else {
      if (this._promptedDownloadedVersion === version) {
        return;
      }
      this._promptedDownloadedVersion = version;
    }
    this._options.onUpdatePrompt?.(this._state);
  }

  private _configureElectronUpdater(): void {
    autoUpdater.logger = log;
    autoUpdater.autoDownload = false;
    // Never rely on electron-updater's implicit quit hook since app.ts
    // manages async container teardown explicitly.
    autoUpdater.autoInstallOnAppQuit = false;
    autoUpdater.allowPrerelease = false;
    autoUpdater.allowDowngrade = false;

    const onUpdateAvailable = (info: any) => {
      const version = typeof info?.version === 'string' ? info.version : '';
      if (!version) {
        return;
      }
      log.info(`Update available: ${version}`);
      this._setState(
        reduceOnUpdateAvailable(
          this._state,
          version,
          new Date().toISOString(),
          info?.releaseNotes,
          false
        )
      );
      if (this._options.shouldAutoDownload()) {
        void this.downloadUpdate('automatic');
      } else if (!this._interactiveCheck) {
        this._promptOnce('available', version);
      }
    };

    const onUpdateNotAvailable = () => {
      log.info('No updates available');
      this._setState(reduceOnNoUpdate(this._state, new Date().toISOString()));
    };

    const onDownloadProgress = (progress: any) => {
      const percent =
        typeof progress?.percent === 'number' ? progress.percent : 0;
      const milestone = Math.floor(percent / 10) * 10;
      if (milestone > this._lastLoggedMilestone) {
        this._lastLoggedMilestone = milestone;
        log.info(`Update download progress: ${Math.round(percent)}%`);
      }
      this._setState(reduceOnDownloadProgress(this._state, percent));
    };

    const onUpdateDownloaded = (info: any) => {
      const version =
        typeof info?.version === 'string'
          ? info.version
          : this._state.availableVersion || '';
      log.info(`Update downloaded: ${version}`);
      this._setState(reduceOnDownloadComplete(this._state, version));
      this._promptOnce('downloaded', version);
    };

    const onError = (error: Error) => {
      const message = error?.message || String(error || 'Unknown error');
      log.error('electron-updater reported error:', error);
      // quitAndInstall() frequently surfaces failures asynchronously via the
      // error event rather than throwing synchronously.
      if (this._installStage === 'ready-to-install') {
        this._handleInstallFailure(message, error);
        return;
      }
      // Avoid double-handling when checkForUpdates/downloadUpdate catch already runs.
      if (!this._checking && !this._downloading) {
        this._options.onFailure?.(
          'check',
          this._interactiveCheck ? 'interactive' : 'background',
          error
        );
        this._setState(
          reduceOnError(this._state, message, new Date().toISOString())
        );
      }
    };

    autoUpdater.on('update-available', onUpdateAvailable);
    autoUpdater.on('update-not-available', onUpdateNotAvailable);
    autoUpdater.on('download-progress', onDownloadProgress);
    autoUpdater.on('update-downloaded', onUpdateDownloaded);
    autoUpdater.on('error', onError);

    this._updaterCleanups.push(
      () => autoUpdater.removeListener('update-available', onUpdateAvailable),
      () =>
        autoUpdater.removeListener(
          'update-not-available',
          onUpdateNotAvailable
        ),
      () => autoUpdater.removeListener('download-progress', onDownloadProgress),
      () => autoUpdater.removeListener('update-downloaded', onUpdateDownloaded),
      () => autoUpdater.removeListener('error', onError)
    );
  }

  private async _checkManuallyViaGitHub(
    mode: 'background' | 'interactive'
  ): Promise<void> {
    const response = await net.fetch(LATEST_YML_URL, { cache: 'no-store' });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} checking latest release`);
    }
    const data = await response.text();
    const parsed = yaml.load(data) as { version?: string } | null;
    const latestVersion = parsed?.version;
    if (!latestVersion || !semver.valid(latestVersion)) {
      throw new Error('Could not parse latest release version');
    }

    const currentVersion = this._state.currentVersion;
    const isNewer =
      semver.valid(currentVersion) !== null &&
      semver.gt(latestVersion, currentVersion);
    const now = new Date().toISOString();

    if (isNewer) {
      this._setState(
        reduceOnUpdateAvailable(this._state, latestVersion, now, '', true)
      );
      if (mode === 'background') {
        this._promptOnce('available', latestVersion);
      }
    } else {
      this._setState(reduceOnNoUpdate(this._state, now));
    }
  }

  private async _runScheduledCheck(reason: string): Promise<void> {
    if (this._disposed || this.isInstallingUpdate) {
      return;
    }
    log.debug(`Scheduled update check (${reason})`);
    const result = await this.checkForUpdates('background');
    if (result.status === 'error' && !this._disposed) {
      if (this._retryTimer) {
        clearTimeout(this._retryTimer);
      }
      this._retryTimer = setTimeout(() => {
        if (
          !this._disposed &&
          this._state.status === 'error' &&
          this._options.shouldCheckAutomatically()
        ) {
          void this.checkForUpdates('background');
        }
      }, RETRY_CHECK_DELAY_MS);
      this._retryTimer.unref();
    }
  }

  private _setState(next: IUpdateState): void {
    this._state = next;
    this._options.onStateChange?.(next);
  }

  private _options: IAppUpdaterOptions;
  private _canAutoUpdate: boolean;
  private _state: IUpdateState;
  private _started = false;
  private _disposed = false;
  private _checking = false;
  private _activeCheckPromise: Promise<void> | null = null;
  private _downloading = false;
  private _installStage: InstallStage = 'idle';
  private _installFailedHandled = false;
  private _interactiveCheck = false;
  private _promptedAvailableVersion: string | null = null;
  private _promptedDownloadedVersion: string | null = null;
  private _lastLoggedMilestone = -1;
  private _startupTimer: NodeJS.Timeout | null = null;
  private _pollTimer: NodeJS.Timeout | null = null;
  private _resumeTimer: NodeJS.Timeout | null = null;
  private _retryTimer: NodeJS.Timeout | null = null;
  private _resumeListener: (() => void) | null = null;
  private _updaterCleanups: Array<() => void> = [];
}
