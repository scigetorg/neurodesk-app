// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import {
  clipboard,
  dialog,
  Menu,
  MenuItemConstructorOptions,
  shell,
  WebContentsView
} from 'electron';
import log from 'electron-log';
import * as path from 'path';
import { getPreloadPath } from '../appPaths';
import {
  clearSession,
  DarkThemeBGColor,
  isDarkTheme,
  isSameServerOrigin,
  LightThemeBGColor
} from '../utils';
import { SessionWindow } from '../sessionwindow/sessionwindow';
import {
  CtrlWBehavior,
  SettingType,
  userSettings,
  WorkspaceSettings
} from '../config/settings';
import { IDisposable } from '../tokens';
import { SessionConfig } from '../config/sessionconfig';
import { IContainerMount, toJupyterPath } from '../config/containerMounts';
import { EventManager } from '../eventmanager';
import { EventTypeMain } from '../eventtypes';
import {
  captureSessionViewFailed,
  captureSessionViewLoaded,
  captureTeardownFailed,
  registerWebContentsViewType
} from '../telemetry';

const LAB_UI_READY_TIMEOUT_MS = 3 * 60 * 1000;
const ERR_ABORTED = -3;

export type ILoadErrorCallback = (
  errorCode: number,
  errorDescription: string
) => void;

const DESKTOP_APP_ASSETS_PATH = 'desktop-app-assets';

export class LabView implements IDisposable {
  constructor(options: LabView.IOptions) {
    this._parent = options.parent;
    this._sessionConfig = options.sessionConfig;
    const sessionConfig = this._sessionConfig;
    this._wsSettings = new WorkspaceSettings(sessionConfig.workingDirectory);
    this._jlabBaseUrl = `${sessionConfig.url.protocol}//${sessionConfig.url.host}${sessionConfig.url.pathname}`;

    /*
    using a dedicated partition causes PDF rendering issues (object blob in iframe).
    use temporary dedicated partition only for unpersisted remote connections
    */
    let partition = undefined;
    if (sessionConfig.isRemote) {
      if (sessionConfig.persistSessionData) {
        partition = sessionConfig.partition;
      } else {
        partition = `partition-${Date.now()}`;
      }
    }
    this._view = new WebContentsView({
      webPreferences: {
        preload: getPreloadPath('labview'),
        partition
      }
    });
    registerWebContentsViewType(this._view.webContents, 'lab');

    this._view.setBackgroundColor(
      options.isDarkTheme ? DarkThemeBGColor : LightThemeBGColor
    );

    this._registerBrowserEventHandlers();
    this._registerNavigationGuard();
    this._addFallbackContextMenu();

    if (!this._sessionConfig.isRemote) {
      this._evm.registerEventHandler(EventTypeMain.LabUIReady, event => {
        if (event.sender !== this._view.webContents) {
          return;
        }

        this._labUIReady = true;
        this._clearUiReadyTimeout();
      });
    }

    const ctrlWBehavior = userSettings.getValue(SettingType.ctrlWBehavior);

    if (ctrlWBehavior !== CtrlWBehavior.CloseWindow) {
      this._view.webContents.on('before-input-event', async (event, input) => {
        if (
          input.code === 'KeyW' &&
          ((input.meta && process.platform === 'darwin') || input.control)
        ) {
          let skipClose = false;

          if (ctrlWBehavior === CtrlWBehavior.CloseTab) {
            event.preventDefault();
            await this._view.webContents.executeJavaScript(`
              {
                const lab = window.jupyterapp || window.jupyterlab;
                if (lab) {
                  lab.commands.execute('application:close');
                }
              }
              0; // response
            `);
            skipClose = true;
          } else if (ctrlWBehavior === CtrlWBehavior.Warn) {
            const choice = dialog.showMessageBoxSync({
              type: 'warning',
              message: 'Do you want to close the session?',
              buttons: ['Close session', 'Cancel'],
              defaultId: 1,
              cancelId: 1
            });

            skipClose = choice === 1;
          } else {
            skipClose = true;
          }

          if (skipClose) {
            event.preventDefault();
          }
        }
      });
    }
  }

  public get view(): WebContentsView {
    return this._view;
  }

