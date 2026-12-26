// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { BrowserWindow } from 'electron';
import { getPreloadPath } from '../appPaths';
import { getUiAssetUrl, registerViewHtml } from '../protocol';
import { DarkThemeBGColor, LightThemeBGColor } from '../utils';

export class ThemedWindow {
  constructor(options: ThemedWindow.IOptions) {
    this._isDarkTheme = options.isDarkTheme;
    this._window = new BrowserWindow({
      parent: options.parent,
      modal: options.modal,
      title: options.title,
      width: options.width,
      height: options.height,
      show: false,
      resizable: options.resizable !== false,
      titleBarStyle: 'hidden',
      frame: process.platform === 'darwin',
      backgroundColor: this._isDarkTheme ? DarkThemeBGColor : LightThemeBGColor,
      webPreferences: {
        preload: options.preload || getPreloadPath('dialog')
      }
    });

    // hide the traffic lights
    if (process.platform === 'darwin') {
      this._window.setWindowButtonVisibility(false);
    }
    this._window.setMenuBarVisibility(false);

    this._window.webContents.on('did-finish-load', () => {
      this._window.show();
    });
  }

  get window(): BrowserWindow {
    return this._window;
  }

  loadDialogContent(bodyHtml: string) {
    const toolkitUrl = getUiAssetUrl('toolkit.min.js');
    const titlebarUrl = getUiAssetUrl('dialogtitlebar.js');

    const pageSource = `
      <!DOCTYPE html>
      <html>
        <head>
          <meta charset="utf-8" />
          <style>
          :root {
            --jp-brand-color1: var(--md-blue-700);
            --jp-border-width: 1px;
            --jp-border-color1: var(--md-grey-400);
            --jp-ui-font-size1: 13px;
            --md-grey-400: #78909C;
            --md-blue-700: #1976D2;
          }
          html,
          body {
            height: 100%;
          }
          body {
            margin: 0;
            background: ${LightThemeBGColor};
            color: #000000;
            font-size: var(--type-ramp-base-font-size);
            font-family: var(--body-font);
            -webkit-user-select: none;
            user-select: none;
          }
          body.app-ui-dark {
            background: ${DarkThemeBGColor};
            color: #ffffff;
          }
          .page-container {
            display: flex;
            flex-direction: column;
            height: 100%;
          }
          .jlab-dialog-body {
            visibility: hidden;
            flex-grow: 1;
            padding: 10px;
            overflow-y: auto;
          }
          </style>
          <script type="module">
            import {
              addJupyterLabThemeChangeListener,
              allComponents,
              provideJupyterDesignSystem
            } from '${toolkitUrl}';
            const darkTheme = ${this._isDarkTheme.toString()};
            document.body.dataset.jpThemeLight = !darkTheme;
            document.body.dataset.jpThemeName = 'jlab-desktop-theme';
            provideJupyterDesignSystem().register(allComponents);
            addJupyterLabThemeChangeListener();
          </script>
          <script type="module" src="${titlebarUrl}"></script>
          <script>
            document.addEventListener("DOMContentLoaded", () => {
              const platform = "${process.platform}";
              document.body.dataset.appPlatform = platform;
              document.body.classList.add('app-ui-' + platform);
            });
            window.addEventListener('load', () => {
              document.getElementById('jlab-dialog-body').style.visibility = 'visible';
            });
          </script>
        </head>
        <body class="${this._isDarkTheme ? 'app-ui-dark' : ''}">
          <div class="page-container">
            <jlab-dialog-titlebar id="title-bar" data-title="${
              this._window.title
            }" class="${
      this._isDarkTheme ? 'app-ui-dark' : ''
    }"></jlab-dialog-titlebar>
            <div id="jlab-dialog-body" class="jlab-dialog-body">
            ${bodyHtml}
            </div>
          </div>
        </body>
      </html>
      `;
    const url = registerViewHtml(this._window.webContents, pageSource);
    void this._window.loadURL(url);
  }

  private _isDarkTheme: boolean;
  private _window: BrowserWindow;
}

export namespace ThemedWindow {
  export interface IOptions {
    isDarkTheme: boolean;
    parent?: BrowserWindow;
    modal?: boolean;
    title: string;
    width: number;
    height: number;
    resizable?: boolean;
    preload?: string;
  }
}
