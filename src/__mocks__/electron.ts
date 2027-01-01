export const app = {
  getPath: (name: string) => `/tmp/mock-electron/${name}`,
  getName: () => 'ScigetApp',
  getVersion: () => '0.0.0-test',
  isPackaged: false,
  isReady: jest.fn(() => true),
  whenReady: jest.fn(() => Promise.resolve()),
  requestSingleInstanceLock: jest.fn(() => true),
  setAboutPanelOptions: jest.fn(),
  setName: jest.fn(),
  setPath: jest.fn(),
  relaunch: jest.fn(),
  on: jest.fn(),
  quit: jest.fn(),
  exit: jest.fn()
};

export const dialog = {
  showMessageBox: jest.fn(),
  showOpenDialog: jest.fn(),
  showErrorBox: jest.fn()
};

export const BrowserWindow = jest.fn().mockImplementation(() => ({
  loadURL: jest.fn(),
  on: jest.fn(),
  webContents: { send: jest.fn(), on: jest.fn(), once: jest.fn() },
  close: jest.fn(),
  show: jest.fn(),
  isDestroyed: () => false
}));

export const WebContentsView = jest.fn().mockImplementation(() => ({
  setBackgroundColor: jest.fn(),
  setBounds: jest.fn(),
  webContents: {
    loadURL: jest.fn(),
    send: jest.fn(),
    on: jest.fn(),
    once: jest.fn(),
    isDestroyed: () => false
  }
}));

export const ipcMain = {
  on: jest.fn(),
  handle: jest.fn(),
  removeHandler: jest.fn(),
  removeListener: jest.fn()
};

export const nativeTheme = {
  shouldUseDarkColors: false,
  on: jest.fn()
};

export const protocol = {
  registerSchemesAsPrivileged: jest.fn(),
  handle: jest.fn()
};

export const session = {
  defaultSession: {
    protocol: {
      handle: jest.fn()
    },
    clearCache: jest.fn(),
    clearAuthCache: jest.fn(),
    clearStorageData: jest.fn(),
    flushStorageData: jest.fn()
  },
  fromPartition: jest.fn()
};

export const powerMonitor = {
  on: jest.fn(),
  removeListener: jest.fn()
};

export const net = {
  fetch: jest.fn()
};

export const Menu = {
  buildFromTemplate: jest.fn(() => ({ popup: jest.fn() })),
  getApplicationMenu: jest.fn(() => null),
  setApplicationMenu: jest.fn()
};

export const clipboard = {
  writeText: jest.fn()
};

export const shell = {
  openExternal: jest.fn(),
  openPath: jest.fn()
};

export default {
  app,
  dialog,
  BrowserWindow,
  WebContentsView,
  ipcMain,
  nativeTheme,
  protocol,
  session,
  powerMonitor,
  net,
  Menu,
  clipboard,
  shell
};