  load(errorCallback?: ILoadErrorCallback) {
    const sessionConfig = this._sessionConfig;
    const sessionType: 'local' | 'remote' = sessionConfig.isRemote
      ? 'remote'
      : 'local';
    const loadStartedAt = Date.now();
    let loadErrorReported = false;
    let loadSucceededReported = false;

    const reportLoadFailure = (errorCode: number, errorDescription: string) => {
      if (this._isDisposed || errorCode === ERR_ABORTED) {
        return;
      }
      if (!loadErrorReported) {
        loadErrorReported = true;
        this._clearUiReadyTimeout();
        captureSessionViewFailed({
          sessionType,
          kind: 'load',
          errorCode,
          errorName:
            typeof errorDescription === 'string' &&
            /^[A-Z0-9_:-]{1,64}$/.test(errorDescription)
              ? errorDescription
              : undefined
        });
      }
      if (errorCallback) {
        errorCallback(errorCode, errorDescription);
      } else {
        console.warn('Failed to load labview', errorDescription);
      }
    };

    this._view.webContents.on(
      'did-fail-load',
      (
        _event: Electron.Event,
        errorCode: number,
        errorDescription: string,
        _validatedURL: string,
        isMainFrame: boolean
      ) => {
        if (!isMainFrame) {
          return;
        }
        reportLoadFailure(errorCode, errorDescription);
      }
    );

    this._view.webContents.on(
      'did-navigate',
      (_event: Electron.Event, _url: string, httpResponseCode: number) => {
        if (
          this._isDisposed ||
          loadErrorReported ||
          typeof httpResponseCode !== 'number' ||
          httpResponseCode < 400
        ) {
          return;
        }
        loadErrorReported = true;
        this._clearUiReadyTimeout();
        captureSessionViewFailed({
          sessionType,
          kind: 'http',
          httpStatus: httpResponseCode
        });
      }
    );

    this._view.webContents.on('did-finish-load', () => {
      if (this._isDisposed || loadErrorReported || loadSucceededReported) {
        return;
      }
      loadSucceededReported = true;
      captureSessionViewLoaded(
        sessionType,
        Math.max(0, Date.now() - loadStartedAt)
      );
    });

    if (!sessionConfig.isRemote) {
      this._clearUiReadyTimeout();
      this._uiReadyTimer = setTimeout(() => {
        if (!this._isDisposed && !this._labUIReady && !loadErrorReported) {
          captureSessionViewFailed({
            sessionType: 'local',
            kind: 'ui_ready_timeout'
          });
        }
      }, LAB_UI_READY_TIMEOUT_MS);
      if (typeof this._uiReadyTimer.unref === 'function') {
        this._uiReadyTimer.unref();
      }
    }

    Promise.resolve(
      this._view.webContents.loadURL(sessionConfig.url.href)
    ).catch((err: any) => {
      const code = typeof err?.errno === 'number' ? err.errno : -2;
      const desc = typeof err?.code === 'string' ? err.code : 'ERR_FAILED';
      reportLoadFailure(code, desc);
    });
  }

  private _clearUiReadyTimeout(): void {
    if (this._uiReadyTimer) {
      clearTimeout(this._uiReadyTimer);
      this._uiReadyTimer = null;
    }
  }

  get jlabBaseUrl(): string {
    return this._jlabBaseUrl;
  }

  get desktopAppAssetsPrefix(): string {
    return `${this.jlabBaseUrl}/${DESKTOP_APP_ASSETS_PATH}`;
  }

  get appAssetsDir(): string {
    return path.normalize(path.join(__dirname, '../../../'));
  }

  /** @return the files that could not be opened. */
  async openFiles(mounts: IContainerMount[]): Promise<string[]> {
    const failed: string[] = [];

    for (const filePath of this._sessionConfig.filesToOpen) {
      const jupyterPath = toJupyterPath(filePath, mounts);
      const opened =
        jupyterPath !== undefined && (await this._openFile(jupyterPath));
      if (!opened) {
        log.error(`[openFiles] Failed to open file at path: ${filePath}`);
        failed.push(filePath);
      }
    }
    return failed;
  }

