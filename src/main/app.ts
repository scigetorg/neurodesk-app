// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { app, BrowserWindow, dialog, session, shell } from 'electron';
import log from 'electron-log';
import * as fs from 'fs';
import {
  clearSession,
  customRelaunch,
  dropParentSteps,
  findDirectory,
  findShellSign,
  hasOtherHome,
  hasUnreadHome,
  isDarkTheme
} from './utils';
import { IServerFactory, JupyterServerFactory } from './server';
import { connectAndGetServerInfo, IJupyterServerInfo } from './connect';
import { UpdateDialog } from './updatedialog/updatedialog';
import { AppUpdater } from './updates/appUpdater';
import { IUpdateState } from './updates/updateMachine';
import {
  CtrlWBehavior,
  DEFAULT_WIN_HEIGHT,
  DEFAULT_WIN_WIDTH,
  EngineType,
  LogLevel,
  SettingType,
  StartupMode,
  TelemetryConsent,
  userSettings
} from './config/settings';
import {
  ContentViewType,
  IServerInfo,
  SessionWindow
} from './sessionwindow/sessionwindow';
import { appData } from './config/appdata';
import { ICLIArguments, IDisposable, IRect } from './tokens';
import { SessionConfig } from './config/sessionconfig';
import { AsyncEventHandlerMain, EventManager } from './eventmanager';
import { EventTypeMain, EventTypeRenderer } from './eventtypes';
import { SettingsDialog } from './settingsdialog/settingsdialog';
import { closeNotices } from './noticedialog/noticedialog';
import { AboutDialog } from './aboutdialog/aboutdialog';
import { AuthDialog } from './authdialog/authdialog';
import { ConsentDialog } from './consentdialog/consentdialog';
import {
  applyTelemetryConsent,
  captureShutdownTimeout,
  captureTeardownFailed,
  captureUpdateFailed,
  closeTelemetry,
  flushTelemetry
} from './telemetry';
import { getNeurodesktopStoragePath } from './config/storagePath';
import { getContainerCatalog } from './config/catalogInstance';

export { getNeurodesktopStoragePath };

export interface IApplication {
  createNewEmptySession(): void;
  createFreeServersIfNeeded(): void;
  checkForUpdates(showDialog: 'on-new-version' | 'always'): void;
  showSettingsDialog(activateTab?: SettingsDialog.Tab): void;
  showAboutDialog(): void;
  cliArgs: ICLIArguments;
}

interface IClearHistoryOptions {
  sessionData: boolean;
  recentRemoteURLs: boolean;
}

const minimumWindowSpacing = 15;
const windowSpacing = 30;

export class SessionWindowManager implements IDisposable {
  constructor(options: SessionWindowManager.IOptions) {
    this._options = options;
  }

  createNewEmptyWindow(): SessionWindow {
    return this.createNew(ContentViewType.Welcome);
  }

  restoreLabWindow(sessionConfig?: SessionConfig): SessionWindow {
    return this.createNew(ContentViewType.Lab, sessionConfig, true);
  }

  createNewLabWindow(sessionConfig?: SessionConfig): SessionWindow {
    return this.createNew(ContentViewType.Lab, sessionConfig);
  }

  getOrCreateEmptyWindow(): SessionWindow {
    const emptySessionWindow = this._windows.find(sessionWindow => {
      return (
        sessionWindow.contentViewType === ContentViewType.Welcome &&
        !sessionWindow.isLaunching &&
        !sessionWindow.window.isDestroyed()
      );
    });

    if (emptySessionWindow) {
      return emptySessionWindow;
    }

    return this.createNewEmptyWindow();
  }

  getEmptyWindowCount(): number {
    let count = 0;

    this._windows.forEach(sessionWindow => {
      if (sessionWindow.contentViewType === ContentViewType.Welcome) {
        count++;
      }
    });

    return count;
  }

