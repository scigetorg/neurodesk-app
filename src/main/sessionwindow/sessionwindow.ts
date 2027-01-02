// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import {
  BrowserWindow,
  dialog,
  Menu,
  MenuItemConstructorOptions,
  shell,
  WebContentsView
} from 'electron';
import { escapeXML } from 'ejs';
import log from 'electron-log';
import * as fs from 'fs';
import { WelcomeView } from '../welcomeview/welcomeview';
import { LabView } from '../labview/labview';
import {
  DEFAULT_WIN_HEIGHT,
  DEFAULT_WIN_WIDTH,
  EngineType,
  resolveWorkingDirectory,
  SettingType,
  userSettings,
  WorkspaceSettings
} from '../config/settings';
import { TitleBarView } from '../titlebarview/titlebarview';
import {
  clearSession,
  DarkThemeBGColor,
  getLogFilePath,
  isDarkTheme,
  LightThemeBGColor
} from '../utils';
import {
  defaultContainerId,
  getContainerCatalog
} from '../config/catalogInstance';
import { toJupyterPath } from '../config/containerMounts';
import {
  DesktopRunningError,
  getContainerMounts,
  ImageDownloadError,
  IServerFactory,
  JupyterServer,
  JupyterServerFactory,
  LaunchCancelledError,
  ServerAuthError,
  TINYRANGE_NEEDS_CARD
} from '../server';
import { IDisposable, IRect, IVersionContainer } from '../tokens';
import { IApplication } from '../app';
import { RemoteServerSelectDialog } from '../remoteserverselectdialog/remoteserverselectdialog';
import { ProgressView } from '../progressview/progressview';
import { appData } from '../config/appdata';
import { isFile, isFolder, SessionConfig } from '../config/sessionconfig';
import { ISignal, Signal } from '@lumino/signaling';
import { EventTypeMain } from '../eventtypes';
import { EventManager } from '../eventmanager';
import { INativeSessionStatus, NdappxServer } from '../ndappx/server';
import {
  captureLocalSessionBlocked,
  captureLocalSessionCancelled,
  captureLocalSessionStartup,
  captureMiniAppSelection,
  captureRemoteSessionStarted,
  captureSessionViewFailed,
  captureTeardownFailed,
  registerWebContentsViewType
} from '../telemetry';

export enum ContentViewType {
  Welcome = 'welcome',
  Lab = 'lab'
}

/** Failure hint and install link shown when a session cannot start. */
const ENGINE_HELP: {
  [engine: string]: { check: string; url: string; linkText: string };
} = {
  docker: {
    check: 'Check if Docker is running and try again.',
    url: 'https://docs.docker.com/engine/install/',
    linkText: 'Install Docker'
  },
  podman: {
    check: 'Check if Podman is running and try again.',
    url: 'https://podman.io/docs/installation',
    linkText: 'Install Podman'
  },
  tinyrange: {
    check: 'Check if QEMU is running and try again.',
    url:
      'https://www.neurodesk.org/docs/getting-started/local/neurodeskapp/#install-qemu',
    linkText: 'Install QEMU'
  },
  ndappx: {
    check:
      'Check that hardware virtualization is available (KVM on Linux, Windows Hypervisor Platform on Windows) and try again.',
    url:
      'https://github.com/neurodesk/crumblecracker/blob/main/docs/headless.md',
    linkText: 'NeurodeskAppX requirements'
  }
};

export interface IServerInfo {
  type: 'local' | 'remote';
  url?: string;
  persistSessionData?: boolean;
  environment?: {
    name?: string;
    path?: string;
    versions?: IVersionContainer;
  };
  workingDirectory?: string;
  pageConfig?: any;
  error?: string;
}

const titleBarHeight = 29;

export class SessionWindow implements IDisposable {
  constructor(options: SessionWindow.IOptions) {
    this._app = options.app;
    this._serverFactory = options.serverFactory;
    this._contentViewType = options.contentView;
    this._sessionConfig = options.sessionConfig;
    this._wsSettings = new WorkspaceSettings(
      this._sessionConfig?.workingDirectory
    );
    this._engineType = this._wsSettings
      .getValue(SettingType.engineType)
      .toString();

    this._isDarkTheme = isDarkTheme(
      this._wsSettings.getValue(SettingType.theme)
    );

    let rect: IRect;

    if (options.rect) {
      rect = options.rect;
    } else {
      rect = {
        x: this._sessionConfig?.x !== undefined ? this._sessionConfig.x : 100,
        y: this._sessionConfig?.y !== undefined ? this._sessionConfig.y : 100,
        width: this._sessionConfig?.width || DEFAULT_WIN_WIDTH,
        height: this._sessionConfig?.height || DEFAULT_WIN_HEIGHT
      };
    }

    this._window = new BrowserWindow({
      x: rect.x,
      y: rect.y,
      width: rect.width,
      height: rect.height,
      minWidth: 400,
      minHeight: 300,
      show: false,
      title: 'Sciget',
      titleBarStyle: 'hidden',
      frame: process.platform === 'darwin',
      backgroundColor: this._isDarkTheme ? DarkThemeBGColor : LightThemeBGColor,
      webPreferences: {}
    });

    this._window.setMenuBarVisibility(false);
    this._window.show();

    this._registerListeners();
    this._createProgressView();
  }

  get window(): BrowserWindow {
    return this._window;
  }

  private _beginLaunch() {
    this._isLaunching = true;
    this._closeRequested = false;
  }

  private get _launchUnwanted(): boolean {
    return this._disposed || this._closeRequested;
  }

