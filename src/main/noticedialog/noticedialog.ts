import * as ejs from 'ejs';
import { BrowserWindow } from 'electron';
import log from 'electron-log';
import { SettingType, userSettings } from '../config/settings';
import { ThemedWindow } from '../dialog/themedwindow';
import { isDarkTheme } from '../utils';

const openNotices = new Set<BrowserWindow>();

/**
 * Show messages in a window of the app, without waiting for the user. A native
 * message box can crash Electron under Wayland.
 */
export function showNotice(title: string, messages: string[]): void {
  try {
    const dialog = new ThemedWindow({
      isDarkTheme: isDarkTheme(userSettings.getValue(SettingType.theme)),
      parent: BrowserWindow.getFocusedWindow() ?? undefined,
      title,
      width: 560,
      height: 120 + 100 * messages.length
    });
    openNotices.add(dialog.window);
    dialog.window.on('closed', () => openNotices.delete(dialog.window));
    dialog.loadDialogContent(
      ejs.render(
        `
        <style>
          .notice {
            margin: 10px 0;
            overflow-wrap: anywhere;
            white-space: pre-wrap;
            -webkit-user-select: text;
            user-select: text;
          }
        </style>
        <% messages.forEach(message => { %>
          <p class="notice"><%= message %></p>
        <% }); %>`,
        { messages }
      )
    );
  } catch (error) {
    log.error('Failed to show a notice:', error);
  }
}

/** An open notice would keep the app running without its other windows. */
export function closeNotices(): void {
  openNotices.forEach(window => {
    if (!window.isDestroyed()) {
      window.close();
    }
  });
}