  private _getNewWindowRect(): IRect {
    // cannot require the screen module until the app is ready, so require here
    const { screen } = require('electron');
    const cursorPt = screen.getCursorScreenPoint();
    const display = screen.getDisplayNearestPoint(cursorPt);
    const {
      x: screenX,
      y: screenY,
      width: screenWidth,
      height: screenHeight
    } = display.bounds;
    const width = DEFAULT_WIN_WIDTH;
    const height = DEFAULT_WIN_HEIGHT;
    const x = screenX + Math.round((screenWidth - width) / 2);
    const y = screenY + Math.round((screenHeight - height) / 2);

    return { x, y, width, height };
  }

  private _isRectTooCloseToExistingWindows(rect: IRect): boolean {
    for (const sessionWindow of this._windows) {
      // A closed window stays in the list until its container is removed.
      if (sessionWindow.window.isDestroyed()) {
        continue;
      }
      const winBounds = sessionWindow.window.getBounds();
      if (
        Math.abs(winBounds.x - rect.x) < minimumWindowSpacing ||
        Math.abs(winBounds.y - rect.y) < minimumWindowSpacing
      ) {
        return true;
      }
    }

    return false;
  }

  createNew(
    contentView?: ContentViewType,
    sessionConfig?: SessionConfig,
    restorePosition?: boolean
  ): SessionWindow {
    let rect: IRect;

    if (!restorePosition) {
      rect = this._getNewWindowRect();

      // if any other window has top left too close to the new,
      // move the new window rect
      while (this._isRectTooCloseToExistingWindows(rect)) {
        rect.x += windowSpacing;
        rect.y += windowSpacing;
      }
    }

    const window = new SessionWindow({
      app: this._options.app,
      serverFactory: this._options.serverFactory,
      contentView: contentView,
      sessionConfig,
      rect
    });
    window.load();

    this._windows.push(window);

    window.sessionConfigChanged.connect(this.syncSessionData, this);

    window.window.on('close', async () => {
      if (this._windows.includes(window)) {
        window.sessionConfigChanged.disconnect(this.syncSessionData, this);
        try {
          await window.dispose();
        } catch (error) {
          log.error('Failed to dispose session window:', error);
          captureTeardownFailed('window', error);
        } finally {
          // Another window may have left the list in the meantime.
          this._windows = this._windows.filter(other => other !== window);
          this.syncSessionData();

          if (this._windows.length === 0) {
            this._options.app.closeSettingsDialog();
            this._options.app.closeAboutDialog();
            closeNotices();
          }
        }
      }
    });

    return window;
  }

  get windows(): SessionWindow[] {
    return this._windows;
  }

  syncSessionData() {
    const sessionConfigs: SessionConfig[] = [];
    this._windows.forEach(sessionWindow => {
      if (sessionWindow.contentViewType === ContentViewType.Lab) {
        sessionConfigs.push(sessionWindow.sessionConfig);
      }
    });

    appData.setActiveSessions(sessionConfigs);
  }

  dispose(): Promise<void> {
    return Promise.all(
      this._windows.map(sessionWindow => sessionWindow.dispose())
    )
      .then(() => {
        // dispose complete
      })
      .catch(error => {
        console.error(
          'There was a problem shutting down the application',
          error
        );
        captureTeardownFailed('application', error);
      });
  }

  private _options: SessionWindowManager.IOptions;
  private _windows: SessionWindow[] = [];
}

namespace SessionWindowManager {
  export interface IOptions {
    app: JupyterApplication;
    serverFactory: IServerFactory;
  }
}

function createNeurodesktopStorage() {
  // The launch creates the default folder, because its mode depends on the
  // engine.
  const setting = userSettings.getValue(
    SettingType.neurodesktopStorageDirectory
  );
  if (!setting) {
    return;
  }
  const storagePath = dropParentSteps(getNeurodesktopStoragePath());
  // The launch refuses settings that can mean two folders.
  const engine = userSettings.getValue(SettingType.engineType);
  const isClear =
    storagePath.trim() &&
    !findShellSign(setting, engine) &&
    !hasUnreadHome(setting, engine) &&
    !hasOtherHome(setting, userSettings.getValue(SettingType.serverEnvVars));
  if (isClear && !fs.existsSync(storagePath)) {
    try {
      fs.mkdirSync(storagePath, { recursive: true });
    } catch (error) {
      // The user must still be able to open the settings.
      log.error(`Failed to create the storage directory: ${error}`);
    }
  }
}