  /** Ends a launch that is not wanted any more, or whose choice is gone. */
  private _checkLaunch(choice?: SessionConfig) {
    if (this._launchUnwanted) {
      throw new LaunchCancelledError('The session was closed');
    }
    const problem = choice && this._describeUnreachable(choice);
    if (problem) {
      this._showUnreachable(problem.detail, problem.reason);
      throw new LaunchCancelledError(problem.detail);
    }
  }

  private async _createServerForSession(
    progressView?: ProgressView,
    choice?: SessionConfig,
    miniAppId?: string
  ) {
    const engineType = this._wsSettings
      .getValue(SettingType.engineType)
      .toString();
    const cvmfsMode = String(
      this._wsSettings.getValue(SettingType.cvmfsMode) ?? 'unknown'
    );
    const serverOptions: JupyterServer.IOptions = {
      workingDirectory: this._sessionConfig.resolvedWorkingDirectory,
      containerConfigName: this._sessionConfig.containerConfigName,
      imageVersion: this._sessionConfig.imageVersion || undefined
    };

    console.debug('serverOptions ', serverOptions);

    const startedAt = Date.now();
    let server: JupyterServerFactory.IFactoryItem | undefined;
    try {
      server = await this.serverFactory.createServer(
        serverOptions,
        progressView,
        () => this._checkLaunch(choice)
      );
      this._server = server;
      await server.server.started;
      const serverInfo = server.server.info;
      this._sessionConfig.token = serverInfo.token;
      this._sessionConfig.url = serverInfo.url;
    } catch (error) {
      const durationMs = Math.max(0, Date.now() - startedAt);
      const diagnostics = server?.server?.launchDiagnostics;
      if (!server && this._launchUnwanted) {
        // Nothing started, so the reason no longer matters.
        captureLocalSessionCancelled(
          diagnostics?.stage || 'prepare',
          durationMs,
          Boolean(diagnostics?.launcherExitedEarly),
          engineType
        );
        throw new LaunchCancelledError('The session was closed');
      }
      // The factory finishes the removal, so there is no session to close here.
      if (server && this._server === server) {
        this._server = null;
      }
      if (error instanceof LaunchCancelledError) {
        captureLocalSessionCancelled(
          diagnostics?.stage || 'prepare',
          durationMs,
          Boolean(diagnostics?.launcherExitedEarly),
          engineType
        );
      } else {
        captureLocalSessionStartup(engineType, true, {
          miniAppId,
          cvmfsMode,
          durationMs,
          diagnostics,
          error
        });
      }
      throw error;
    }

    captureLocalSessionStartup(engineType, false, {
      miniAppId,
      cvmfsMode,
      durationMs: Math.max(0, Date.now() - startedAt),
      diagnostics: server?.server?.launchDiagnostics
    });
  }

  load() {
    const titleBarView = new TitleBarView({ isDarkTheme: this._isDarkTheme });
    this._window.contentView.addChildView(titleBarView.view);
    titleBarView.view.setBounds({
      x: 0,
      y: 0,
      width: DEFAULT_WIN_WIDTH,
      height: titleBarHeight
    });

    this._window.on('focus', () => {
      titleBarView.activate();
    });
    this._window.on('blur', () => {
      titleBarView.deactivate();
    });

    titleBarView.load();
    this._titleBarView = titleBarView;

    if (this._contentViewType === ContentViewType.Lab) {
      if (this._sessionConfig.isRemote) {
        this._createSessionForRemoteUrl(
          this._sessionConfig.remoteURL,
          this._sessionConfig.persistSessionData,
          this._sessionConfig.partition
        );
      } else {
        const problem = this._describeUnreachable(this._sessionConfig);
        if (problem) {
          this._showWelcomeView();
          this._showUnreachable(problem.detail, problem.reason);
        } else {
          // Local Lab session - start it
          this._beginLaunch();
          this._createSessionForLocal(this._sessionConfig).catch(error =>
            this._showSessionFailure(error)
          );
        }
      }
    } else {
      this._updateContentView();
    }

    this._window.on('resize', () => {
      this._updateSessionWindowPositionConfig();
      this._resizeViewsDelayed();
    });
    this._window.on('maximize', () => {
      this._resizeViewsDelayed();
    });
    this._window.on('unmaximize', () => {
      this._resizeViewsDelayed();
    });
    this._window.on('restore', () => {
      this._resizeViewsDelayed();
    });
    this._window.on('move', () => {
      this._updateSessionWindowPositionConfig();
    });
    this._window.on('moved', () => {
      this._updateSessionWindowPositionConfig();
    });
  }

  private async _disposeSession(): Promise<void> {
    this._wsSettings.save();

    if (this._sessionConfig?.isRemote) {
      if (!this._sessionConfig.persistSessionData) {
        return clearSession(this._labView.view.webContents.session).catch(
          error => {
            captureTeardownFailed('session', error);
            throw error;
          }
        );
      }
    } else {
      const stopped = this._server;
      const labView = this._labView;
      if (!stopped?.server) {
        return;
      }

      try {
        await stopped.server.stop();
      } finally {
        this._disconnectNdappxStatus(stopped.server);
        // Another session may have started while this one was stopping.
        if (this._server === stopped) {
          this._server = null;
        }
        if (labView && this._labView === labView) {
          if (!this._window.isDestroyed()) {
            this._window.contentView.removeChildView(this._labView.view);
          }
          this._labView.dispose();
          this._labView = null;
        }
      }
    }
  }

