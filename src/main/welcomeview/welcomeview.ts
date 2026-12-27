// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import { WebContentsView } from 'electron';
import { DarkThemeBGColor, LightThemeBGColor } from '../utils';
import * as path from 'path';
import * as fs from 'fs';
import { getAppAssetsDir, getPreloadPath } from '../appPaths';
import { registerViewHtml } from '../protocol';
import { EventTypeRenderer } from '../eventtypes';
import { getContainerCatalog } from '../config/catalogInstance';
import { IMiniApp, toInlineScriptJson, toMiniApps } from './miniapps';
import { DONATE_URL, isSurveyActive, SURVEY_URL } from './supportBanner';

function catalogMiniApps(): IMiniApp[] {
  const catalog = getContainerCatalog();
  return toMiniApps(
    catalog.getIds().map(id => ({ id, entry: catalog.getEntry(id) }))
  );
}

export class WelcomeView {
  constructor(options: WelcomeView.IOptions) {
    this._isDarkTheme = options.isDarkTheme;
    this._view = new WebContentsView({
      webPreferences: {
        preload: getPreloadPath('welcomeview'),
        devTools: process.env.NODE_ENV === 'development'
      }
    });

    this._view.setBackgroundColor(
      this._isDarkTheme ? DarkThemeBGColor : LightThemeBGColor
    );

    const scigetLogo = fs.readFileSync(
      path.join(getAppAssetsDir(), 'sciget.svg')
    );

    // The catalog as it is now (cache or bundled); load() pushes the
    // refreshed one when the network fetch completes.
    this._miniApps = catalogMiniApps();
    const miniAppsJson = toInlineScriptJson(this._miniApps);
    const supportBannerDismissed = Boolean(options.supportBannerDismissed);
    const surveyActive = isSurveyActive(options.now);
    const supportBannerConfigJson = toInlineScriptJson({
      donateUrl: DONATE_URL,
      surveyUrl: SURVEY_URL,
      surveyActive,
      dismissed: supportBannerDismissed
    });

    this._pageSource = `
      <!DOCTYPE html>
      <html>
        <head>
          <meta charset="utf-8" />
          <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=0">
          <title>Welcome</title>
          <style>
            * {
              margin: 0;
              padding: 0;
              box-sizing: border-box;
            }

            body {
              background: ${LightThemeBGColor};
              color: #000000;
              margin: 0;
              overflow-x: hidden;
              overflow-y: auto;
              font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica,
                Arial, sans-serif, 'Apple Color Emoji', 'Segoe UI Emoji',
                'Segoe UI Symbol';
              font-size: 13px;
              -webkit-user-select: none;
              user-select: none;
              min-height: 100vh;
              padding: 20px;
            }

            body.app-ui-dark {
              background: ${DarkThemeBGColor};
              color: #ffffff;
            }

            .container {
                max-width: 1200px;
                margin: 0 auto;
            }

            .header {
                text-align: center;
                margin-bottom: 40px;
                color: #1f2937;
            }

            .app-ui-dark .header {
                color: #e5e7eb;
            }

            .header h1 {
                font-size: 2.5rem;
                margin-bottom: 10px;
                font-weight: 700;
            }

            .header p {
                font-size: 1.1rem;
                opacity: 0.9;
            }

            .apps-grid {
              display: grid;
              grid-template-columns: repeat(auto-fill, minmax(320px, 1fr));
              gap: 24px;
              margin-bottom: 40px;
          }

          .app-card {
              display: flex;
              flex-direction: column;
              background: white;
              border-radius: 4px;
              padding: 24px;
              box-shadow: 0 10px 30px rgba(0, 0, 0, 0.1);
              transition: all 0.3s ease;
              position: relative;
          }

          .app-ui-dark .app-card {
              background: #4f4f4f;
              box-shadow: 0 10px 30px rgba(0, 0, 0, 0.3);
          }

          .app-card:hover {
              box-shadow: 0 20px 40px rgba(0, 0, 0, 0.15);
          }

          .app-ui-dark .app-card:hover {
              box-shadow: 0 20px 40px rgba(66, 66, 66, 0.4);
          }

          .app-card-header {
              display: flex;
              align-items: flex-start;
              justify-content: space-between;
              gap: 8px;
          }

          .fav-btn {
              background: none;
              border: none;
              cursor: pointer;
              font-size: 1.3rem;
              line-height: 1;
              padding: 2px;
              color: #cbd5e0;
              transition: color 0.2s ease, transform 0.2s ease;
              flex-shrink: 0;
          }

          .fav-btn:hover {
              transform: scale(1.2);
          }

          .fav-btn.favorited {
              color: #d97706;
          }

          .app-title {
              font-size: 1.4rem;
              font-weight: 600;
              margin-bottom: 8px;
              color: #2d3748;
          }

          .app-ui-dark .app-title {
              color: #e2e8f0;
          }

          .app-description {
              color: #718096;
              margin-bottom: 16px;
              line-height: 1.5;
          }

          .app-ui-dark .app-description {
              color: #a0aec0;
          }

          .app-logo-row {
            display: flex;
            align-items: center;
            justify-content: center;
            column-gap: 10px;
          }
          
          .app-logo {
            font-size: 30px;
          }

          .sciget-logo svg {
            height: 120px;
          }

          .sciget-logo {
            color: #0c0e0a;
          }

          .app-ui-dark .sciget-logo {
            color: #ffffff;
          }

          .announcement-card {
            border-top: 4px solid #d97706;
          }

          .app-ui-dark .announcement-card {
            border-top-color: #ffd0a3;
          }

          .announcement-header {
            display: flex;
            align-items: center;
            gap: 12px;
            margin-bottom: 16px;
          }

          .announcement-heading .app-title {
            margin-bottom: 0;
          }

          .announcement-label {
            display: inline-block;
            margin-bottom: 4px;
            color: #4f7d23;
            font-size: 0.72rem;
            font-weight: 700;
            letter-spacing: 0.08em;
            text-transform: uppercase;
          }

          .app-ui-dark .announcement-label {
            color: #c8e6a6;
          }

          .launch-buttons {
              display: flex;
              gap: 12px;
              margin-top: auto;
          }

          .launch-btn {
              flex: 1;
              padding: 12px 16px;
              border: none;
              border-radius: 4px;
              font-weight: 600;
              cursor: pointer;
              transition: all 0.2s ease;
              font-size: 0.9rem;
              position: relative;
              overflow: hidden;
            }

            .launch-btn:disabled {
                opacity: 0.5;
                cursor: not-allowed;
            }

            .remote-btn {
                background:rgb(201, 201, 201);
                color: black;
            }

            .remote-btn:hover:not(:disabled) {
                background:rgb(103, 102, 102);
                color: white;
            }

            .local-btn {
                background: #d97706;
                color: white;
            }

            .local-btn:hover:not(:disabled) {
                background: #ffd0a3;
            }

            .launch-btn.loading {
                pointer-events: none;
            }

            .launch-btn.loading::after {
                content: '';
                position: absolute;
                top: 50%;
                left: 50%;
                width: 16px;
                height: 16px;
                margin: -8px 0 0 -8px;
                border: 2px solid transparent;
                border-top: 2px solid currentColor;
                border-radius: 50%;
                animation: spin 1s linear infinite;
            }

            @keyframes spin {
                0% { transform: rotate(0deg); }
                100% { transform: rotate(360deg); }
            }

            /* Split button */
            .split-btn-wrapper {
                flex: 1;
                display: flex;
                position: relative;
            }

            .split-btn-main {
                flex: 1;
                padding: 12px 16px;
                border: none;
                border-radius: 4px 0 0 4px;
                font-weight: 600;
                cursor: pointer;
                transition: all 0.2s ease;
                font-size: 0.9rem;
                background: #ffd0a3;
                color: black;
            }

            .split-btn-main:hover {
                background: #d97706;
                color: white;
            }

            .split-btn-arrow {
                padding: 12px 10px;
                border: none;
                border-left: 1px solid rgba(0, 0, 0, 0.15);
                border-radius: 0 4px 4px 0;
                font-size: 0.7rem;
                cursor: pointer;
                transition: all 0.2s ease;
                background: #ffd0a3;
                color: black;
            }

            .split-btn-arrow:hover {
                background: #d97706;
                color: white;
            }

            .version-dropdown {
                display: none;
                position: absolute;
                top: 100%;
                left: 0;
                right: 0;
                margin-top: 4px;
                background: white;
                border-radius: 4px;
                box-shadow: 0 8px 25px rgba(0, 0, 0, 0.15);
                z-index: 100;
                max-height: 250px;
                overflow-y: auto;
            }

            .app-ui-dark .version-dropdown {
                background: #2d2d2d;
                box-shadow: 0 8px 25px rgba(0, 0, 0, 0.4);
            }

            .version-dropdown.open {
                display: block;
            }

            .version-dropdown-item {
                padding: 8px 14px;
                cursor: pointer;
                font-size: 0.85rem;
                color: #2d3748;
                transition: background 0.15s;
            }

            .app-ui-dark .version-dropdown-item {
                color: #e2e8f0;
            }

            .version-dropdown-item:first-child {
                border-radius: 4px 4px 0 0;
            }

            .version-dropdown-item:hover {
                background: rgba(66, 153, 225, 0.1);
            }

            .version-dropdown-item.latest-tag {
                font-weight: 600;
            }

            .version-dropdown-loading {
                padding: 12px 14px;
                font-size: 0.85rem;
                color: #718096;
                text-align: center;
            }

            .version-dropdown-custom {
                padding: 8px 10px;
                border-top: 1px solid rgba(0, 0, 0, 0.1);
            }

            .app-ui-dark .version-dropdown-custom {
                border-top-color: rgba(255, 255, 255, 0.1);
            }

            .version-dropdown-custom input {
                width: 100%;
                padding: 6px 10px;
                border: 1px solid #cbd5e0;
                border-radius: 4px;
                font-size: 0.85rem;
                background: transparent;
                color: inherit;
                box-sizing: border-box;
            }

            .app-ui-dark .version-dropdown-custom input {
                border-color: #4a5568;
            }

            .version-dropdown-custom input::placeholder {
                color: #a0aec0;
            }

            .version-dropdown-custom input:focus {
                outline: none;
                border-color: #4299e1;
            }

            @media (max-width: 768px) {
                .apps-grid {
                    grid-template-columns: 1fr;
                }

                .header h1 {
                    font-size: 2rem;
                }

                .launch-buttons {
                    flex-direction: column;
                }
            }

            .search-container {
                position: relative;
                max-width: 500px;
                margin: 0 auto 24px auto;
            }

            .search-input {
                width: 100%;
                padding: 16px 50px 16px 20px;
                border: none;
                border-radius: 4px;
                background: rgba(255, 255, 255, 0.95);
                backdrop-filter: blur(10px);
                font-size: 1rem;
                color: #2d3748;
                box-shadow: 0 8px 25px rgba(0, 0, 0, 0.1);
                transition: all 0.3s ease;
            }

            .app-ui-dark .search-input {
                background: rgba(81, 81, 81, 0.95);
                color: #e2e8f0;
                box-shadow: 0 8px 25px rgba(0, 0, 0, 0.3);
            }

            .search-input:focus {
                outline: none;
                background: white;
                box-shadow: 0 12px 35px rgba(0, 0, 0, 0.15);
            }

            .app-ui-dark .search-input:focus {
                background: #2d2d2d;
                box-shadow: 0 12px 35px rgba(0, 0, 0, 0.4);
            }

            .search-input::placeholder {
                color: #a0aec0;
            }

            .search-icon {
                position: absolute;
                right: 16px;
                top: 50%;
                transform: translateY(-50%);
                font-size: 18px;
                color: #a0aec0;
                pointer-events: none;
            }

            #notification-panel {
              position: sticky;
              bottom: 0;
              display: none;
              height: 50px;
              padding: 0 20px;
              background: inherit;
              border-top: 1px solid #585858;
              align-items: center;
            }
            #notification-panel-message {
              flex-grow: 1;
              display: flex;
              align-items: center;
            }
            #notification-panel-message a {
              margin: 0 4px;
            }
            #notification-panel .close-button {
              width: 20px;
              height: 20px;
              fill: #555555;
              cursor: pointer;
            }
            .app-ui-dark #notification-panel .close-button {
              fill: #bcbcbc;
            }
            #support-banner {
              background: #f8fafc;
              border: 1px solid #e2e8f0;
              border-left: 3px solid #d97706;
              border-radius: 4px;
              padding: 10px 14px;
              margin: 0 auto 24px auto;
            }
            .app-ui-dark #support-banner {
              background: #2d2d2d;
              border-color: #444444;
              border-left-color: #ffd0a3;
            }
            #support-banner[hidden],
            #support-feedback-details[hidden],
            #support-footer[hidden],
            #support-feedback-btn[hidden],
            #support-footer-sep[hidden],
            #support-footer-feedback[hidden] {
              display: none;
            }
            .support-banner-row {
              display: flex;
              align-items: center;
              justify-content: space-between;
              gap: 12px;
              flex-wrap: wrap;
            }
            .support-banner-copy {
              display: flex;
              align-items: baseline;
              gap: 8px;
              flex-wrap: wrap;
              min-width: 0;
              flex: 1;
            }
            .support-banner-title {
              font-weight: 600;
              font-size: 0.85rem;
              color: #2d3748;
              white-space: nowrap;
            }
            .app-ui-dark .support-banner-title {
              color: #e2e8f0;
            }
            .support-banner-desc {
              font-size: 0.8rem;
              color: #4a5568;
              line-height: 1.4;
            }
            .app-ui-dark .support-banner-desc {
              color: #cbd5e0;
            }
            .support-banner-actions {
              display: flex;
              align-items: center;
              gap: 8px;
              flex-shrink: 0;
            }
            .support-btn {
              padding: 5px 12px;
              border-radius: 4px;
              font-weight: 600;
              font-size: 0.78rem;
              cursor: pointer;
              transition: background 0.15s ease, border-color 0.15s ease, color 0.15s ease;
              white-space: nowrap;
            }
            .support-btn-primary {
              background: #ffd0a3;
              color: #1a202c;
              border: 1px solid transparent;
            }
            .support-btn-primary:hover {
              background: #d97706;
              color: #ffffff;
            }
            .support-btn-secondary {
              background: transparent;
              color: #2d3748;
              border: 1px solid #cbd5e0;
            }
            .support-btn-secondary:hover {
              background: #edf2f7;
              border-color: #a0aec0;
            }
            .app-ui-dark .support-btn-secondary {
              color: #e2e8f0;
              border-color: #666666;
            }
            .app-ui-dark .support-btn-secondary:hover {
              background: #3d3d3d;
              border-color: #888888;
            }
            .support-banner-close {
              display: inline-flex;
              align-items: center;
              justify-content: center;
              background: none;
              border: none;
              padding: 4px;
              cursor: pointer;
              border-radius: 4px;
              color: #a0aec0;
              transition: color 0.15s ease;
            }
            .support-banner-close svg {
              width: 15px;
              height: 15px;
              fill: currentColor;
            }
            .support-banner-close:hover {
              color: #4a5568;
            }
            .app-ui-dark .support-banner-close:hover {
              color: #e2e8f0;
            }
            #support-feedback-details {
              margin-top: 10px;
              padding-top: 10px;
              border-top: 1px solid #e2e8f0;
            }
            .app-ui-dark #support-feedback-details {
              border-top-color: #444444;
            }
            .support-feedback-text {
              font-size: 0.78rem;
              color: #4a5568;
              line-height: 1.45;
              margin-bottom: 6px;
            }
            .support-feedback-note {
              font-size: 0.72rem;
              color: #718096;
              line-height: 1.45;
              margin-bottom: 10px;
            }
            .app-ui-dark .support-feedback-text {
              color: #cbd5e0;
            }
            .app-ui-dark .support-feedback-note {
              color: #a0aec0;
            }
            .support-feedback-actions {
              display: flex;
              align-items: center;
              gap: 8px;
            }
            #support-footer {
              display: flex;
              align-items: center;
              justify-content: center;
              gap: 8px;
              padding: 4px 0 16px 0;
              font-size: 0.78rem;
              color: #718096;
            }
            .app-ui-dark #support-footer {
              color: #a0aec0;
            }
            .support-footer-link {
              background: none;
              border: none;
              padding: 0;
              font: inherit;
              color: inherit;
              text-decoration: underline;
              text-underline-offset: 2px;
              cursor: pointer;
            }
            .support-footer-link:hover {
              color: #d97706;
            }
            .app-ui-dark .support-footer-link:hover {
              color: #ffd0a3;
            }
          </style>
          <script>
            document.addEventListener("DOMContentLoaded", () => {
              const platform = "${process.platform}";
              document.body.dataset.appPlatform = platform;
              document.body.classList.add('app-ui-' + platform);
            });
          </script>
        </head>

        <body class="${this._isDarkTheme ? 'app-ui-dark' : ''} title="">
          <svg class="symbol" style="display: none;">
          <defs>
            <symbol id="circle-xmark" viewBox="0 0 512 512">
              <!--! Font Awesome Pro 6.2.1 by @fontawesome - https://fontawesome.com License - https://fontawesome.com/license (Commercial License) Copyright 2022 Fonticons, Inc. --><path d="M256 512c141.4 0 256-114.6 256-256S397.4 0 256 0S0 114.6 0 256S114.6 512 256 512zM175 175c9.4-9.4 24.6-9.4 33.9 0l47 47 47-47c9.4-9.4 24.6-9.4 33.9 0s9.4 24.6 0 33.9l-47 47 47 47c9.4 9.4 9.4 24.6 0 33.9s-24.6 9.4-33.9 0l-47-47-47 47c-9.4 9.4-24.6 9.4-33.9 0s-9.4-24.6 0-33.9l47-47-47-47c-9.4-9.4-9.4-24.6 0-33.9z"/>
            </symbol>
            <symbol id="triangle-exclamation" viewBox="0 0 512 512">
              <!--! Font Awesome Pro 6.2.1 by @fontawesome - https://fontawesome.com License - https://fontawesome.com/license (Commercial License) Copyright 2022 Fonticons, Inc. --><path d="M256 32c14.2 0 27.3 7.5 34.5 19.8l216 368c7.3 12.4 7.3 27.7 .2 40.1S486.3 480 472 480H40c-14.3 0-27.6-7.7-34.7-20.1s-7-27.8 .2-40.1l216-368C228.7 39.5 241.8 32 256 32zm0 128c-13.3 0-24 10.7-24 24V296c0 13.3 10.7 24 24 24s24-10.7 24-24V184c0-13.3-10.7-24-24-24zm32 224c0-17.7-14.3-32-32-32s-32 14.3-32 32s14.3 32 32 32s32-14.3 32-32z"/></svg>
            </symbol>
          </defs>
          </svg>
          <div class="container">
            <div class="row app-logo-row">
              <div class="app-logo">
                <div class="sciget-logo">
                    ${scigetLogo}
                </div>
              </div>
            </div>

              <div class="search-container">
                  <input type="text" id="searchInput" placeholder="Search apps..." class="search-input">
                  <div class="search-icon">&#128269;</div>
              </div>

              <aside id="support-banner" aria-label="Support Sciget"${
                supportBannerDismissed ? ' hidden' : ''
              }>
                <div class="support-banner-row">
                  <div class="support-banner-copy">
                    <span class="support-banner-title">Support us</span>
                    <span class="support-banner-desc">Sciget is free, open research infrastructure. Help keep it sustainable.</span>
                  </div>
                  <div class="support-banner-actions">
                    <button type="button" id="support-donate-btn" class="support-btn support-btn-primary">Donate</button>
                    <button type="button" id="support-feedback-btn" class="support-btn support-btn-secondary" aria-expanded="false" aria-controls="support-feedback-details"${
                      surveyActive ? '' : ' hidden'
                    }>Provide feedback</button>
                    <button type="button" id="support-banner-close" class="support-banner-close" title="Dismiss" aria-label="Dismiss support banner">
                      <svg viewBox="0 0 512 512" aria-hidden="true">
                        <use href="#circle-xmark" />
                      </svg>
                    </button>
                  </div>
                </div>
                <div id="support-feedback-details" hidden>
                  <p class="support-feedback-text">The Neurodesk team is conducting a voluntary online survey lasting approximately 15 minutes, or up to 25 minutes if you use more than one of the platforms, about experiences with Neurodesk, NeurodeskEDU and/or Sciget, priorities for future features, and views about possible future collection of platform usage data.</p>
                  <p class="support-feedback-note">The research survey does not collect usage logs. Most questions use rating scales or multiple-choice responses. No compensation is offered, and taking part will not affect your access or support. Read the study information and decide whether to participate in the survey.</p>
                  <div class="support-feedback-actions">
                    <button type="button" id="support-survey-btn" class="support-btn support-btn-primary">Open survey</button>
                  </div>
                </div>
              </aside>

              <div class="apps-grid" id="appsGrid">
                  <!-- Apps will be dynamically generated here -->
              </div>

              <footer id="support-footer" aria-label="Support Sciget"${
                supportBannerDismissed ? '' : ' hidden'
              }>
                <span>Support us:</span>
                <button type="button" id="support-footer-donate" class="support-footer-link">Donate</button>
                <span id="support-footer-sep" class="support-footer-sep" aria-hidden="true"${
                  surveyActive ? '' : ' hidden'
                }>&middot;</span>
                <button type="button" id="support-footer-feedback" class="support-footer-link"${
                  surveyActive ? '' : ' hidden'
                }>Provide feedback</button>
              </footer>
          </div>
          <div id="notification-panel">
            <div id="notification-panel-message">
            </div>
            <div id="notification-panel-close" title="Close" onclick="closeNotificationPanel(event)">
              <svg class="close-button" version="2.0">
                <use href="#circle-xmark" />
              </svg>
            </div>
          </div>

          <script>

          const notificationPanel = document.getElementById('notification-panel');
          const notificationPanelMessage = document.getElementById('notification-panel-message');
          const notificationPanelCloseButton = document.getElementById('notification-panel-close');

          // Container catalog entries; replaced by onSetMiniApps after a refresh.
          let miniApps = ${miniAppsJson};
          let favoriteIds = new Set();

          // Load favorites from main process
          window.electronAPI.getFavorites().then(ids => {
            favoriteIds = new Set(ids);
            renderApps(filterApps(searchInput.value));
          });

          // Function to filter apps based on search term
          function filterApps(searchTerm) {
            if (!searchTerm.trim()) {
                return miniApps;
            }

            const term = searchTerm.toLowerCase();
            return miniApps.filter(app =>
                app.title.toLowerCase().includes(term) ||
                app.description.toLowerCase().includes(term)
            );
          }

          function el(tag, className, text) {
            const node = document.createElement(tag);
            if (className) node.className = className;
            if (text !== undefined) node.textContent = text;
            return node;
          }

          // Cards are built with DOM calls, never HTML strings: titles,
          // descriptions and URLs come from the remotely hosted catalog.
          function createAppCard(app) {
              const card = el('div', 'app-card');
              // Catalog ID as element id: the E2E selector finds cards by it.
              card.id = app.id;

              const header = el('div', 'app-card-header');
              header.append(el('h3', 'app-title', app.title));

              const favBtn = el('button', 'fav-btn');
              const isFav = favoriteIds.has(app.id);
              favBtn.textContent = isFav ? '\\u2605' : '\\u2606';
              if (isFav) favBtn.classList.add('favorited');
              favBtn.title = isFav ? 'Remove from favorites' : 'Add to favorites';
              favBtn.addEventListener('click', async (e) => {
                e.stopPropagation();
                const updated = await window.electronAPI.toggleFavorite(app.id);
                favoriteIds = new Set(updated);
                renderApps(filterApps(searchInput.value));
              });
              header.append(favBtn);

              card.append(
                  header,
                  el('p', 'app-description', app.description)
              );
              const buttons = el('div', 'launch-buttons');
              buttons.append(createLocalButton(app));
              if (app.remoteUrl && app.remoteUrl.length > 0) {
                  const remote = el('button', 'launch-btn remote-btn', 'Launch Remote');
                  remote.addEventListener('click', () => handleNewRemoteSessionClick(app));
                  buttons.append(remote);
              }
              card.append(buttons);
              return card;
          }

          function createLocalButton(app) {
              const wrapper = el('div', 'split-btn-wrapper');
              const main = el('button', 'split-btn-main', 'Launch Local');
              const arrow = el('button', 'split-btn-arrow', '\\u25BC');
              const dropdown = el('div', 'version-dropdown');
              main.addEventListener('click', () => launchLatestVersion(app, main));
              arrow.addEventListener('click', event => toggleVersionDropdown(event, app, dropdown));
              wrapper.append(main, arrow, dropdown);
              return wrapper;
          }

          // Function to render all apps (updated to handle filtering)
          function renderApps(filteredApps = miniApps) {
              const appsGrid = document.getElementById('appsGrid');
              const searchTerm = document.getElementById('searchInput').value.trim().toLowerCase();
              const announcementText = 'coming next sciget next version neurodesk app scientific work';
              const showAnnouncement = !searchTerm || announcementText.includes(searchTerm);

              if (filteredApps.length === 0 && !showAnnouncement) {
                  appsGrid.innerHTML = \`
                      <div style="grid-column: 1 / -1; text-align: center; padding: 40px;">
                          <h3 style="margin-bottom: 8px;">No apps found</h3>
                          <p style="opacity: 0.8;">Try adjusting your search terms</p>
                      </div>
                  \`;
                  return;
              }


              const sorted = [...filteredApps].sort((a, b) => {
                const aFav = favoriteIds.has(a.id) ? 0 : 1;
                const bFav = favoriteIds.has(b.id) ? 0 : 1;
                return aFav - bFav;
              });
              appsGrid.replaceChildren(...sorted.map(createAppCard));
              // Static markup from the bundled page, not catalog data.
              appsGrid.insertAdjacentHTML('beforeend', announcementHTML);
          }

          // Add search functionality
          const searchInput = document.getElementById('searchInput');
          searchInput.addEventListener('input', (e) => {
              const searchTerm = e.target.value;
              const filteredApps = filterApps(searchTerm);
              renderApps(filteredApps);
          });

          window.electronAPI.onSetMiniApps(list => {
              miniApps = list;
              renderApps(filterApps(searchInput.value));
          });

          // Initialize the app
          document.addEventListener('DOMContentLoaded', () => {
              renderApps();
          });

          document.addEventListener('dragover', (event) => {
            event.preventDefault();
            event.stopPropagation();
          });

          document.addEventListener('drop', (event) => {
            event.preventDefault();
            event.stopPropagation();

            window.electronAPI.openDroppedFiles([...event.dataTransfer.files]);
          });

          function handleNewSessionClick(app, imageVersion) {
            window.electronAPI.newSession('notebook', app.id, undefined, imageVersion || undefined, app.telemetryId);
          }

          async function launchLatestVersion(app, button) {
            button.disabled = true;
            button.textContent = 'Checking latest version...';

            try {
              const versions = await window.electronAPI.fetchReleases(
                app.releaseHistoryUrl,
                app.defaultVersion
              );
              handleNewSessionClick(app, versions[0] || app.defaultVersion);
            } catch (err) {
              console.error('Failed to load release history:', err);
              handleNewSessionClick(app, app.defaultVersion);
            } finally {
              button.disabled = false;
              button.textContent = 'Launch Local';
            }
          }

          function handleNewRemoteSessionClick(app) {
            window.electronAPI.newSession('remote', undefined, app.remoteUrl, undefined, app.telemetryId);
          }

          function closeDropdowns() {
            document.querySelectorAll('.version-dropdown.open').forEach(dd => {
              dd.classList.remove('open');
            });
          }

          // Close any open dropdown when clicking outside
          document.addEventListener('click', (e) => {
            document.querySelectorAll('.version-dropdown.open').forEach(dd => {
              if (!dd.parentElement.contains(e.target)) {
                dd.classList.remove('open');
              }
            });
          });

          async function toggleVersionDropdown(event, app, dropdown) {
            event.stopPropagation();

            if (dropdown.classList.contains('open')) {
              dropdown.classList.remove('open');
              return;
            }
            closeDropdowns();
            dropdown.classList.add('open');

            if (dropdown.dataset.loaded === 'true') {
              return;
            }
            dropdown.replaceChildren(el('div', 'version-dropdown-loading', 'Loading versions...'));
            try {
              const versions = await window.electronAPI.fetchReleases(
                app.releaseHistoryUrl,
                app.defaultVersion
              );
              renderDropdownItems(dropdown, versions, app);
              dropdown.dataset.loaded = 'true';
            } catch (err) {
              dropdown.replaceChildren(el('div', 'version-dropdown-loading', 'Failed to load versions'));
            }
          }

          function renderDropdownItems(dropdown, versions, app) {
            const items = versions.map((version, i) => {
              const item = el(
                'div',
                i === 0 ? 'version-dropdown-item latest-tag' : 'version-dropdown-item',
                i === 0 ? version + ' (Latest)' : version
              );
              item.addEventListener('click', () => {
                closeDropdowns();
                handleNewSessionClick(app, version);
              });
              return item;
            });

            // Custom tag input
            const custom = el('div', 'version-dropdown-custom');
            const input = el('input');
            input.type = 'text';
            input.placeholder = 'Custom tag (e.g. pre-release)';
            input.addEventListener('keydown', event => {
              if (event.key !== 'Enter') return;
              const tag = input.value.trim();
              if (tag) {
                closeDropdowns();
                handleNewSessionClick(app, tag);
              }
            });
            custom.append(input);

            dropdown.replaceChildren(...items, custom);
          }

          function sendMessageToMain(message, ...args) {
            window.electronAPI.sendMessageToMain(message, ...args);
          }

          function showNotificationPanel(message, closable) {
            notificationPanelMessage.innerHTML = message;
            notificationPanel.style.display = "flex";
            notificationPanelCloseButton.style.display = closable ? 'block' : 'none';
          }

          function closeNotificationPanel() {
            notificationPanel.style.display = "none";
          }

          window.electronAPI.onSetNotificationMessage((message, closable) => {
            showNotificationPanel(message, closable);
          });

          const supportBannerConfig = ${supportBannerConfigJson};

          function initSupportBanner() {
            const banner = document.getElementById('support-banner');
            const footer = document.getElementById('support-footer');
            const donateBtn = document.getElementById('support-donate-btn');
            const feedbackBtn = document.getElementById('support-feedback-btn');
            const closeBtn = document.getElementById('support-banner-close');
            const feedbackDetails = document.getElementById('support-feedback-details');
            const surveyBtn = document.getElementById('support-survey-btn');
            const footerDonate = document.getElementById('support-footer-donate');
            const footerSep = document.getElementById('support-footer-sep');
            const footerFeedback = document.getElementById('support-footer-feedback');

            function setBannerVisible(visible) {
              banner.hidden = !visible;
              footer.hidden = visible;
              if (!visible) {
                feedbackDetails.hidden = true;
                feedbackBtn.setAttribute('aria-expanded', 'false');
              }
            }

            if (!supportBannerConfig.surveyActive) {
              feedbackBtn.hidden = true;
              feedbackDetails.hidden = true;
              footerSep.hidden = true;
              footerFeedback.hidden = true;
            }

            setBannerVisible(!supportBannerConfig.dismissed);

            donateBtn.addEventListener('click', () => {
              window.electronAPI.openNewsLink(supportBannerConfig.donateUrl);
            });

            footerDonate.addEventListener('click', () => {
              window.electronAPI.openNewsLink(supportBannerConfig.donateUrl);
            });

            feedbackBtn.addEventListener('click', () => {
              const expanded = feedbackDetails.hidden;
              feedbackDetails.hidden = !expanded;
              feedbackBtn.setAttribute('aria-expanded', String(expanded));
            });

            surveyBtn.addEventListener('click', () => {
              window.electronAPI.openNewsLink(supportBannerConfig.surveyUrl);
            });

            footerFeedback.addEventListener('click', () => {
              setBannerVisible(true);
              feedbackDetails.hidden = false;
              feedbackBtn.setAttribute('aria-expanded', 'true');
              banner.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
            });

            closeBtn.addEventListener('click', () => {
              setBannerVisible(false);
              window.electronAPI.setSupportBannerDismissed(true);
            });
          }

          document.addEventListener('DOMContentLoaded', initSupportBanner);

          </script>
        </body>
      </html>
      `;
  }

