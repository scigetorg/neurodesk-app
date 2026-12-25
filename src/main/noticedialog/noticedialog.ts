import * as ejs from 'ejs';
import { BrowserWindow } from 'electron';
import log from 'electron-log';
import { SettingType, userSettings } from '../config/settings';
import { ThemedWindow } from '../dialog/themedwindow';
import { isDarkTheme } from '../utils';

/**
 * Show messages in a window of the app, without waiting for the user. A native
 * message box can crash Electron under Wayland.
 */
export function showNotice(title: string, messages: string[]): void {
  try {
    const window = new ThemedWindow({
      isDarkTheme: isDarkTheme(userSettings.getValue(SettingType.theme)),
      parent: BrowserWindow.getFocusedWindow() ?? undefined,
      title,
      width: 560,
      height: 120 + 100 * messages.length
    });
    window.loadDialogContent(
      ejs.render(
        `
        <style>
          .notice {
            margin: 10px 0;
            overflow-wrap: anywhere;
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