  dispose(): Promise<void> {
    if (this._disposePromise) {
      return this._disposePromise;
    }

    this._disposed = true;
    this._evm.dispose();
    this._disposePromise = this._disposeSession().finally(() => {
      // _disposeSession only closes the labView. The persistent titlebar and
      // progress views (and a still-mounted welcome view) keep their
      // renderers alive on window close (electron/electron#42884), so close
      // each one that is still alive.
      const closeIfAlive = (wc?: Electron.WebContents) => {
        if (wc && !wc.isDestroyed()) {
          wc.close();
        }
      };
      closeIfAlive(this._titleBarView?.view?.webContents);
      closeIfAlive(this._progressView?.view?.view?.webContents);
      closeIfAlive(this._welcomeView?.view?.webContents);
      this._disposePromise = null;
    });

    return this._disposePromise;
  }

  private _loadWelcomeView() {
    const welcomeView = new WelcomeView({
      isDarkTheme: this._isDarkTheme,
      supportBannerDismissed: appData.supportBannerDismissed
    });
    registerWebContentsViewType(welcomeView.view.webContents, 'welcome');
    this._window.contentView.addChildView(welcomeView.view);
    welcomeView.view.setBounds({
      x: 0,
      y: titleBarHeight,
      width: DEFAULT_WIN_WIDTH,
      height: DEFAULT_WIN_HEIGHT
    });

    welcomeView.load();

    this._welcomeView = welcomeView;
  }

  private _createProgressView() {
    const progressView = new ProgressView({ isDarkTheme: this._isDarkTheme });
    progressView.load();

    this._progressView = progressView;
  }

  private _showProgressView(
    title: string,
    detail?: string,
    showAnimation?: boolean
  ) {
    if (this._window.isDestroyed()) {
      return;
    }
    if (!this._progressViewVisible) {
      this._window.contentView.addChildView(this._progressView.view.view);
      this._progressViewVisible = true;
      this._titleBarView.showServerStatus(false);
    }

    this._resizeViews();

    this._progressView.setProgress(title, detail, showAnimation !== false);
  }

  private _setProgress(title: string, detail: string, showAnimation: boolean) {
    if (this._window.isDestroyed()) {
      return;
    }
    this._progressView.setProgress(title, detail, showAnimation);
  }

  private _hideProgressView() {
    if (!this._progressViewVisible) {
      return;
    }

    this._window.contentView.removeChildView(this._progressView.view.view);
    this._progressViewVisible = false;
    this._titleBarView.showServerStatus(
      this._contentViewType === ContentViewType.Lab
    );
  }

  private _loadLabView() {
    if (this._server?.server instanceof NdappxServer) {
      this._connectNdappxStatus(this._server.server);
    }
    if (this._isNativeSession) {
      this._loadNativeSessionView();
      return;
    }
    if (!this._sessionConfig?.url) {
      this._showProgressView(
        'Failed to load JupyterLab',
        `<div class="message-row">Session is missing server connection information.</div>
        <div class="message-row">
          <a href="javascript:void(0);" onclick="sendMessageToMain('${EventTypeMain.ShowWelcomeView}')">Go to Welcome Page</a>
        </div>`,
        false
      );
      return;
    }

    const labView = new LabView({
      isDarkTheme: this._isDarkTheme,
      parent: this,
      sessionConfig: this._sessionConfig
    });
    this._window.contentView.addChildView(labView.view);
    this._titleBarView.showServerStatus(true);
    // transfer focus to labView
    this._window.webContents.on('focus', () => {
      labView.view.webContents.focus();
    });
    this._titleBarView.view.webContents.on('focus', () => {
      labView.view.webContents.focus();
    });
    labView.view.webContents.on('did-finish-load', () => {
      labView.view.webContents.focus();
    });

    labView.load((errorCode: number, errorDescription: string) => {
      this._showProgressView(
        'Failed to load JupyterLab',
        `
      <div class="message-row">Error: ${escapeXML(errorDescription)}</div>
        <div class="message-row">
          <a href="javascript:void(0);" onclick="sendMessageToMain('${
            EventTypeMain.ShowWelcomeView
          }')">Go to Welcome Page</a>
        </div>
      `,
        false
      );
    });

    this._labView = labView;

    this.labView.view.webContents.on('page-title-updated', (event, title) => {
      this.titleBarView.setTitle(title);
      this._window.setTitle(title);
    });

    if (this._sessionConfig.isRemote) {
      this._titleBarView.showServerStatus(true);
    } else {
      this._labView.labUIReady.then(() => {
        this._titleBarView.showServerStatus(true);
      });
    }
  }

  get titleBarView(): TitleBarView {
    return this._titleBarView;
  }

  get labView(): LabView {
    return this._labView;
  }

  get contentViewType(): ContentViewType {
    return this._contentViewType;
  }

  get contentView(): WebContentsView {
    if (this._contentViewType === ContentViewType.Welcome) {
      return this._welcomeView?.view;
    } else {
      return this._labView?.view;
    }
  }

  /** Whether a local session is starting here. The window is then not free. */
  get isLaunching(): boolean {
    return this._isLaunching;
  }

  get sessionConfig(): SessionConfig {
    return this._sessionConfig;
  }

  get serverFactory(): IServerFactory {
    return this._serverFactory;
  }