  get view(): WebContentsView {
    return this._view;
  }

  load() {
    const url = registerViewHtml(this._view.webContents, this._pageSource);
    void this._view.webContents.loadURL(url);

    this._viewReady = new Promise<void>(resolve => {
      this._view.webContents.on('dom-ready', () => {
        resolve();
      });
    });

    // Show the refreshed catalog once the fetch (shared with any other
    // caller) finishes, if it changed what the page was built with.
    void getContainerCatalog()
      .refresh()
      .then(() => this._viewReady)
      .then(() => {
        const miniApps = catalogMiniApps();
        if (JSON.stringify(miniApps) === JSON.stringify(this._miniApps)) {
          return;
        }
        this._miniApps = miniApps;
        if (!this._view.webContents.isDestroyed()) {
          this._view.webContents.send(EventTypeRenderer.SetMiniApps, miniApps);
        }
      });
  }

  showNotification(message: string, closable: boolean) {
    this._viewReady.then(() => {
      this._view.webContents.send(
        EventTypeRenderer.SetNotificationMessage,
        message,
        closable
      );
    });
  }

  private _isDarkTheme: boolean;
  private _view: WebContentsView;
  private _viewReady: Promise<void>;
  private _pageSource: string;
  private _miniApps: IMiniApp[];
}

export namespace WelcomeView {
  export interface IOptions {
    isDarkTheme: boolean;
    supportBannerDismissed?: boolean;
    now?: Date;
  }
}