export class JupyterApplication implements IApplication, IDisposable {
  /**
   * Construct the Jupyter application
   */
  constructor(cliArgs: ICLIArguments) {
    this._cliArgs = cliArgs;
    this._serverFactory = new JupyterServerFactory();

    this._sessionWindowManager = new SessionWindowManager({
      app: this,
      serverFactory: this._serverFactory
    });

    createNeurodesktopStorage();
    // Fetch the hosted container catalog in the background; until it
    // arrives, sessions use the cached or bundled one. Never rejects.
    void getContainerCatalog().refresh({ force: true });

    // create a server in advance
    // this._serverFactory.createFreeServer().catch(error => {
    //   console.error('Failed to create free server', error);
    // });
    this._registerListeners();

    this._updater = new AppUpdater({
      shouldCheckAutomatically: () =>
        userSettings.getValue(SettingType.checkForUpdatesAutomatically) !==
        false,
      shouldAutoDownload: () => {
        if (process.platform === 'darwin') {
          return (
            userSettings.getValue(SettingType.installUpdatesAutomatically) !==
            false
          );
        }
        if (process.platform === 'win32') {
          return (
            userSettings.getValue(
              SettingType.installUpdatesAutomaticallyOnWindows
            ) === true
          );
        }
        return false;
      },
      beforeInstall: async () => {
        appData.save();
        userSettings.save();
        await this.dispose();
        await flushTelemetry();
      },
      onStateChange: state => {
        this._updateDialog?.updateState(state);
      },
      onUpdatePrompt: state => {
        this._showUpdateDialog(state);
      },
      onFailure: (stage, trigger, error) => {
        captureUpdateFailed({
          stage,
          trigger,
          canAutoUpdate: this._updater.canAutoUpdate,
          error,
          failureReason: stage === 'teardown' ? 'teardown_timeout' : undefined
        });
      },
      onInstallError: message => {
        // Sessions and windows were already disposed prior to quitAndInstall;
        // surface the error clearly and relaunch into a clean app instance.
        dialog.showErrorBox(
          'Update Failed',
          `Sciget App could not install the update (${message}). The app will restart.`
        );
        void closeTelemetry(1500).finally(() => {
          app.relaunch();
          app.exit(1);
        });
      }
    });
    this._updater.start();

    this._isDarkTheme = isDarkTheme(userSettings.getValue(SettingType.theme));

    this._showConsentDialogIfNeeded();

    this.startup();
  }

  createNewEmptySession() {
    this._sessionWindowManager.createNewEmptyWindow();
  }

  createFreeServersIfNeeded() {
    const emptyWindowCount = this._sessionWindowManager.getEmptyWindowCount();
    if (emptyWindowCount > 0) {
      this._serverFactory.createFreeServersIfNeeded(
        undefined,
        emptyWindowCount
      );
    }
  }

  get cliArgs(): ICLIArguments {
    return this._cliArgs;
  }

  startup() {
    const startupMode = userSettings.getValue(
      SettingType.startupMode
    ) as StartupMode;
    console.log('startupMode', startupMode);
    // if launching from CLI, parse settings
    const sessionConfig = SessionConfig.createFromArgs(this._cliArgs);
    console.log(
      'sessionConfig',
      sessionConfig
        ? {
            isRemote: sessionConfig.isRemote,
            hasFilesToOpen: sessionConfig.filesToOpen.length > 0
          }
        : null
    );
    if (sessionConfig) {
      this._sessionWindowManager.createNewLabWindow(sessionConfig);
      return;
    }

    if (
      startupMode === StartupMode.LastSessions &&
      appData.sessions.length > 0
    ) {
      appData.sessions.forEach(sessionConfig => {
        this._sessionWindowManager.restoreLabWindow(sessionConfig);
      });
      return;
    }

    if (startupMode === StartupMode.NewLocalSession) {
      const sessionConfig = SessionConfig.createLocal();
      this._sessionWindowManager.createNewLabWindow(sessionConfig);
    } else {
      this._sessionWindowManager.createNewEmptyWindow();
    }
  }