  private _registerListeners() {
    this._window.on('close', () => {
      void this.dispose().catch(error => {
        log.error('Failed to dispose session window:', error);
      });
    });

    this._evm.registerEventHandler(
      EventTypeMain.OpenNewsLink,
      (event, link) => {
        if (event.sender !== this._welcomeView?.view?.webContents) {
          return;
        }

        try {
          const url = new URL(decodeURIComponent(link));
          if (url.protocol === 'https:' || url.protocol === 'http:') {
            shell.openExternal(url.href);
          }
        } catch (error) {
          console.error('Invalid news URL');
        }
      }
    );

    this._evm.registerEventHandler(
      EventTypeMain.SetSupportBannerDismissed,
      (event, dismissed) => {
        if (event.sender !== this._welcomeView?.view?.webContents) {
          return;
        }
        appData.supportBannerDismissed = Boolean(dismissed);
        appData.save();
      }
    );

    this._evm.registerEventHandler(EventTypeMain.MinimizeWindow, event => {
      if (event.sender !== this._titleBarView?.view?.webContents) {
        return;
      }
      this._window.minimize();
    });

    this._evm.registerEventHandler(EventTypeMain.MaximizeWindow, event => {
      if (event.sender !== this._titleBarView?.view?.webContents) {
        return;
      }
      this._window.maximize();
    });

    this._evm.registerEventHandler(EventTypeMain.RestoreWindow, event => {
      if (event.sender !== this._titleBarView?.view?.webContents) {
        return;
      }
      this._window.unmaximize();
    });

    this._evm.registerEventHandler(EventTypeMain.CloseWindow, event => {
      if (event.sender !== this._titleBarView?.view?.webContents) {
        return;
      }
      this._window.close();
    });

    this._evm.registerEventHandler(
      EventTypeMain.CreateNewSession,
      async (
        event,
        type: 'notebook' | 'blank',
        containerConfigName?: string,
        imageVersion?: string,
        miniAppId?: string
      ) => {
        if (event.sender !== this.contentView?.webContents) {
          return;
        }

        // The welcome page looks up a version before it sends this, so another
        // desktop can already be starting here.
        if (this._isLaunching) {
          return;
        }

        captureMiniAppSelection(miniAppId, 'local');

        this._showProgressView(
          'Creating new session',
          `<div class="message-row">Checking for container image...</div>
          `
        );

        const engineHelp = ENGINE_HELP[this._engineType] || ENGINE_HELP.docker;

        this._beginLaunch();
        try {
          try {
            this._sessionConfig = SessionConfig.createLocal(
              undefined,
              undefined,
              containerConfigName,
              imageVersion
            );
            this._wsSettings = new WorkspaceSettings(
              this._sessionConfig.workingDirectory
            );
            await this._createServerForSession(
              this._progressView,
              undefined,
              miniAppId
            );
          } finally {
            this._isLaunching = false;
          }
        } catch (error) {
          if (this._disposed) {
            return;
          }
          if (
            error instanceof DesktopRunningError ||
            error instanceof LaunchCancelledError ||
            error instanceof ImageDownloadError ||
            error instanceof ServerAuthError
          ) {
            this._showSessionFailure(error);
            return;
          }
          this._showProgressView(
            `Failed to create session!\n${engineHelp.check}`,
            `
            <div class="message-row">${escapeXML(
              error?.message || String(error)
            )}</div>
            <div class="message-row"><a href="${engineHelp.url}">${
              engineHelp.linkText
            }</a></div>
            <div class="message-row">
              <a href="https://github.com/scigetorg/neurodesk-app/blob/master/user-guide.md#uninstalling-sciget">Or follow these instructions to uninstall and reinstall Sciget</a>
            </div>
            <div class="message-row"><a href="javascript:void(0);" onclick="sendMessageToMain('${
              EventTypeMain.ShowLogs
            }')">Show logs</a></div>
            <div class="message-row">
              <a href="javascript:void(0);" onclick="sendMessageToMain('${
                EventTypeMain.ShowWelcomeView
              }')">Go to Welcome Page</a>
            </div>
          `,
            false
          );

          return;
        }

        this._contentViewType = ContentViewType.Lab;
        this._updateContentView();
        this._updateSessionWindowPositionConfig();
        this._sessionConfigChanged.emit();

        if (this._isNativeSession) {
          // The native session panel lives in the progress view.
        } else if (type === 'notebook') {
          this.labView.labUIReady.then(() => {
            // this.labView.newNotebook();
            this._hideProgressView();
          });
        } else {
          this._hideProgressView();
        }
      }
    );

    this._evm.registerEventHandler(
      EventTypeMain.OpenFileOrFolder,
      async event => {
        if (event.sender !== this.contentView?.webContents) {
          return;
        }

        this._handleFileOrFolderOpenSession('either');
      }
    );

    this._evm.registerEventHandler(EventTypeMain.OpenFile, async event => {
      if (event.sender !== this.contentView?.webContents) {
        return;
      }

      this._handleFileOrFolderOpenSession('file');
    });

    this._evm.registerEventHandler(EventTypeMain.OpenFolder, async event => {
      if (event.sender !== this.contentView?.webContents) {
        return;
      }

      this._handleFileOrFolderOpenSession('folder');
    });

    this._evm.registerEventHandler(
      EventTypeMain.CreateNewRemoteSession,
      async (event, remoteUrls: string[], miniAppId?: string) => {
        if (event.sender !== this.contentView?.webContents) {
          return;
        }

        if (this._isLaunching) {
          return;
        }

        captureMiniAppSelection(miniAppId, 'remote');

        this._selectRemoteServerUrl(remoteUrls);
      }
    );

    this._evm.registerEventHandler(
      EventTypeMain.SetRemoteServerOptions,
      (event, remoteUrl: string, persistSessionData: boolean) => {
        if (
          event.sender !== this._remoteServerSelectDialog?.window?.webContents
        ) {
          return;
        }

        this._remoteServerSelectDialog.window.close();
        this._remoteServerSelectDialog = null;

        // A desktop can have started behind the dialog.
        if (
          this._isLaunching ||
          this._contentViewType !== ContentViewType.Welcome
        ) {
          return;
        }

        this._createSessionForRemoteUrl(
          remoteUrl,
          persistSessionData,
          undefined
        );
      }
    );

    this._evm.registerEventHandler(EventTypeMain.ShowLogs, event => {
      shell.openPath(getLogFilePath());
    });

    this._evm.registerEventHandler(
      EventTypeMain.OpenDroppedFiles,
      (event, fileOrFolders: string[]) => {
        if (event.sender !== this._welcomeView?.view?.webContents) {
          return;
        }

        this.handleOpenFilesOrFolders(fileOrFolders);
      }
    );

    this._evm.registerEventHandler(EventTypeMain.ShowAppContextMenu, event => {
      if (event.sender !== this._titleBarView?.view?.webContents) {
        return;
      }

      const template: MenuItemConstructorOptions[] = [
        {
          label: 'Close Session',
          visible: true,
          click: () => {
            this._closeSession();
          }
        },
        { type: 'separator' },
        {
          label: 'Settings',
          click: () => {
            this._app.showSettingsDialog();
          }
        },
        {
          label: 'Check for updates…',
          click: () => {
            this._app.checkForUpdates('always');
          }
        },
        {
          label: 'Open Developer Tools',
          visible:
            this._contentViewType === ContentViewType.Lab ||
            process.env.NODE_ENV === 'development',
          click: () => {
            this._openDevTools();
          }
        },
        { type: 'separator' },
        {
          label: 'About',
          click: () => {
            this._app.showAboutDialog();
          }
        }
      ];

      const menu = Menu.buildFromTemplate(template);
      menu.popup({
        window: BrowserWindow.fromWebContents(event.sender)
      });
    });

    this._evm.registerEventHandler(
      EventTypeMain.NativeReopenDesktop,
      async event => {
        if (
          event.sender !== this._progressView?.view?.view?.webContents ||
          !this._isNativeSession
        ) {
          return;
        }
        const server = this._server?.server;
        if (server instanceof NdappxServer) {
          await server.reopenDesktop();
        }
      }
    );

    this._evm.registerEventHandler(
      EventTypeMain.ShowWelcomeView,
      async event => {
        if (event.sender !== this._progressView?.view?.view?.webContents) {
          return;
        }

        // The lab page can fail to load while its server runs.
        if (this._server) {
          this._setProgress('Closing the session', '', true);
          this._closeSession();
        } else {
          this._showWelcomeView();
        }
      }
    );

    this._evm.registerEventHandler(
      EventTypeMain.CancelSessionLaunch,
      async event => {
        if (event.sender !== this._progressView?.view?.view?.webContents) {
          return;
        }

        // The launch may have ended while the click was on its way.
        const cancelled = this._server;
        if (!cancelled?.server.launching) {
          return;
        }

        this._setProgress('Cancelling the download', '', true);
        try {
          await cancelled.server.stop();
        } catch (error) {
          log.error('Failed to clean up after cancelling the launch:', error);
        } finally {
          if (this._server === cancelled) {
            this._server = null;
          }
        }
      }
    );

    this._evm.registerEventHandler(
      EventTypeMain.TitleBarMouseEvent,
      (event, type: string, params: any) => {
        if (event.sender !== this._titleBarView?.view?.webContents) {
          return;
        }
      }
    );
  }

