// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { ThemedWindow } from '../dialog/themedwindow';
import { getPreloadPath } from '../appPaths';
import { EventTypeRenderer } from '../eventtypes';
import { IUpdateState } from '../updates/updateMachine';

export class UpdateDialog {
  constructor(options: UpdateDialog.IOptions) {
    this._window = new ThemedWindow({
      isDarkTheme: options.isDarkTheme,
      title: 'Software Update',
      width: 460,
      height: 290,
      resizable: false,
      preload: getPreloadPath('updatedialog')
    });

    const initialStateJson = JSON.stringify(options.initialState).replace(
      /</g,
      '\\u003c'
    );

    this._pageBody = `
      <style>
        .update-container {
          height: 100%;
          display: flex;
          flex-direction: column;
          justify-content: space-between;
          gap: 10px;
          padding: 4px 6px;
          box-sizing: border-box;
        }
        .update-title {
          font-size: 15px;
          font-weight: 600;
          margin-bottom: 4px;
        }
        .update-detail {
          font-size: 13px;
          line-height: 1.45;
        }
        .update-notes {
          display: none;
          max-height: 100px;
          overflow-y: auto;
          padding: 8px;
          border-radius: 4px;
          font-size: 12px;
          white-space: pre-wrap;
          background: rgba(0, 0, 0, 0.05);
          border: 1px solid rgba(0, 0, 0, 0.12);
        }
        .app-ui-dark .update-notes {
          background: rgba(255, 255, 255, 0.06);
          border-color: rgba(255, 255, 255, 0.15);
        }
        .progress-track {
          display: none;
          width: 100%;
          height: 8px;
          border-radius: 4px;
          overflow: hidden;
          background: rgba(128, 128, 128, 0.25);
          margin-top: 6px;
        }
        .progress-fill {
          height: 100%;
          width: 0%;
          background: #1976d2;
          transition: width 0.2s ease;
        }
        .update-actions {
          display: flex;
          justify-content: flex-end;
          align-items: center;
          gap: 8px;
        }
        .update-container a {
          color: #1976d2;
          outline: none;
        }
        .app-ui-dark .update-container a {
          color: #5d96ed;
        }
      </style>
      <div class="update-container">
        <div>
          <div id="update-title" class="update-title"></div>
          <div id="update-detail" class="update-detail"></div>
          <div id="progress-track" class="progress-track">
            <div id="progress-fill" class="progress-fill"></div>
          </div>
        </div>
        <div id="update-notes" class="update-notes"></div>
        <div class="update-actions">
          <jp-button id="btn-releases" style="display: none;" onclick="handleReleasesLink()">Open Releases Page</jp-button>
          <jp-button id="btn-retry" style="display: none;" onclick="handleRetry()">Retry</jp-button>
          <jp-button id="btn-download" appearance="accent" style="display: none;" onclick="handleDownload()">Download Update</jp-button>
          <jp-button id="btn-install" appearance="accent" style="display: none;" onclick="handleInstall()">Restart &amp; Install</jp-button>
          <jp-button id="btn-close" onclick="window.close()">Close</jp-button>
        </div>
      </div>

      <script>
        const titleEl = document.getElementById('update-title');
        const detailEl = document.getElementById('update-detail');
        const notesEl = document.getElementById('update-notes');
        const progressTrack = document.getElementById('progress-track');
        const progressFill = document.getElementById('progress-fill');
        const btnReleases = document.getElementById('btn-releases');
        const btnRetry = document.getElementById('btn-retry');
        const btnDownload = document.getElementById('btn-download');
        const btnInstall = document.getElementById('btn-install');

        function handleReleasesLink() {
          window.electronAPI.launchInstallerDownloadPage();
        }
        function handleRetry() {
          window.electronAPI.checkForUpdates();
        }
        function handleDownload() {
          window.electronAPI.downloadUpdate();
        }
        function handleInstall() {
          btnInstall.disabled = true;
          titleEl.textContent = 'Installing update…';
          detailEl.textContent = 'Stopping active sessions and restarting Sciget App.';
          window.electronAPI.installUpdate();
        }

        function renderState(state) {
          btnReleases.style.display = 'none';
          btnRetry.style.display = 'none';
          btnDownload.style.display = 'none';
          btnInstall.style.display = 'none';
          btnInstall.disabled = false;
          progressTrack.style.display = 'none';

          if (state.releaseNotes) {
            notesEl.textContent = state.releaseNotes;
            notesEl.style.display = 'block';
          } else {
            notesEl.textContent = '';
            notesEl.style.display = 'none';
          }

          switch (state.status) {
            case 'checking':
              titleEl.textContent = 'Checking for updates…';
              detailEl.textContent = 'Current version: v' + state.currentVersion;
              break;
            case 'up-to-date':
              titleEl.textContent = 'Sciget App is up to date';
              detailEl.textContent = 'You are running the latest version (v' + state.currentVersion + ').';
              break;
            case 'available':
              titleEl.textContent = 'Update available: v' + state.availableVersion;
              detailEl.textContent = state.errorMessage
                ? 'Previous download failed: ' + state.errorMessage
                : 'A new version is available (current: v' + state.currentVersion + ').';
              btnDownload.style.display = 'inline-flex';
              btnReleases.style.display = 'inline-flex';
              break;
            case 'manual':
              titleEl.textContent = 'Update available: v' + state.availableVersion;
              detailEl.textContent = 'Download the latest installer from the GitHub Releases page (current: v' + state.currentVersion + ').';
              btnReleases.style.display = 'inline-flex';
              break;
            case 'downloading': {
              const pct = typeof state.downloadPercent === 'number' ? state.downloadPercent : 0;
              titleEl.textContent = 'Downloading update… (' + pct + '%)';
              detailEl.textContent = state.availableVersion
                ? 'Downloading Sciget App v' + state.availableVersion + '…'
                : 'Downloading update…';
              progressTrack.style.display = 'block';
              progressFill.style.width = pct + '%';
              break;
            }
            case 'downloaded':
              titleEl.textContent = 'Update ready to install: v' + state.downloadedVersion;
              detailEl.textContent = state.errorMessage
                ? 'Previous install attempt failed: ' + state.errorMessage
                : 'Restart Sciget App to apply the update. Active containers will be stopped cleanly.';
              btnInstall.style.display = 'inline-flex';
              break;
            case 'error':
              titleEl.textContent = 'Update check failed';
              detailEl.textContent = state.errorMessage || 'An error occurred while checking for updates.';
              btnRetry.style.display = 'inline-flex';
              btnReleases.style.display = 'inline-flex';
              break;
            default:
              titleEl.textContent = 'Software Update';
              detailEl.textContent = 'Current version: v' + state.currentVersion;
              btnRetry.style.display = 'inline-flex';
              break;
          }
        }

        const initialState = ${initialStateJson};
        window.electronAPI.onUpdateStateChanged(renderState);
        renderState(initialState);
        window.electronAPI.getUpdateState().then(latest => {
          if (latest) {
            renderState(latest);
          }
        });
      </script>
    `;
  }

  get window(): ThemedWindow {
    return this._window;
  }

  load() {
    this._window.loadDialogContent(this._pageBody);
  }

  updateState(state: IUpdateState) {
    if (!this._window.window.isDestroyed()) {
      this._window.window.webContents.send(
        EventTypeRenderer.UpdateStateChanged,
        state
      );
    }
  }

  private _window: ThemedWindow;
  private _pageBody: string;
}

export namespace UpdateDialog {
  export interface IOptions {
    isDarkTheme: boolean;
    initialState: IUpdateState;
  }
}
