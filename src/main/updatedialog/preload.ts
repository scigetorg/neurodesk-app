import { EventTypeMain, EventTypeRenderer } from '../eventtypes';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  getAppConfig: () => {
    return {
      platform: process.platform
    };
  },
  isDarkTheme: () => {
    return ipcRenderer.invoke(EventTypeMain.IsDarkTheme);
  },
  setCheckForUpdatesAutomatically: (check: boolean) => {
    ipcRenderer.send(EventTypeMain.SetCheckForUpdatesAutomatically, check);
  },
  setInstallUpdatesAutomatically: (install: boolean) => {
    ipcRenderer.send(EventTypeMain.SetInstallUpdatesAutomatically, install);
  },
  launchInstallerDownloadPage: () => {
    ipcRenderer.send(EventTypeMain.LaunchInstallerDownloadPage);
  },
  getUpdateState: () => {
    return ipcRenderer.invoke(EventTypeMain.GetUpdateState);
  },
  checkForUpdates: () => {
    ipcRenderer.send(EventTypeMain.CheckForUpdates);
  },
  downloadUpdate: () => {
    ipcRenderer.send(EventTypeMain.DownloadUpdate);
  },
  installUpdate: () => {
    ipcRenderer.send(EventTypeMain.InstallUpdate);
  },
  onUpdateStateChanged: (callback: (state: any) => void) => {
    const listener = (_event: any, state: any) => callback(state);
    ipcRenderer.on(EventTypeRenderer.UpdateStateChanged, listener);
    return () =>
      ipcRenderer.removeListener(
        EventTypeRenderer.UpdateStateChanged,
        listener
      );
  }
});

export {};