  async getServerInfo(): Promise<IServerInfo> {
    if (this._contentViewType !== ContentViewType.Lab) {
      return null;
    }

    if (this._sessionConfig?.remoteURL) {
      const serverInfo: IServerInfo = {
        type: 'remote',
        url: this._sessionConfig.remoteURL,
        persistSessionData: this._sessionConfig.persistSessionData
      };

      return serverInfo;
    } else {
      if (this._server?.server) {
        const info = this._server?.server.info;
        const serverInfo: IServerInfo = {
          type: 'local',
          workingDirectory: info.workingDirectory,
          url: this._sessionConfig.url?.href
        };

        return serverInfo;
      }
    }
  }

  get sessionConfigChanged(): ISignal<this, void> {
    return this._sessionConfigChanged;
  }

  private _removeWelcomeView() {
    if (!this._welcomeView) {
      return;
    }
    this._window.contentView.removeChildView(this._welcomeView.view);
    // removeChildView only detaches; the webContents is not destroyed for
    // us (electron/electron#42884), and the welcome view is rebuilt on
    // return, so close it to free its renderer.
    if (!this._welcomeView.view.webContents.isDestroyed()) {
      this._welcomeView.view.webContents.close();
    }
    this._welcomeView = null;
  }

  private _updateContentView() {
    this._removeWelcomeView();
    if (this._contentViewType === ContentViewType.Welcome) {
      this._disconnectNdappxStatus();
      this._titleBarView.showServerStatus(false);
      if (this._labView) {
        this._window.contentView.removeChildView(this._labView.view);
        this._labView.dispose();
        this._labView = null;
      }
      this._loadWelcomeView();

      this.titleBarView.setTitle('Welcome');
      this._window.setTitle('Welcome');
    } else {
      this._loadLabView();
    }

    this._resizeViews();
  }

  private _resizeViewsDelayed() {
    // on linux a delayed resize is necessary
    setTimeout(() => {
      this._resizeViews();
    }, 300);
  }