  handleOpenFilesOrFolders(fileOrFolders?: string[]) {
    const sessionWindow = this._sessionWindowManager.getOrCreateEmptyWindow();
    sessionWindow.handleOpenFilesOrFolders(fileOrFolders);

    this.focusSession(sessionWindow);
  }

  openSession(sessionConfig: SessionConfig) {
    const sessionWindow = this._sessionWindowManager.getOrCreateEmptyWindow();
    sessionWindow.openSession(sessionConfig);

    this.focusSession(sessionWindow);
  }

  focusSession(sessionWindow: SessionWindow) {
    if (sessionWindow.window.isMinimized()) {
      sessionWindow.window.restore();
    }
    sessionWindow.window.focus();
  }

  showSettingsDialog(activateTab?: SettingsDialog.Tab) {
    if (this._settingsDialog) {
      this._settingsDialog.window.focus();
      return;
    }

    const settings = userSettings;

    const dialog = new SettingsDialog({
      isDarkTheme: this._isDarkTheme,
      engineType: settings.getValue(SettingType.engineType),
      startupMode: settings.getValue(SettingType.startupMode),
      cvmfsMode: settings.getValue(SettingType.cvmfsMode),
      theme: settings.getValue(SettingType.theme),
      // syncJupyterLabTheme: settings.getValue(SettingType.syncJupyterLabTheme),
      // showNewsFeed: settings.getValue(SettingType.showNewsFeed),
      // frontEndMode: settings.getValue(SettingType.frontEndMode),
      checkForUpdatesAutomatically: settings.getValue(
        SettingType.checkForUpdatesAutomatically
      ),
      installUpdatesAutomaticallyEnabled:
        process.platform === 'darwin' || this._updater.canAutoUpdate,
      installUpdatesAutomatically:
        process.platform === 'win32'
          ? settings.getValue(
              SettingType.installUpdatesAutomaticallyOnWindows
            ) === true
          : settings.getValue(SettingType.installUpdatesAutomatically),
      // Show the folder that a desktop gets, or the user could not remove it.
      defaultWorkingDirectory:
        userSettings.getValue(SettingType.serverArgs) ||
        userSettings.getValue(SettingType.defaultWorkingDirectory),
      neurodesktopStorageDirectory: userSettings.getValue(
        SettingType.neurodesktopStorageDirectory
      ),
      // defaultPythonPath: userSettings.getValue(SettingType.pythonPath),
      logLevel: userSettings.getValue(SettingType.logLevel),
      activateTab: activateTab,
      serverArgs: userSettings.getValue(SettingType.serverArgs),
      // overrideDefaultServerArgs: userSettings.getValue(
      //   SettingType.overrideDefaultServerArgs
      // ),
      serverEnvVars: userSettings.getValue(SettingType.serverEnvVars),
      ctrlWBehavior: userSettings.getValue(SettingType.ctrlWBehavior),
      telemetryConsent: userSettings.getValue(SettingType.telemetryConsent)
    });

    this._settingsDialog = dialog;

    dialog.window.on('closed', () => {
      this._settingsDialog = null;
    });

    dialog.load();
  }

  closeSettingsDialog() {
    if (this._settingsDialog) {
      this._settingsDialog.window.close();
      this._settingsDialog = null;
    }
  }

  showAboutDialog() {
    if (this._aboutDialog) {
      this._aboutDialog.window.window.focus();
      return;
    }

    const dialog = new AboutDialog({ isDarkTheme: this._isDarkTheme });

    this._aboutDialog = dialog;

    dialog.window.window.on('closed', () => {
      this._aboutDialog = null;
    });

    this._aboutDialog.load();
  }

  closeAboutDialog() {
    if (this._aboutDialog) {
      this._aboutDialog.window.window.close();
      this._aboutDialog = null;
    }
  }

