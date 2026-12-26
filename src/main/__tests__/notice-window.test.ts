import { EventEmitter } from 'events';

const mockWindows: any[] = [];
jest.mock('../dialog/themedwindow', () => ({
  ThemedWindow: jest.fn(() => {
    const window: any = new EventEmitter();
    window.isDestroyed = jest.fn(() => false);
    window.close = jest.fn(() => window.emit('closed'));
    mockWindows.push(window);
    return { loadDialogContent: jest.fn(), window };
  })
}));
jest.mock('electron', () => ({
  ...(jest.requireActual('electron') as any),
  BrowserWindow: { getFocusedWindow: (): undefined => undefined }
}));

import { closeNotices, showNotice } from '../noticedialog/noticedialog';

it('closes the notices that are still open, once', () => {
  showNotice('Folders', ['one']);
  showNotice('Folders', ['two']);
  expect(mockWindows).toHaveLength(2);
  mockWindows[0].emit('closed');
  closeNotices();
  closeNotices();
  expect(mockWindows[0].close).not.toHaveBeenCalled();
  expect(mockWindows[1].close).toHaveBeenCalledTimes(1);
});
