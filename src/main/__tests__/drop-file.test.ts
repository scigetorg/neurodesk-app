import * as vm from 'vm';

const mockExposed: Record<string, any> = {};
const mockSend = jest.fn();

jest.mock('electron', () => ({
  contextBridge: {
    exposeInMainWorld: (_name: string, api: any) =>
      Object.assign(mockExposed, api)
  },
  ipcRenderer: { on: jest.fn(), send: mockSend, invoke: jest.fn() },
  webUtils: { getPathForFile: (file: any) => file.realPath }
}));

import { readFileSync } from 'fs';
import * as path from 'path';
import { EventTypeMain } from '../eventtypes';
import '../welcomeview/preload';

// The page's own script, as there is no page in a unit test.
function drop(files: any[]) {
  const source = readFileSync(
    path.join(__dirname, '../welcomeview/welcomeview.ts'),
    'utf8'
  );
  const start = source.indexOf("document.addEventListener('drop'");
  const end = source.indexOf('});', start) + 3;
  vm.runInNewContext(source.slice(start, end), {
    document: {
      addEventListener: (_name: string, handle: (event: any) => void) =>
        handle({
          preventDefault: jest.fn(),
          stopPropagation: jest.fn(),
          dataTransfer: { files }
        })
    },
    window: { electronAPI: mockExposed }
  });
}

it('opens the dropped files that are on this computer', () => {
  drop([{ realPath: '/data/a.ipynb' }, { realPath: '' }]);
  expect(mockSend).toHaveBeenCalledWith(EventTypeMain.OpenDroppedFiles, [
    '/data/a.ipynb'
  ]);
});