  private async _openFile(jupyterPath: string): Promise<boolean> {
    try {
      return await this._view.webContents.executeJavaScript(`
        (async () => {
          const lab = window.jupyterapp || window.jupyterlab;
          const path = ${JSON.stringify(jupyterPath)};
          try {
            await lab.serviceManager.contents.get(path, { content: false });
            await lab.commands.execute('docmanager:open', { path });
            return true;
          } catch (err) {
            console.error('[openFiles JS] Error opening file:', err.message);
            return false;
          }
        })()
      `);
    } catch (error) {
      log.error('[openFiles] The lab page did not answer:', error);
      return false;
    }
  }

  async newNotebook() {
    try {
      await this._view.webContents.executeJavaScript(`
        {
          const lab = window.jupyterapp || window.jupyterlab;
          if (lab) {
            const commands = lab.commands;
            commands.execute('docmanager:new-untitled', {
              type: 'notebook'
            }).then((model) => {
              if (model != undefined) {
                commands.execute('docmanager:open', {
                  path: model.path,
                  factory: 'Notebook',
                  kernel: { name: 'python3' }
                });
              }
            });
          }
        }
        0; // response
      `);
    } catch (error) {
      log.error(`Failed to create new notebook. Error: `, error);
    }
  }

  get labUIReady(): Promise<boolean> {
    return new Promise<boolean>(resolve => {
      const checkIfReady = () => {
        if (this._isDisposed) {
          // stop polling on dispose; leave the promise unsettled so a stale
          // continuation cannot run against an already null labView.
          return;
        }
        if (this._labUIReady) {
          resolve(true);
        } else {
          setTimeout(() => {
            checkIfReady();
          }, 100);
        }
      };

      checkIfReady();
    });
  }

  async dispose(): Promise<void> {
    this._isDisposed = true;
    this._clearUiReadyTimeout();
    this._evm.dispose();

    try {
      // if local or remote with no data persistence, clear session data
      if (
        this._sessionConfig.isRemote &&
        !this._sessionConfig.persistSessionData &&
        !this._parent.window.isDestroyed()
      ) {
        await clearSession(this._view.webContents.session);
      }
    } catch (error) {
      log.error('Failed to clear remote session storage:', error);
      captureTeardownFailed('session', error);
    } finally {
      // A WebContentsView's webContents is not destroyed on detach or window
      // close (electron/electron#42884); close it so the dropped view frees
      // its renderer.
      if (!this._view.webContents.isDestroyed()) {
        this._view.webContents.close();
      }
    }
  }

  /**
   * Simple fallback context menu shown on Shift + Right Click.
   * May be removed in future versions once (/if) JupyterLab builtin menu
   * supports cut/copy/paste, including "Copy link URL" and "Copy image".
   * @private
   */
  private _addFallbackContextMenu(): void {
    const selectionTemplate: MenuItemConstructorOptions[] = [{ role: 'copy' }];

    const inputMenu = Menu.buildFromTemplate([
      { role: 'cut' },
      { role: 'copy' },
      { role: 'paste' },
      { role: 'selectAll' }
    ]);

    this._view.webContents.on('context-menu', (event, params) => {
      const window = this._parent.window;
      if (params.isEditable) {
        inputMenu.popup({ window });
      } else {
        const template: MenuItemConstructorOptions[] = [];
        if (params.selectionText) {
          template.push(...selectionTemplate);
        }
        if (params.linkURL) {
          template.push({
            label: 'Copy link URL',
            click: () => {
              clipboard.writeText(params.linkURL);
            }
          });
        }
        if (params.hasImageContents) {
          template.push({
            label: 'Copy image',
            click: () => {
              this._view.webContents.copyImageAt(params.x, params.y);
            }
          });
        }
        if (template.length) {
          Menu.buildFromTemplate(template).popup({ window });
        }
      }
    });
  }

