import * as path from 'path';
import * as fs from 'fs';
import { BrowserWindow } from 'electron';
import { getAppAssetsDir, getPreloadPath } from '../appPaths';
import { ThemedWindow } from '../dialog/themedwindow';

export class ConsentDialog {
  constructor(options: ConsentDialog.IOptions) {
    this._window = new ThemedWindow({
      isDarkTheme: options.isDarkTheme,
      title: 'Help Improve Sciget',
      width: 520,
      height: 410,
      resizable: false,
      preload: getPreloadPath('consentdialog')
    });

    this._resolve = options.onResult;

    const logoSrc = fs.readFileSync(path.join(getAppAssetsDir(), 'icon.svg'));

    this._pageBody = `
      <style>
        .consent-container {
          display: flex;
          flex-direction: column;
          padding: 10px;
          gap: 12px;
        }
        .consent-header {
          display: flex;
          align-items: center;
          gap: 12px;
        }
        .consent-header svg {
          width: 48px;
          height: 48px;
          flex-shrink: 0;
        }
        .consent-title {
          font-size: 16px;
          font-weight: 600;
        }
        .consent-body {
          font-size: 13px;
          line-height: 1.5;
        }
        .consent-body ul {
          margin: 6px 0;
          padding-left: 20px;
        }
        .consent-body li {
          margin: 2px 0;
        }
        .consent-note {
          font-size: 12px;
          opacity: 0.7;
          font-style: italic;
        }
        .consent-buttons {
          display: flex;
          justify-content: flex-end;
          gap: 8px;
          margin-top: 4px;
        }
      </style>
      <div class="consent-container">
        <div class="consent-header">
          <div>${logoSrc}</div>
          <div class="consent-title">Help improve Sciget App</div>
        </div>
        <div class="consent-body">
          <p>Would you like to send optional crash reports and usage diagnostics to PostHog? Reports use a pseudonymous device ID and are not linked to your name or account.</p>
          <p><strong>What we collect:</strong></p>
          <ul>
            <li>Categorized errors, sanitized stack traces, and recent diagnostic steps</li>
            <li>OS, architecture, platform, and app version</li>
            <li>Container engine type (Docker/Podman/TinyRange) and CernVM-FS mode</li>
            <li>Selected mini app and whether sessions, views, or updates succeed or fail</li>
          </ul>
          <p><strong>What we exclude:</strong></p>
          <ul>
            <li>Your files, notebooks, research data, and raw application logs</li>
            <li>Personal file/folder paths, server URLs, passwords, tokens, and env values (scrubbed before sending)</li>
          </ul>
        </div>
        <div class="consent-note">
          You can change this anytime in Settings > Privacy.
        </div>
        <div class="consent-buttons">
          <jp-button onclick="handleDecline()">No thanks</jp-button>
          <jp-button appearance="accent" onclick="handleAccept()">Yes, send reports</jp-button>
        </div>
      </div>
      <script>
        function handleAccept() {
          window.electronAPI.setTelemetryConsent('on');
          window.close();
        }
        function handleDecline() {
          window.electronAPI.setTelemetryConsent('off');
          window.close();
        }
      </script>
    `;
  }

  get window(): BrowserWindow {
    return this._window.window;
  }

  load() {
    this._window.window.on('closed', () => {
      this._resolve();
    });
    this._window.loadDialogContent(this._pageBody);
  }

  private _window: ThemedWindow;
  private _pageBody: string;
  private _resolve: () => void;
}

export namespace ConsentDialog {
  export interface IOptions {
    isDarkTheme: boolean;
    onResult: () => void;
  }
}