  closeUpdateDialog() {
    if (this._updateDialog) {
      this._updateDialog.window.window.close();
      this._updateDialog = null;
    }
  }

  dispose(): Promise<void> {
    if (this._disposePromise) {
      return this._disposePromise;
    }

    this.closeSettingsDialog();
    this.closeAboutDialog();
    this.closeUpdateDialog();
    closeNotices();
    if (!this._updater.isInstallingUpdate) {
      this._updater.dispose();
    }

    this._disposePromise = new Promise<void>((resolve, reject) => {
      Promise.all([
        this._sessionWindowManager.dispose(),
        this._serverFactory.dispose()
      ])
        .then(() => {
          console.log('Application disposed successfully');
          resolve();
        })
        .catch(error => {
          console.error(
            'There was a problem shutting down the application',
            error
          );
          resolve();
        });
    });

    return this._disposePromise;
  }

  private _validateRemoteServerUrl(url: string): Promise<IJupyterServerInfo> {
    return connectAndGetServerInfo(url, { showDialog: true, incognito: true });
  }

  private async _showAuthDialog(
    host: string,
    parent?: BrowserWindow
  ): Promise<any> {
    return new Promise((resolve, reject) => {
      const dialog = new AuthDialog({
        isDarkTheme: isDarkTheme(userSettings.getValue(SettingType.theme)),
        host,
        parent
      });

      const handler: AsyncEventHandlerMain = (_event, username, password) => {
        dialog.window.window.close();

        this._evm.unregisterEventHandler(
          EventTypeMain.SetAuthDialogResponse,
          handler
        );

        resolve({ username, password });
      };

      dialog.window.window.on('closed', () => {
        this._evm.unregisterEventHandler(
          EventTypeMain.SetAuthDialogResponse,
          handler
        );
        reject();
      });

      this._evm.registerEventHandler(
        EventTypeMain.SetAuthDialogResponse,
        handler
      );

      dialog.load();
    });
  }

