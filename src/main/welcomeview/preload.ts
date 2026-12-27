import { EventTypeMain, EventTypeRenderer } from '../eventtypes';

const { contextBridge, ipcRenderer, webUtils } = require('electron');

type SetNewsListListener = (list: any[]) => void;
type SetNotificationMessageListener = (
  message: string,
  closable: boolean
) => void;
type DisableLocalServerActionsListener = () => void;
type SetMiniAppsListener = (list: any[]) => void;

let onSetNewsListListener: SetNewsListListener;
let onSetNotificationMessageListener: SetNotificationMessageListener;
let onDisableLocalServerActionsListener: DisableLocalServerActionsListener;
let onSetMiniAppsListener: SetMiniAppsListener;

contextBridge.exposeInMainWorld('electronAPI', {
  getAppConfig: () => {
    return {
      platform: process.platform
    };
  },
  isDarkTheme: () => {
    return ipcRenderer.invoke(EventTypeMain.IsDarkTheme);
  },
  fetchReleases: (
    releaseHistoryUrl: string,
    defaultVersion: string
  ): Promise<string[]> => {
    return ipcRenderer.invoke(
      EventTypeMain.FetchReleases,
      releaseHistoryUrl,
      defaultVersion
    );
  },
  newSession: (
    type:
      | 'notebook'
      | 'blank'
      | 'open'
      | 'open-file'
      | 'open-folder'
      | 'remote',
    containerConfigName?: string,
    remoteUrl?: string[],
    imageVersion?: string,
    miniAppId?: string
  ) => {
    if (type === 'notebook' || type === 'blank') {
      ipcRenderer.send(
        EventTypeMain.CreateNewSession,
        type,
        containerConfigName,
        imageVersion,
        miniAppId
      );
    } else if (type === 'open') {
      ipcRenderer.send(EventTypeMain.OpenFileOrFolder);
    } else if (type === 'open-file') {
      ipcRenderer.send(EventTypeMain.OpenFile);
    } else if (type === 'open-folder') {
      ipcRenderer.send(EventTypeMain.OpenFolder);
    } else if (type === 'remote') {
      ipcRenderer.send(
        EventTypeMain.CreateNewRemoteSession,
        remoteUrl,
        miniAppId
      );
    }
  },
  openDroppedFiles(files: File[]) {
    // A dropped item that is not on this computer has an empty path.
    const paths = files.map(file => webUtils.getPathForFile(file));
    ipcRenderer.send(EventTypeMain.OpenDroppedFiles, paths.filter(Boolean));
  },
  openNewsLink: (newsLink: string) => {
    ipcRenderer.send(EventTypeMain.OpenNewsLink, newsLink);
  },
  setSupportBannerDismissed: (dismissed: boolean) => {
    ipcRenderer.send(EventTypeMain.SetSupportBannerDismissed, dismissed);
  },
  getFavorites: (): Promise<string[]> => {
    return ipcRenderer.invoke(EventTypeMain.GetFavorites);
  },
  toggleFavorite: (id: string): Promise<string[]> => {
    return ipcRenderer.invoke(EventTypeMain.ToggleFavorite, id);
  },
  sendMessageToMain: (message: string, ...args: any[]) => {
    ipcRenderer.send(message, ...args);
  },
  onSetNewsList: (callback: SetNewsListListener) => {
    onSetNewsListListener = callback;
  },
  onSetNotificationMessage: (callback: SetNotificationMessageListener) => {
    onSetNotificationMessageListener = callback;
  },
  onSetMiniApps: (callback: SetMiniAppsListener) => {
    onSetMiniAppsListener = callback;
  },
  onDisableLocalServerActions: (
    callback: DisableLocalServerActionsListener
  ) => {
    onDisableLocalServerActionsListener = callback;
  }
});

ipcRenderer.on(EventTypeRenderer.SetNewsList, (event, list) => {
  if (onSetNewsListListener) {
    onSetNewsListListener(list);
  }
});

ipcRenderer.on(
  EventTypeRenderer.SetNotificationMessage,
  (event, message: string, closable: boolean) => {
    if (onSetNotificationMessageListener) {
      onSetNotificationMessageListener(message, closable);
    }
  }
);

ipcRenderer.on(EventTypeRenderer.SetMiniApps, (event, list) => {
  if (onSetMiniAppsListener) {
    onSetMiniAppsListener(list);
  }
});

ipcRenderer.on(EventTypeRenderer.DisableLocalServerActions, event => {
  if (onDisableLocalServerActionsListener) {
    onDisableLocalServerActionsListener();
  }
});

export {};