  private _registerBrowserEventHandlers() {
    const labLog =
      typeof (log as any).scope === 'function'
        ? (log as any).scope('lab')
        : log;
    this._view.webContents.on(
      'console-message',
      (event: Electron.Event, level: number, message: string) => {
        switch (level) {
          case 0:
            labLog.verbose(message);
            break;
          case 1:
            labLog.info(message);
            break;
          case 2:
            labLog.warn(message);
            break;
          case 3:
            labLog.error(message);
            break;
        }
      }
    );

    if (this._wsSettings.getValue(SettingType.syncJupyterLabTheme)) {
      this._evm.registerEventHandler(EventTypeMain.LabUIReady, event => {
        if (event.sender !== this._view.webContents) {
          return;
        }
        this._setJupyterLabTheme(this._wsSettings.getValue(SettingType.theme));
      });
    }

    this._evm.registerEventHandler(
      EventTypeMain.SetTheme,
      async (_event, theme) => {
        if (this._wsSettings.getValue(SettingType.syncJupyterLabTheme)) {
          await this._setJupyterLabTheme(theme);
        }
      }
    );

    this._registerWebAppFrontEndHandlers();
  }

  /**
   * Keep the lab view pinned to the Jupyter server origin. Untrusted notebook
   * content can trigger a top-level navigation (a link without target=_blank,
   * for instance), which would otherwise load an attacker page inside the
   * privileged lab view where the getServerInfo IPC hands out the server URL
   * and auth token. Anything off-origin goes to the system browser instead.
   * Server-initiated cross-origin redirects (remote hub OAuth, say) are not
   * blocked here; the origin check on the IPC itself is the authoritative one.
   */
  private _registerNavigationGuard(): void {
    const isServerOrigin = (url: string): boolean =>
      isSameServerOrigin(url, this._sessionConfig.url?.href);

    this._view.webContents.on('will-navigate', (event, url) => {
      if (!isServerOrigin(url)) {
        event.preventDefault();
        this._openUrlInExternalBrowser(url);
      }
    });

    this._view.webContents.setWindowOpenHandler(({ url }) => {
      if (isServerOrigin(url)) {
        return { action: 'allow' };
      }
      this._openUrlInExternalBrowser(url);
      return { action: 'deny' };
    });
  }

  private _openUrlInExternalBrowser(url: string): void {
    try {
      const { protocol, href } = new URL(url);
      // http/https for ordinary links, mailto for notebook contact links;
      // everything else (javascript:, file:, data:) is left unopened.
      if (
        protocol === 'https:' ||
        protocol === 'http:' ||
        protocol === 'mailto:'
      ) {
        shell.openExternal(href);
      }
    } catch {
      // unparseable target, nothing safe to open
    }
  }

  private async _setJupyterLabTheme(theme: string) {
    const themeName = isDarkTheme(theme)
      ? 'JupyterLab Dark'
      : 'JupyterLab Light';

    await this._view.webContents.executeJavaScript(`
      {
        const lab = window.jupyterapp || window.jupyterlab;
        if (lab) {
          const existingTheme = document.body.dataset?.jpThemeName;
          const newTheme = '${themeName}';
          if (existingTheme !== newTheme) {
            lab.commands.execute('apputils:change-theme', { theme: newTheme });
          }
        }
      }
      0; // response
    `);
  }

  private _registerWebAppFrontEndHandlers() {
    this._view.webContents.on('dom-ready', () => {
      this._view.webContents.executeJavaScript(`
        // disable splash animation
        const style = document.createElement('style');
        style.textContent = '#jupyterlab-splash { display: none !important; }';
        document.head.append(style);

        async function getLab() {
          return new Promise((resolve) => {
            const checkLab = () => {
              return window.jupyterapp || window.jupyterlab;
            };
      
            const lab = checkLab();
            if (lab) {
              resolve(lab);
            }
            let timer = setInterval(() => {
              const lab = checkLab();
              if (lab) {
                clearTimeout(timer);
                resolve(lab);
              }
            }, 200);
          });
        }

        getLab().then((lab) => {
          lab.restored.then(() => {
            window.electronAPI.broadcastLabUIReady();
          });
        });
      `);
    });
  }

  private _view: WebContentsView;
  private _parent: SessionWindow;
  private _sessionConfig: SessionConfig;
  private _jlabBaseUrl: string;
  private _wsSettings: WorkspaceSettings;
  private _labUIReady = false;
  private _isDisposed = false;
  private _uiReadyTimer: NodeJS.Timeout | null = null;
  private _evm = new EventManager();
}

export namespace LabView {
  export interface IOptions {
    isDarkTheme: boolean;
    parent: SessionWindow;
    sessionConfig: SessionConfig;
  }
}
