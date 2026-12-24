import { EventTypeMain, EventTypeRenderer } from '../eventtypes';
import type { IStartupProgress } from './startup';

const { contextBridge, ipcRenderer } = require('electron');

type ShowChildProcressLogListener = (detail: string) => void;
type ClearChildProcessLogListener = () => void;
type ShowProgressListener = (
  title: string,
  detail: string,
  showAnimation: boolean
) => void;

let onChildProcessListener: ShowChildProcressLogListener;
let onClearChildProcessLogListener: ClearChildProcessLogListener;
let onShowProgressListener: ShowProgressListener;
let onStartupProgressListener: (status: IStartupProgress) => void;

const ALLOWED_MAIN_MESSAGES = new Set<string>([
  EventTypeMain.ShowWelcomeView,
  EventTypeMain.ShowLogs,
  EventTypeMain.ShowServerSettings,
  EventTypeMain.HideProgressView,
  EventTypeMain.CancelSessionLaunch
]);

contextBridge.exposeInMainWorld('electronAPI', {
  getAppConfig: () => {
    return {
      platform: process.platform
    };
  },
  isDarkTheme: () => {
    return ipcRenderer.invoke(EventTypeMain.IsDarkTheme);
  },
  onGetChildProcressLog: (callback: ShowChildProcressLogListener) => {
    onChildProcessListener = callback;
  },
  onClearChildProcessLog: (callback: ClearChildProcessLogListener) => {
    onClearChildProcessLogListener = callback;
  },
  onShowProgress: (callback: ShowProgressListener) => {
    onShowProgressListener = callback;
  },
  onStartupProgress: (callback: (status: IStartupProgress) => void) => {
    onStartupProgressListener = callback;
  },
  copyToClipboard: (text: string) => {
    ipcRenderer.send(EventTypeMain.CopyToClipboard, text);
  },
  sendMessageToMain: (message: string) => {
    if (ALLOWED_MAIN_MESSAGES.has(message)) {
      ipcRenderer.send(message);
    }
  }
});

ipcRenderer.on(EventTypeRenderer.ShowChildProcressLog, (event, detail) => {
  if (onChildProcessListener) {
    onChildProcessListener(detail);
  }
});

ipcRenderer.on(EventTypeRenderer.ClearChildProcessLog, () => {
  if (onClearChildProcessLogListener) {
    onClearChildProcessLogListener();
  }
});

ipcRenderer.on(
  EventTypeRenderer.ShowProgress,
  (event, title, detail, showAnimation) => {
    if (onShowProgressListener) {
      onShowProgressListener(title, detail, showAnimation);
    }
  }
);

ipcRenderer.on(
  EventTypeRenderer.ShowStartupProgress,
  (_event: Electron.IpcRendererEvent, status: IStartupProgress) => {
    onStartupProgressListener?.(status);
  }
);

export {};