  /**
   * Register all application event listeners
   */
  private _registerListeners(): void {
    app.on('login', async (event, webContents, request, authInfo, callback) => {
      if (authInfo.scheme === 'basic') {
        event.preventDefault();
        try {
          const parent = BrowserWindow.fromWebContents(webContents);
          const userInfo = await this._showAuthDialog(authInfo.host, parent);
          callback(userInfo.username, userInfo.password);
        } catch (error) {
          console.warn('Failed to login using HTTP Basic Authentication');
        }
      }
    });

    app.on('will-quit', event => {
      if (this._updater?.isTearingDownForInstall) {
        // Container teardown is still running for an update install; prevent
        // premature exit (e.g. from closing the last window or Cmd+Q) until
        // installUpdate() hands off to quitAndInstall().
        event.preventDefault();
        return;
      }
      if (this._updater?.isReadyForInstallerQuit) {
        // Teardown already completed in beforeInstall(); let Electron exit
        // normally so Squirrel/NSIS can complete the update installation.
        return;
      }
      event.preventDefault();
      appData.save();
      userSettings.save();

      this._quit();
    });

    this._evm.registerEventHandler(
      EventTypeMain.SetCheckForUpdatesAutomatically,
      (_event, autoUpdate) => {
        userSettings.setValue(
          SettingType.checkForUpdatesAutomatically,
          autoUpdate
        );
      }
    );

    this._evm.registerEventHandler(
      EventTypeMain.SetInstallUpdatesAutomatically,
      (_event, install) => {
        userSettings.setValue(SettingType.installUpdatesAutomatically, install);
        if (process.platform === 'win32') {
          userSettings.setValue(
            SettingType.installUpdatesAutomaticallyOnWindows,
            install
          );
        }
      }
    );

    this._evm.registerEventHandler(
      EventTypeMain.LaunchInstallerDownloadPage,
      () => {
        shell.openExternal(
          'https://github.com/scigetorg/neurodesk-app/releases'
        );
      }
    );

    this._evm.registerEventHandler(EventTypeMain.LaunchAboutJupyterPage, () => {
      shell.openExternal('https://neurodesk.org/');
    });

    this._evm.registerEventHandler(
      EventTypeMain.SelectWorkingDirectory,
      event => {
        const currentPath = userSettings.resolvedWorkingDirectory;

        dialog
          .showOpenDialog({
            properties: [
              'openDirectory',
              'showHiddenFiles',
              'noResolveAliases'
            ],
            buttonLabel: 'Choose',
            defaultPath: currentPath
          })
          .then(({ filePaths }) => {
            if (filePaths.length > 0) {
              event.sender.send(
                EventTypeRenderer.WorkingDirectorySelected,
                filePaths[0]
              );
            }
          });
      }
    );

    this._evm.registerEventHandler(
      EventTypeMain.SetDefaultWorkingDirectory,
      (event, path: string) => {
        try {
          const found = findDirectory(path);
          // The dialog sends its text also if the user changed something else.
          const isUnchanged =
            path === userSettings.getValue(SettingType.serverArgs);
          if (isUnchanged) {
            event.sender.send(
              EventTypeRenderer.SetDefaultWorkingDirectoryResult,
              'SUCCESS'
            );
          } else if (found || !path) {
            userSettings.setValue(SettingType.defaultWorkingDirectory, found);
            event.sender.send(
              EventTypeRenderer.SetDefaultWorkingDirectoryResult,
              'SUCCESS'
            );
          } else {
            event.sender.send(
              EventTypeRenderer.SetDefaultWorkingDirectoryResult,
              'INVALID-PATH'
            );
            console.error('Failed to set working directory');
          }
        } catch (error) {
          event.sender.send(
            EventTypeRenderer.SetDefaultWorkingDirectoryResult,
            'FAILURE'
          );
          console.error('Failed to set working directory');
        }
      }
    );

    this._evm.registerEventHandler(
      EventTypeMain.SelectStorageDirectory,
      event => {
        const currentPath = getNeurodesktopStoragePath();

        dialog
          .showOpenDialog({
            properties: [
              'openDirectory',
              'showHiddenFiles',
              'noResolveAliases'
            ],
            buttonLabel: 'Choose',
            defaultPath: currentPath
          })
          .then(({ filePaths }) => {
            if (filePaths.length > 0) {
              event.sender.send(
                EventTypeRenderer.StorageDirectorySelected,
                filePaths[0]
              );
            }
          });
      }
    );

    this._evm.registerEventHandler(
      EventTypeMain.SetStorageDirectory,
      (event, dirPath: string) => {
        userSettings.setValue(
          SettingType.neurodesktopStorageDirectory,
          dirPath
        );
      }
    );

    this._evm.registerSyncEventHandler(
      EventTypeMain.ValidateRemoteServerUrl,
      (event, url) => {
        return new Promise<any>((resolve, reject) => {
          this._validateRemoteServerUrl(url)
            .then(value => {
              resolve({ result: 'valid' });
            })
            .catch(error => {
              resolve({ result: 'invalid', error: error.message });
            });
        });
      }
    );

    this._evm.registerEventHandler(
      EventTypeMain.SetEngineType,
      (_event, mode) => {
        userSettings.setValue(SettingType.engineType, mode);
      }
    );

    this._evm.registerEventHandler(
      EventTypeMain.SetStartupMode,
      (_event, mode) => {
        userSettings.setValue(SettingType.startupMode, mode);
      }
    );

    this._evm.registerEventHandler(
      EventTypeMain.SetCvmfsMode,
      (_event, mode) => {
        userSettings.setValue(SettingType.cvmfsMode, mode);
      }
    );

    this._evm.registerEventHandler(EventTypeMain.SetTheme, (_event, theme) => {
      userSettings.setValue(SettingType.theme, theme);
    });

    this._evm.registerEventHandler(
      EventTypeMain.SetSyncJupyterLabTheme,
      (_event, sync) => {
        userSettings.setValue(SettingType.syncJupyterLabTheme, sync);
      }
    );

    this._evm.registerEventHandler(
      EventTypeMain.SetShowNewsFeed,
      (_event, show) => {
        userSettings.setValue(SettingType.showNewsFeed, show);
      }
    );

    this._evm.registerEventHandler(EventTypeMain.RestartApp, _event => {
      if (process.platform === 'linux') {
        app.relaunch = customRelaunch;
      }
      app.relaunch();
      app.quit();
    });

    this._evm.registerEventHandler(EventTypeMain.CheckForUpdates, _event => {
      this.checkForUpdates('always');
    });

    this._evm.registerSyncEventHandler(EventTypeMain.GetUpdateState, () => {
      return this._updater.state;
    });

    this._evm.registerEventHandler(EventTypeMain.DownloadUpdate, _event => {
      void this._updater.downloadUpdate();
    });

    this._evm.registerEventHandler(EventTypeMain.InstallUpdate, _event => {
      void this._updater.installUpdate();
    });

    this._evm.registerEventHandler(
      EventTypeMain.SetLogLevel,
      (_event, logLevel: LogLevel) => {
        userSettings.setValue(SettingType.logLevel, logLevel);
        userSettings.save();
        log.transports.file.level = logLevel;
        if (log.transports.console.level !== false) {
          log.transports.console.level = logLevel;
        }
        log.info(`Log level changed to: ${logLevel}`);
      }
    );

    this._evm.registerEventHandler(
      EventTypeMain.SetServerLaunchArgs,
      (_event, serverArgs: string, overrideDefaultServerArgs?: boolean) => {
        userSettings.setValue(SettingType.serverArgs, serverArgs || '');
        if (overrideDefaultServerArgs !== undefined) {
          userSettings.setValue(
            SettingType.overrideDefaultServerArgs,
            overrideDefaultServerArgs
          );
        }
      }
    );

    this._evm.registerEventHandler(
      EventTypeMain.SetServerEnvVars,
      (_event, serverEnvVars: any) => {
        userSettings.setValue(SettingType.serverEnvVars, serverEnvVars || {});
      }
    );

    this._evm.registerEventHandler(
      EventTypeMain.SetCtrlWBehavior,
      (_event, behavior: CtrlWBehavior) => {
        userSettings.setValue(SettingType.ctrlWBehavior, behavior);
      }
    );

    this._evm.registerEventHandler(
      EventTypeMain.SetTelemetryConsent,
      (_event, consent: TelemetryConsent) => {
        if (
          consent !== TelemetryConsent.On &&
          consent !== TelemetryConsent.Off
        ) {
          return;
        }
        userSettings.setValue(SettingType.telemetryConsent, consent);
        userSettings.save();
        applyTelemetryConsent();
      }
    );

    this._evm.registerSyncEventHandler(
      EventTypeMain.GetServerInfo,
      (event): Promise<IServerInfo> => {
        for (const sessionWindow of this._sessionWindowManager.windows) {
          if (
            event.sender === sessionWindow.titleBarView?.view?.webContents ||
            event.sender === sessionWindow.labView?.view?.webContents
          ) {
            return sessionWindow.getServerInfo();
          }
        }
      }
    );

    this._evm.registerSyncEventHandler(EventTypeMain.IsDarkTheme, event => {
      return isDarkTheme(userSettings.getValue(SettingType.theme));
    });

    this._evm.registerSyncEventHandler(
      EventTypeMain.FetchReleases,
      async (event, releaseHistoryUrl: string, defaultVersion: string) => {
        const { fetchReleases } = await import('./releases/releaseFetcher');
        return fetchReleases(releaseHistoryUrl, defaultVersion);
      }
    );

    this._evm.registerSyncEventHandler(EventTypeMain.GetFavorites, () => {
      const { getFavorites } = require('./config/favorites');
      return getFavorites();
    });

    this._evm.registerSyncEventHandler(
      EventTypeMain.ToggleFavorite,
      (event, id: string) => {
        const { toggleFavorite } = require('./config/favorites');
        return toggleFavorite(id);
      }
    );

    this._evm.registerSyncEventHandler(
      EventTypeMain.ClearHistory,
      async (event, options: IClearHistoryOptions) => {
        if (options.recentRemoteURLs) {
          appData.recentRemoteURLs = [];
        }
        if (options.sessionData) {
          for (const partition of appData.persistentRemotePartitions) {
            try {
              await clearSession(session.fromPartition(partition));
            } catch (error) {
              //
            }
          }
          appData.persistentRemotePartitions = [];
          try {
            await clearSession(session.defaultSession);
          } catch (error) {
            //
          }
        }

        appData.save();
        return true;
      }
    );
  }

