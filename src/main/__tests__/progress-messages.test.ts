const mockSend = jest.fn();
const mockExpose = jest.fn();

jest.mock('electron', () => ({
  contextBridge: { exposeInMainWorld: mockExpose },
  ipcRenderer: { invoke: jest.fn(), on: jest.fn(), send: mockSend }
}));

import { EventTypeMain } from '../eventtypes';
import '../progressview/preload';

const [, api] = mockExpose.mock.calls[0];

beforeEach(() => mockSend.mockClear());

it.each([
  EventTypeMain.CancelSessionLaunch,
  EventTypeMain.ShowLogs,
  EventTypeMain.ShowWelcomeView
])('the progress page can send %s', message => {
  api.sendMessageToMain(message);
  expect(mockSend.mock.calls).toEqual([[message]]);
});

it('the progress page sends nothing else', () => {
  for (const message of [
    EventTypeMain.SetServerEnvVars,
    EventTypeMain.SetServerLaunchArgs,
    EventTypeMain.RestartApp,
    'unknown'
  ]) {
    api.sendMessageToMain(message, 'value');
  }
  api.sendMessageToMain(EventTypeMain.ShowLogs, 'value');
  expect(mockSend.mock.calls).toEqual([[EventTypeMain.ShowLogs]]);
});
