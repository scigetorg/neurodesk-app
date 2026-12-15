// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import {
  BrowserWindow,
  clipboard,
  Menu,
  MenuItemConstructorOptions
} from 'electron';
import * as path from 'path';
import * as ejs from 'ejs';
import * as fs from 'fs';
import { ThemedView } from '../dialog/themedview';
import { EventTypeRenderer } from '../eventtypes';

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export class ProgressView {
  constructor(options: ProgressView.IOptions) {
    this._view = new ThemedView({
      isDarkTheme: options.isDarkTheme,
      preload: path.join(__dirname, './preload.js')
    });

    this._addContextMenu();

    const progressLogo = fs.readFileSync(
      path.join(__dirname, '../../../app-assets/progress-logo.svg')
    );

    const template = `
      <style>
        .container {
          display: flex;
          height: 100%;
          flex-direction: column;
          font-size: 16px;
        }
        .row {
          display: flex;
          flex-direction: row;
          line-height: 18px;
        }
        .progress-logo-row {
          flex-direction: column;
          align-items: center;
          flex-grow: 1;
          padding-top: 60px;
        }
        .progress-logo {
          height: 100%;
          display: flex;
          flex-direction: row;
          align-items: center;
        }
        .progress-logo svg {
          width: 200px;
          height: 200px;
        }
        .progress-message-row {
          width: 100%;
          flex-grow: 1;
          flex-direction: column;
          align-items: center;
          padding-bottom: 24px;
        }
        #progress-title, #progress-detail {
          width: 80%;
          text-align: center;
          -webkit-user-select: text;
          user-select: text;
        }
        #progress-title {
          margin-bottom: 15px;
          font-weight: bold;
          white-space: pre-line;
        }
        #progress-detail {
          font-size: 14px;
        }
        .error-message {
          text-align: left;
          white-space: pre-wrap;
          word-break: break-word;
          font-family: monospace;
          font-size: 12px;
          line-height: 1.4;
          padding: 10px 12px;
          margin: 8px 0 12px 0;
          border-radius: 4px;
          background: rgba(128, 128, 128, 0.12);
          max-height: 180px;
          overflow-y: auto;
          cursor: text;
          -webkit-user-select: text;
          user-select: text;
        }
        #progress-bar-container {
          width: 60%;
          height: 8px;
          background: #e0e0e0;
          border-radius: 4px;
          margin-top: 12px;
          margin-bottom: 12px;
          overflow: hidden;
          display: none;
        }
        #progress-bar {
          height: 100%;
          background: #4a90d9;
          border-radius: 4px;
          transition: width 0.3s ease;
          width: 0%;
        }
        #child-process-log-wrapper {
          width: 80%;
          display: none;
          flex-direction: column;
          margin-top: 12px;
          border-top: 1px solid #e7e7e7;
          padding-top: 10px;
        }
        .app-ui-dark #child-process-log-wrapper {
          border-top-color: #444444;
        }
        #child-process-log-header {
          display: flex;
          justify-content: space-between;
          align-items: center;
          margin-bottom: 6px;
          font-size: 12px;
          -webkit-user-select: none;
          user-select: none;
        }
        #copy-log-button {
          font-size: 12px;
          padding: 3px 10px;
          border: 1px solid #cccccc;
          border-radius: 4px;
          background: transparent;
          color: inherit;
          cursor: pointer;
        }
        #copy-log-button:hover {
          background: rgba(128, 128, 128, 0.15);
        }
        .app-ui-dark #copy-log-button {
          border-color: #555555;
        }
        #child-process-log {
          width: 100%;
          text-align: left;
          font-family: monospace;
          font-size: 12px;
          line-height: 1.4;
          white-space: pre-wrap;
          word-break: break-word;
          overflow-y: auto;
          max-height: 200px;
          padding: 8px 10px;
          box-sizing: border-box;
          border-radius: 4px;
          background: rgba(128, 128, 128, 0.1);
          cursor: text;
          -webkit-user-select: text;
          user-select: text;
        }
        .message-row {
          padding-bottom: 10px;
        }
      </style>
  
      <div class="container" title="">
        <div class="row progress-logo-row">
          <div id="progress-logo" class="progress-logo animated">${progressLogo}</div>
        </div>
        <div class="row progress-message-row">
          <div id="progress-title"></div>
          <div id="progress-bar-container">
            <div id="progress-bar"></div>
          </div>
          <div id="progress-detail"></div>
          <div id="child-process-log-wrapper">
            <div id="child-process-log-header">
              <span>Output log</span>
              <button type="button" id="copy-log-button" onclick="copyErrorLog(this)">Copy log</button>
            </div>
            <div id="child-process-log"></div>
          </div>
        </div>
      </div>

      <script>
      const progressSvg = document.querySelector('#progress-logo svg');
      const progressTitle = document.getElementById('progress-title');
      const progressBarContainer = document.getElementById('progress-bar-container');
      const progressBar = document.getElementById('progress-bar');
      const progressDetail = document.getElementById('progress-detail');
      const childProcessLogWrapper = document.getElementById('child-process-log-wrapper');
      const childProcessLog = document.getElementById('child-process-log');

      function sendMessageToMain(message, ...args) {
        window.electronAPI.sendMessageToMain(message, ...args);
      }

      function buildCopyableErrorText() {
        const parts = [];
        const titleText = (progressTitle.innerText || '').trim();
        if (titleText) {
          parts.push(titleText);
        }
        const errorEls = progressDetail.querySelectorAll('.error-message');
        if (errorEls.length > 0) {
          errorEls.forEach(el => {
            const text = (el.textContent || '').trim();
            if (text) {
              parts.push(text);
            }
          });
        }
        const logText = (childProcessLog.textContent || '').trim();
        if (logText) {
          parts.push(logText);
        }
        if (parts.length === 0) {
          const detailText = (progressDetail.innerText || '').trim();
          if (detailText) {
            parts.push(detailText);
          }
        }
        return parts.join('\\n\\n');
      }

      function copyErrorLog(triggerEl) {
        const text = buildCopyableErrorText();
        if (!text) {
          return;
        }
        window.electronAPI.copyToClipboard(text);
        if (triggerEl) {
          const originalLabel = triggerEl.dataset.originalLabel || triggerEl.textContent;
          triggerEl.dataset.originalLabel = originalLabel;
          triggerEl.textContent = 'Copied!';
          clearTimeout(triggerEl._copiedTimer);
          triggerEl._copiedTimer = setTimeout(() => {
            triggerEl.textContent = originalLabel;
          }, 2000);
        }
      }

      function showChildProcessLog(detail) {
        if (!detail) {
          return;
        }
        const nearBottom =
          childProcessLog.scrollHeight -
            childProcessLog.scrollTop -
            childProcessLog.clientHeight <
          30;
        childProcessLog.appendChild(document.createTextNode(detail));
        childProcessLogWrapper.style.display = 'flex';
        if (nearBottom) {
          childProcessLog.scrollTop = childProcessLog.scrollHeight;
        }
      }

      function clearChildProcessLog() {
        childProcessLog.textContent = '';
        childProcessLogWrapper.style.display = 'none';
      }

      function showProgress(title, detail, showAnimation) {
        progressTitle.innerHTML = title || '';
        progressDetail.innerHTML = detail || '';

        // Show progress bar when title contains a percentage
        const percentMatch = title && title.match(/(\\d+)%/);
        if (percentMatch) {
          progressBarContainer.style.display = 'block';
          progressBar.style.width = percentMatch[1] + '%';
        } else {
          progressBarContainer.style.display = 'none';
          progressBar.style.width = '0%';
        }

        if (showAnimation) {
          progressSvg.unpauseAnimations();
        } else {
          progressSvg.pauseAnimations();
        }
      }

      window.electronAPI.onGetChildProcressLog((detail) => {
        showChildProcessLog(detail);
      });

      window.electronAPI.onClearChildProcessLog(() => {
        clearChildProcessLog();
      });

      window.electronAPI.onShowProgress((title, detail, showAnimation) => {
        showProgress(title, detail, showAnimation);
      });

      </script>
    `;

    this._pageBody = ejs.render(template, {});
  }

  get view(): ThemedView {
    return this._view;
  }

  load() {
    this._viewReady = new Promise<void>(resolve => {
      this._view.view.webContents.on('dom-ready', () => {
        resolve();
      });
    });

    this._view.loadViewContent(this._pageBody);
  }

  setProgress(title: string, detail: string, showAnimation: boolean) {
    this._viewReady.then(() => {
      this._view.view.webContents.send(
        EventTypeRenderer.ShowProgress,
        title,
        detail,
        showAnimation
      );
    });
  }

  setChildProcessLog(detail: string) {
    console.debug('setChildProcessLog', detail);
    this._viewReady.then(() => {
      this._view.view.webContents.send(
        EventTypeRenderer.ShowChildProcressLog,
        detail
      );
    });
  }

  clearChildProcessLog() {
    this._viewReady.then(() => {
      this._view.view.webContents.send(EventTypeRenderer.ClearChildProcessLog);
    });
  }

  private _addContextMenu(): void {
    this._view.view.webContents.on('context-menu', (_event, params) => {
      const template: MenuItemConstructorOptions[] = [];
      if (params.selectionText) {
        template.push({
          label: 'Copy',
          accelerator: 'CmdOrCtrl+C',
          click: () => {
            clipboard.writeText(params.selectionText);
          }
        });
      }
      template.push({ role: 'selectAll' });
      if (params.linkURL && !params.linkURL.startsWith('javascript:')) {
        template.push({
          label: 'Copy link URL',
          click: () => {
            clipboard.writeText(params.linkURL);
          }
        });
      }
      const window = BrowserWindow.fromWebContents(this._view.view.webContents);
      Menu.buildFromTemplate(template).popup({ window: window || undefined });
    });
  }

  private _view: ThemedView;
  private _viewReady: Promise<void>;
  private _pageBody: string;
}

export namespace ProgressView {
  export interface IOptions {
    isDarkTheme: boolean;
  }
}
