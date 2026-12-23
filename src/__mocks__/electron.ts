export const app = {
  getPath: (name: string) => `/tmp/mock-electron/${name}`,
  getName: () => 'ScigetApp',
  getVersion: () => '0.0.0-test',
  on: jest.fn(),
  quit: jest.fn()
};

export const dialog = {
  showMessageBox: jest.fn(),
  showOpenDialog: jest.fn(),
  showErrorBox: jest.fn()
};

export const BrowserWindow = Object.assign(
  jest.fn().mockImplementation(() => ({
    loadURL: jest.fn(),
    on: jest.fn(),
    webContents: { send: jest.fn(), on: jest.fn() },
    close: jest.fn(),
    show: jest.fn()
  })),
  {
    fromWebContents: jest.fn().mockReturnValue(null)
  }
);

export const WebContentsView = jest.fn().mockImplementation(() => ({
  setBackgroundColor: jest.fn(),
  setBounds: jest.fn(),
  webContents: {
    loadURL: jest.fn(),
    send: jest.fn(),
    on: jest.fn(),
    once: jest.fn(),
    copy: jest.fn(),
    selectAll: jest.fn(),
    isDestroyed: jest.fn().mockReturnValue(false)
  }
}));

export const Menu = {
  buildFromTemplate: jest.fn().mockImplementation(() => ({
    popup: jest.fn()
  }))
};

export const clipboard = {
  writeText: jest.fn(),
  readText: jest.fn().mockReturnValue('')
};

export const ipcMain = {
  on: jest.fn(),
  handle: jest.fn(),
  removeListener: jest.fn(),
  removeHandler: jest.fn()
};

export const shell = {
  openExternal: jest.fn(),
  openPath: jest.fn()
};

export const nativeTheme = {
  shouldUseDarkColors: false,
  on: jest.fn()
};

export default {
  app,
  dialog,
  BrowserWindow,
  WebContentsView,
  Menu,
  clipboard,
  ipcMain,
  shell,
  nativeTheme
};