  private _resizeViews() {
    const { width, height } = this._window.getContentBounds();
    // add padding to allow resizing around title bar
    const padding = process.platform === 'darwin' ? 0 : 1;
    this._titleBarView.view.setBounds({
      x: padding,
      y: padding,
      width: width - 2 * padding,
      height: titleBarHeight - padding
    });
    const contentRect: Electron.Rectangle = {
      x: 0,
      y: titleBarHeight,
      width: width,
      height: height - titleBarHeight
    };
    this.contentView?.setBounds(contentRect);

    if (this._progressViewVisible) {
      this._progressView.view.view.setBounds(contentRect);
    }

    // invalidate to trigger repaint
    // TODO: on linux, electron 22 does not repaint properly after resize
    // check if fixed in newer versions
    setTimeout(() => {
      this._titleBarView.view.webContents.invalidate();
      this.contentView?.webContents.invalidate();
    }, 200);
  }

  private _updateSessionWindowPositionConfig() {
    if (!this._sessionConfig) {
      return;
    }
    const [x, y] = this._window.getPosition();
    const [width, height] = this._window.getSize();
    this._sessionConfig.width = width;
    this._sessionConfig.height = height;
    this._sessionConfig.x = x;
    this._sessionConfig.y = y;
  }

  private _openDevTools() {
    this._window.contentView.children.forEach(view => {
      // children is View[]; only WebContentsView exposes webContents.
      if (view instanceof WebContentsView) {
        view.webContents.openDevTools();
      }
    });
  }

  private async _selectRemoteServerUrl(remoteUrls?: string[]) {
    this._remoteServerSelectDialog = new RemoteServerSelectDialog({
      isDarkTheme: this._isDarkTheme,
      parent: this._window,
      modal: true,
      persistSessionData: true
    });

    this._remoteServerSelectDialog.load();

    const runningServers: string[] =
      remoteUrls && remoteUrls.length > 0 ? [...remoteUrls] : [];
    this._remoteServerSelectDialog.setRunningServerList(runningServers);
  }

  /** Say why the default desktop cannot open the chosen files or folder. */
  private _describeUnreachable(
    config: SessionConfig
  ):
    | {
        reason: 'tinyrange_needs_card' | 'path_missing' | 'path_not_mounted';
        detail: string;
      }
    | undefined {
    if (
      userSettings.getValue(SettingType.engineType) === EngineType.TinyRange
    ) {
      return {
        reason: 'tinyrange_needs_card',
        detail: TINYRANGE_NEEDS_CARD
      };
    }
    let missing = config.missing;
    if (config.isChosen && missing.length === 0) {
      // A choice can also disappear before its launch.
      missing = config.filesToOpen.filter(file => !isFile(file));
      const folder = config.workingDirectory;
      if (missing.length === 0 && folder && !isFolder(folder)) {
        missing = [folder];
      }
    }
    if (missing.length > 0) {
      return {
        reason: 'path_missing',
        detail:
          `${missing.join('\n')}\n\n` +
          'This does not exist, or the app cannot read it.'
      };
    }
    const defaultFolder = userSettings.resolvedWorkingDirectory;
    const folder = config.workingDirectory || defaultFolder;
    const chosen = (config.filesToOpen.length > 0
      ? config.filesToOpen
      : config.isChosen || folder !== defaultFolder
      ? [folder]
      : []
    ).filter(file => fs.existsSync(file));
    const desktop = getContainerCatalog().getEntry(defaultContainerId());
    if (chosen.length === 0 || !desktop) {
      // Nothing to check, or the launch itself will fail and say why.
      return undefined;
    }
    const mounts = getContainerMounts(
      desktop.defaultStorageMount,
      userSettings.getValue(SettingType.serverArgs)
    );
    const unreachable = chosen.filter(file => !toJupyterPath(file, mounts));
    if (unreachable.length === 0) {
      return undefined;
    }
    const folders = mounts.map(({ hostDirectory }) => hostDirectory);
    return {
      reason: 'path_not_mounted',
      detail:
        `${unreachable.join('\n')}\n\n` +
        `The desktop only sees these folders:\n${folders.join('\n')}\n\n` +
        'Move or copy it there, or choose its folder as the "Additional working directory" in the settings. Then open it again.'
    };
  }

  private _showUnreachable(
    detail: string,
    reason?: 'tinyrange_needs_card' | 'path_missing' | 'path_not_mounted'
  ) {
    if (reason) {
      captureLocalSessionBlocked(reason);
    }
    void dialog.showMessageBox(this._window, {
      type: 'error',
      message: 'The desktop cannot open this',
      detail
    });
  }

  async openSession(sessionConfig: SessionConfig) {
    const problem = this._describeUnreachable(sessionConfig);
    if (problem) {
      this._showUnreachable(problem.detail, problem.reason);
      return;
    }

    if (this._sessionConfig && this._contentViewType === ContentViewType.Lab) {
      // TODO: this shouldn't happen anymore since sessions are launched in new empty window. remove after testing
      const choice = dialog.showMessageBoxSync({
        type: 'warning',
        message: 'Replace existing session',
        detail:
          'Opening a new JupyterLab session will close the existing one. Would you like to continue?',
        buttons: ['Continue', 'Cancel'],
        defaultId: 1,
        cancelId: 1
      });

      if (choice === 1) {
        return;
      }
    }

    this._beginLaunch();
    this._disposeSession()
      .then(() => {
        this._createSessionForLocal(sessionConfig).catch(error =>
          this._showSessionFailure(error)
        );
      })
      .catch(error => this._showSessionFailure(error));
  }

