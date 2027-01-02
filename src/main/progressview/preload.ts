import { EventTypeMain, EventTypeRenderer } from '../eventtypes';

const { contextBridge, ipcRenderer } = require('electron');

type ShowChildProcressLogListener = (detail: string) => void;
type ShowProgressListener = (
  title: string,
  detail: string,
  showAnimation: boolean
) => void;

let onChildProcessListener: ShowChildProcressLogListener;
let onShowProgressListener: ShowProgressListener;

// The messages that the links on this page send.
const ALLOWED_MESSAGES: string[] = [
  EventTypeMain.CancelSessionLaunch,
  EventTypeMain.NativeReopenDesktop,
  EventTypeMain.ShowLogs,
  EventTypeMain.ShowWelcomeView
];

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
  onShowProgress: (callback: ShowProgressListener) => {
    onShowProgressListener = callback;
  },
  sendMessageToMain: (message: string) => {
    if (ALLOWED_MESSAGES.includes(message)) {
      ipcRenderer.send(message);
    }
  }
});

ipcRenderer.on(EventTypeRenderer.ShowChildProcressLog, (event, detail) => {
  if (onChildProcessListener) {
    onChildProcessListener(detail);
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

export {};
