import { EventTypeMain, EventTypeRenderer } from '../eventtypes';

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
  copyToClipboard: (text: string) => {
    ipcRenderer.send(EventTypeMain.CopyToClipboard, text);
  },
  sendMessageToMain: (message: string, ...args: any[]) => {
    ipcRenderer.send(message, ...args);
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

export {};