  private _showUpdateDialog(state: IUpdateState) {
    if (this._updateDialog && !this._updateDialog.window.window.isDestroyed()) {
      this._updateDialog.updateState(state);
      this._updateDialog.window.window.focus();
      return;
    }

    const dialog = new UpdateDialog({
      isDarkTheme: isDarkTheme(userSettings.getValue(SettingType.theme)),
      initialState: state
    });

    this._updateDialog = dialog;
    dialog.window.window.on('closed', () => {
      this._updateDialog = null;
    });
    dialog.load();
  }

  checkForUpdates(showDialog: 'on-new-version' | 'always') {
    if (showDialog === 'always') {
      this._showUpdateDialog(this._updater.state);
      void this._updater.checkForUpdates('interactive');
    } else {
      void this._updater.checkForUpdates('background');
    }
  }

  private _showConsentDialogIfNeeded(): void {
    const consent = userSettings.getValue(
      SettingType.telemetryConsent
    ) as TelemetryConsent;

    if (consent !== TelemetryConsent.Unset) {
      return;
    }

    // Show consent dialog after a short delay to let the main window load
    setTimeout(() => {
      const latestConsent = userSettings.getValue(
        SettingType.telemetryConsent
      ) as TelemetryConsent;
      if (latestConsent !== TelemetryConsent.Unset) {
        return;
      }

      const dialog = new ConsentDialog({
        isDarkTheme: this._isDarkTheme,
        onResult: () => {
          applyTelemetryConsent();
        }
      });

      dialog.window.on('closed', () => {
        // If user closed without choosing, treat as declined
        const currentConsent = userSettings.getValue(
          SettingType.telemetryConsent
        ) as TelemetryConsent;
        if (currentConsent === TelemetryConsent.Unset) {
          userSettings.setValue(
            SettingType.telemetryConsent,
            TelemetryConsent.Off
          );
          userSettings.save();
        }
      });

      dialog.load();
    }, 3000);
  }