  handleOpenFilesOrFolders(fileOrFolders?: string[]) {
    if (this._isLaunching) {
      return;
    }

    const sessionConfig = SessionConfig.createLocalForFilesOrFolders(
      fileOrFolders
    );
    if (sessionConfig) {
      const problem = this._describeUnreachable(sessionConfig);
      if (problem) {
        this._showUnreachable(problem.detail, problem.reason);
        return;
      }

      if (
        this._sessionConfig &&
        this._contentViewType === ContentViewType.Lab
      ) {
        // TODO: this shouldn't happen anymore since sessions are launched in new empty window. remove after testing
        const choice = dialog.showMessageBoxSync({
          type: 'warning',
          message: 'Replace existing session',
          detail:
            'Opening the files will close the existing JupyterLab session. Would you like to continue?',
          buttons: ['Open', 'Cancel'],
          defaultId: 1,
          cancelId: 1
        });

        if (choice === 1) {
          return;
        }
      }

      this._beginLaunch();
      this._disposeSession()
        .then(() => {
          this._createSessionForLocal(sessionConfig).catch(error =>
            this._showSessionFailure(error)
          );
        })
        .catch(error => this._showSessionFailure(error));
    }
  }

  private async _createSessionForLocal(choice: SessionConfig) {
    // An older session may have been stopping since the first check.
    this._checkLaunch(choice);
    const { filesToOpen } = choice;
    const sessionConfig = SessionConfig.createLocal(
      resolveWorkingDirectory(choice.workingDirectory),
      filesToOpen
    );

    this._showProgressView('Creating new session');

    this._wsSettings = new WorkspaceSettings(sessionConfig.workingDirectory);

    this._sessionConfig = sessionConfig;
    try {
      await this._createServerForSession(this._progressView, choice);
    } finally {
      this._isLaunching = false;
    }

    this._contentViewType = ContentViewType.Lab;
    this._updateContentView();

    this._updateSessionWindowPositionConfig();
    this._sessionConfigChanged.emit();

    if (this._isNativeSession) {
      // The native session panel lives in the progress view.
      if (
        filesToOpen &&
        filesToOpen.length > 0 &&
        !this._window.isDestroyed()
      ) {
        void dialog.showMessageBox(this._window, {
          type: 'info',
          message: 'Open files from the desktop window',
          detail:
            'The native Neurodesk desktop window does not open host files directly. Open them from inside the desktop window instead.'
        });
      }
    } else if (filesToOpen) {
      const { mounts } = this._server.server.info;
      this.labView.labUIReady.then(async () => {
        this._hideProgressView();
        const failed = await this.labView.openFiles(mounts);
        if (failed.length > 0 && !this._window.isDestroyed()) {
          void dialog.showMessageBox(this._window, {
            type: 'error',
            message: 'The desktop could not open this',
            detail: failed.join('\n')
          });
        }
      });
    } else {
      this._hideProgressView();
    }
  }

  private _createSessionForRemoteUrl(
    remoteURL: string,
    persistSessionData: boolean,
    partition: string
  ) {
    this._showProgressView('Connecting to Neurodesk Server');

    try {
      const url = new URL(remoteURL);
      const token = url.searchParams.get('token');

      this._sessionConfig = SessionConfig.createRemote(
        remoteURL,
        persistSessionData,
        partition
      );
      const sessionConfig = this._sessionConfig;
      sessionConfig.url = url;
      sessionConfig.token = token;

      appData.addRemoteURLToRecents(remoteURL);
      if (persistSessionData) {
        appData.addPersistentRemotePartition(sessionConfig.partition);
      }

      this._contentViewType = ContentViewType.Lab;
      this._updateContentView();
      this._hideProgressView();
      this._updateSessionWindowPositionConfig();
      this._sessionConfigChanged.emit();
      captureRemoteSessionStarted(persistSessionData);
    } catch (error) {
      captureSessionViewFailed({
        sessionType: 'remote',
        kind: 'invalid_url'
      });
      this._setProgress(
        'Connection Error',
        `<div class="message-row">${escapeXML(error.message)}</div>
        <div class="message-row">
          <a href="javascript:void(0);" onclick="sendMessageToMain('${
            EventTypeMain.ShowWelcomeView
          }')">Go to Welcome Page</a>
        </div>`,
        false
      );
    }
  }

  private _showSessionFailure(
    error: Error,
    title = 'Failed to create session'
  ) {
    this._isLaunching = false;
    if (this._disposed) {
      return;
    }
    if (error instanceof LaunchCancelledError) {
      this._showWelcomeView();
      this._sessionConfigChanged.emit();
      return;
    }

    const failureTitle =
      error instanceof ImageDownloadError
        ? 'The image download failed'
        : error instanceof ServerAuthError
        ? 'Could not sign in to the desktop'
        : title;
    this._showProgressView(
      failureTitle,
      `<div class="message-row">${escapeXML(
        String(error.message || error)
      )}</div>
      <div class="message-row"><a href="javascript:void(0);" onclick="sendMessageToMain('${
        EventTypeMain.ShowLogs
      }')">Show logs</a></div>
      <div class="message-row">
        <a href="javascript:void(0);" onclick="sendMessageToMain('${
          EventTypeMain.ShowWelcomeView
        }')">Go to Welcome Page</a>
      </div>`,
      false
    );
  }

  private _showWelcomeView() {
    this._hideProgressView();

    this._contentViewType = ContentViewType.Welcome;
    this._updateContentView();
  }

  private get _isNativeSession(): boolean {
    return this._server?.server?.info?.displayMode === 'native';
  }

  private _connectNdappxStatus(server: NdappxServer) {
    if (this._ndappxStatusServer === server) {
      return;
    }
    this._disconnectNdappxStatus();
    server.statusChanged.connect(this._onNdappxStatus, this);
    this._ndappxStatusServer = server;
  }

