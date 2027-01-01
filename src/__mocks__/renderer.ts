import { EventEmitter } from 'events';
import * as vm from 'vm';
import * as electron from './electron';
import { resetUiProtocolForTests, resolveUiRequest } from '../main/protocol';

// Load linkedom through Node's unpatched module loader so Node's native
// require(esm) handles its ESM-only dependencies (css-select, htmlparser2,
// domutils) instead of Jest's CJS-only runtime.
const { parseHTML } = (process as typeof process & {
  getBuiltinModule: (id: 'module') => typeof import('module');
})
  .getBuiltinModule('module')
  .createRequire(__filename)('linkedom') as {
  parseHTML: (html: string) => { document: Document; Event: typeof Event };
};

/** Run a view's inline scripts and its actual preload, with in-memory Electron IPC. */
export function createRenderer(loadPreload: () => void) {
  const ipc = Object.assign(new EventEmitter(), {
    send: jest.fn(),
    invoke: jest.fn()
  });
  const bridge: Record<string, any> = {};
  Object.assign(electron, {
    contextBridge: {
      exposeInMainWorld: (key: string, api: unknown) => (bridge[key] = api)
    },
    ipcRenderer: ipc,
    webUtils: { getPathForFile: (file: { path: string }) => file.path }
  });
  loadPreload();

  const deliver = (event: string, ...args: unknown[]) =>
    ipc.emit(event, {}, ...args);
  function render<T extends { load(): void }>(
    create: () => T,
    prepare?: (document: Document) => void
  ) {
    resetUiProtocolForTests();
    const loadURL = jest.fn();
    const webContents = Object.assign(new EventEmitter(), {
      loadURL,
      send: deliver,
      isDestroyed: () => false
    });
    electron.WebContentsView.mockImplementation(() => ({
      webContents,
      setBackgroundColor: jest.fn()
    }));
    electron.BrowserWindow.mockImplementation(() => ({
      webContents,
      loadURL,
      setMenuBarVisibility: jest.fn(),
      setWindowButtonVisibility: jest.fn()
    }));
    const view = create();
    view.load();
    const [url] = loadURL.mock.calls[0];
    const { body } = resolveUiRequest({ url });
    const { document, Event } = parseHTML(String(body));
    prepare?.(document);
    const context = vm.createContext({ document, window: bridge });
    // The head loads the Jupyter component library in Chromium. Exercise the
    // application scripts in the body against the rendered controls.
    document.body.querySelectorAll('script:not([type])').forEach(script => {
      vm.runInContext(script.textContent!, context);
    });
    document.dispatchEvent(new Event('DOMContentLoaded'));
    webContents.emit('dom-ready');
    return { view, document, Event, context };
  }

  beforeEach(() => {
    ipc.send.mockClear();
    ipc.invoke.mockReset();
  });

  return { render, deliver, ipc, bridge };
}