  private _quit(): void {
    // NeurodeskAppX shuts its VM down gracefully (up to two 30s shutdown
    // attempts plus process exit); check active servers as well as the current
    // setting so switching engines mid-session doesn't cut shutdown short.
    const hasNdappx =
      this._serverFactory?.hasRunningEngine(EngineType.NeurodeskAppX) ||
      userSettings.getValue(SettingType.engineType) ===
        EngineType.NeurodeskAppX;
    const timeoutMs = hasNdappx ? 90000 : 15000;
    const forceExit = setTimeout(() => {
      log.warn(`Shutdown timed out after ${timeoutMs / 1000}s, forcing exit`);
      captureShutdownTimeout();
      void closeTelemetry(1500).finally(() => {
        process.exit(1);
      });
    }, timeoutMs);
    forceExit.unref();

    this.dispose()
      .then(() => closeTelemetry())
      .then(() => {
        clearTimeout(forceExit);
        process.exit();
      })
      .catch(err => {
        clearTimeout(forceExit);
        log.error(new Error('JupyterLab could not close successfully'));
        closeTelemetry().finally(() => process.exit());
      });
  }

  private _cliArgs: ICLIArguments;
  private _serverFactory: JupyterServerFactory;
  private _disposePromise: Promise<void>;
  private _sessionWindowManager: SessionWindowManager;
  private _evm = new EventManager();
  private _settingsDialog: SettingsDialog;
  private _aboutDialog: AboutDialog;
  private _updateDialog: UpdateDialog | null = null;
  private _updater: AppUpdater;
  private _isDarkTheme: boolean;
}