  private _disconnectNdappxStatus(only?: unknown) {
    if (!this._ndappxStatusServer) {
      return;
    }
    if (only !== undefined && this._ndappxStatusServer !== only) {
      return;
    }
    this._ndappxStatusServer.statusChanged.disconnect(
      this._onNdappxStatus,
      this
    );
    this._ndappxStatusServer = null;
  }

  /**
   * When NeurodeskAppX draws the desktop in its own native Glass window, this
   * window shows the session status and controls in the progress view instead
   * of JupyterLab.
   */
  private _loadNativeSessionView() {
    const server = this._server?.server;
    if (!(server instanceof NdappxServer)) {
      return;
    }
    this.titleBarView.setTitle('Neurodesk desktop');
    this._window.setTitle('Neurodesk desktop');
    this._connectNdappxStatus(server);
    this._onNdappxStatus(server, server.status);
  }

  private _onNdappxStatus(sender: NdappxServer, status: INativeSessionStatus) {
    if (this._window.isDestroyed() || this._server?.server !== sender) {
      return;
    }
    // In Jupyter-first ('lab') mode, only an unexpected VM/process end takes
    // over the window; native Glass window open/close events do not apply.
    if (!this._isNativeSession && status.state !== 'ended') {
      return;
    }
    const link = (event: EventTypeMain, text: string) =>
      `<div class="message-row"><a href="javascript:void(0);" onclick="sendMessageToMain('${event}')">${text}</a></div>`;
    const message = status.message
      ? `<div class="message-row">${escapeXML(status.message)}</div>`
      : '';
    const image = escapeXML(
      sender.imageReference ||
        `${sender.info.containerConfigName || ''} ${
          sender.info.imageVersion || ''
        }`.trim()
    );
    const imageRow = image
      ? `<div class="message-row">Image: ${image}</div>`
      : '';
    const stop = link(EventTypeMain.ShowWelcomeView, 'Stop session');
    const logs = link(EventTypeMain.ShowLogs, 'Show logs');

    switch (status.state) {
      case 'open':
        this._showProgressView(
          'Neurodesk desktop is running',
          `<div class="message-row">The desktop is open in its own window.</div>${imageRow}${stop}${logs}`,
          false
        );
        break;
      case 'closed':
        this._showProgressView(
          'Neurodesk desktop window closed',
          `<div class="message-row">The virtual machine is still running.</div>${message}${imageRow}${link(
            EventTypeMain.NativeReopenDesktop,
            'Reopen desktop'
          )}${stop}${logs}`,
          false
        );
        break;
      case 'opening':
        this._showProgressView('Opening desktop window', imageRow, true);
        break;
      case 'ended':
        this._showProgressView(
          'Neurodesk session ended',
          `${message}${imageRow}${link(
            EventTypeMain.ShowWelcomeView,
            'Go to Welcome Page'
          )}${logs}`,
          false
        );
        break;
    }
  }

  private _closeSession() {
    if (this._isLaunching) {
      // The launch ends by itself and shows the welcome page or an error, so
      // that nothing else can start in this window before that.
      this._closeRequested = true;
      this._showProgressView('Closing the session');
      this._server?.server.stop().catch(error => {
        log.error('Failed to stop the session:', error);
      });
      return;
    }

    if (this._isNativeSession) {
      this._showProgressView('Stopping Neurodesk', '', true);
    }

    const showWelcome = (error?: Error) => {
      if (!this._window.isDestroyed()) {
        this._showWelcomeView();
        if (error) {
          // The next launch of this desktop tries the removal again.
          this._showSessionFailure(error, 'The session could not be closed');
        }
      }
      this._sessionConfigChanged.emit();
    };

    this._disposeSession().then(
      () => showWelcome(),
      error => {
        log.error('Failed to stop the session:', error);
        showWelcome(error);
      }
    );
  }

  private async _handleFileOrFolderOpenSession(
    type: 'file' | 'folder' | 'either'
  ) {
    const openProperties = ['showHiddenFiles', 'noResolveAliases'];

    if (type === 'either' || type === 'file') {
      openProperties.push('openFile', 'multiSelections');
    }

    if (type === 'either' || type === 'folder') {
      openProperties.push('openDirectory', 'createDirectory');
    }

    const { filePaths } = await dialog.showOpenDialog({
      // eslint-disable-next-line @typescript-eslint/ban-ts-comment
      // @ts-ignore
      properties: openProperties,
      buttonLabel: 'Open'
    });
    if (filePaths.length > 0) {
      this.handleOpenFilesOrFolders(filePaths);
    }
  }

  private _wsSettings: WorkspaceSettings;
  private _isDarkTheme: boolean;
  private _sessionConfig: SessionConfig | undefined;
  private _window: BrowserWindow;
  private _titleBarView: TitleBarView;
  private _welcomeView: WelcomeView;
  public _progressView: ProgressView;
  private _progressViewVisible: boolean = false;
  private _labView: LabView;
  private _contentViewType: ContentViewType = ContentViewType.Welcome;
  private _serverFactory: IServerFactory;
  private _app: IApplication;
  private _server: JupyterServerFactory.IFactoryItem;
  private _ndappxStatusServer: NdappxServer | null = null;
  private _remoteServerSelectDialog: RemoteServerSelectDialog;
  private _disposePromise: Promise<void>;
  private _disposed = false;
  private _sessionConfigChanged = new Signal<this, void>(this);
  private _evm = new EventManager();
  private _isLaunching = false;
  private _closeRequested = false;
  private _engineType: EngineType;
}

export namespace SessionWindow {
  export interface IOptions {
    app: IApplication;
    serverFactory: IServerFactory;
    contentView: ContentViewType;
    sessionConfig?: SessionConfig;
    rect?: IRect;
  }
}
