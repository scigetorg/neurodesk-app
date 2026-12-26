// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { WebContentsView } from 'electron';
import { getPreloadPath } from '../appPaths';
import { getUiAssetUrl, registerViewHtml } from '../protocol';
import { DarkThemeBGColor, LightThemeBGColor } from '../utils';

export class ThemedView {
  constructor(options: ThemedView.IOptions) {
    this._isDarkTheme = options.isDarkTheme;
    this._view = new WebContentsView({
      webPreferences: {
        preload: options.preload || getPreloadPath('dialog')
      }
    });
    this._view.setBackgroundColor(
      this._isDarkTheme ? DarkThemeBGColor : LightThemeBGColor
    );
  }

  get view(): WebContentsView {
    return this._view;
  }

  loadViewContent(bodyHtml: string) {
    const platform = process.platform;
    const toolkitUrl = getUiAssetUrl('toolkit.min.js');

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
            visibility: hidden;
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
            flex-grow: 1;
            padding: 5px;
            overflow-y: auto;
          }
          a {
            color: #505050;
            outline: none;
            text-decoration: none;
          }
          a:hover {
            color: #111111;
          }
          .app-ui-dark a {
            color: #5d96ed;
          }
          .app-ui-dark a:hover {
            color: #85a1cb;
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
          <script>
            document.addEventListener("DOMContentLoaded", () => {
              document.body.dataset.appPlatform = '${platform}';
              document.body.classList.add('app-ui-' + '${platform}');
            });

            window.addEventListener('load', () => {
              document.body.style.visibility = 'visible';
            });
          </script>
        </head>
        <body class="${this._isDarkTheme ? 'app-ui-dark' : ''}">
          <div class="page-container">
            <div class="jlab-dialog-body">
            ${bodyHtml}
            </div>
          </div>
        </body>
      </html>
      `;
    const url = registerViewHtml(this._view.webContents, pageSource);
    void this._view.webContents.loadURL(url);
  }

  private _isDarkTheme: boolean;
  private _view: WebContentsView;
}

export namespace ThemedView {
  export interface IOptions {
    isDarkTheme: boolean;
    preload?: string;
  }
}
