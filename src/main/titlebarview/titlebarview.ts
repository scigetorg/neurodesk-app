// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { WebContentsView } from 'electron';
import * as fs from 'fs';
import * as ejs from 'ejs';
import { getPreloadPath, getTitlebarHtmlPath } from '../appPaths';
import { registerViewHtml } from '../protocol';
import { DarkThemeBGColor, LightThemeBGColor } from '../utils';
import { EventTypeRenderer } from '../eventtypes';

export class TitleBarView {
  constructor(options: TitleBarView.IOptions) {
    this._isDarkTheme = options.isDarkTheme;
    this._view = new WebContentsView({
      webPreferences: {
        preload: getPreloadPath('titlebarview'),
        devTools: process.env.NODE_ENV === 'development'
      }
    });

    this._view.setBackgroundColor(
      this._isDarkTheme ? DarkThemeBGColor : LightThemeBGColor
    );

    // prevent Ctrl +/- zoom
    this._view.webContents.on('before-input-event', (event, input) => {
      if (input.control && ['+', '-'].includes(input.key)) {
        event.preventDefault();
      }
    });
  }

  get view(): WebContentsView {
    return this._view;
  }

  setTitle(title: string) {
    this._view.webContents.send(EventTypeRenderer.SetTitle, title);
  }

  activate() {
    this._view.webContents.send(EventTypeRenderer.SetActive, true);
  }

  deactivate() {
    this._view.webContents.send(EventTypeRenderer.SetActive, false);
  }

  load() {
    let pageSource = fs.readFileSync(getTitlebarHtmlPath()).toString();
    pageSource = ejs.render(pageSource, {
      isDarkTheme: this._isDarkTheme,
      platform: process.platform
    });

    const url = registerViewHtml(this._view.webContents, pageSource);
    void this._view.webContents.loadURL(url);
  }

  showServerStatus(show: boolean) {
    this._view.webContents.send(EventTypeRenderer.ShowServerStatus, show);
  }

  private _view: WebContentsView;
  private _isDarkTheme: boolean;
}

export namespace TitleBarView {
  export interface IOptions {
    isDarkTheme: boolean;
  }
}
