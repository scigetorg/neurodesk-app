import * as fs from 'fs';
import * as path from 'path';
import { EventTypeMain } from '../eventtypes';

const send = jest.fn();
let api: { [key: string]: (...args: any[]) => any };

jest.mock('electron', () => ({
  contextBridge: {
    exposeInMainWorld: (_name: string, exposed: typeof api) => {
      api = exposed;
    }
  },
  ipcRenderer: { send: (...args: any[]) => send(...args), on: jest.fn() }
}));

require('../progressview/preload');

const ALLOWED = [
  EventTypeMain.ShowWelcomeView,
  EventTypeMain.ShowLogs,
  EventTypeMain.ShowServerSettings,
  EventTypeMain.HideProgressView,
  EventTypeMain.CancelSessionLaunch
];

beforeEach(() => send.mockClear());

describe('progress view preload sendMessageToMain', () => {
  it.each(ALLOWED)('forwards %s with no arguments', channel => {
    api.sendMessageToMain(channel, 'smuggled', { a: 1 });
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(channel);
  });

  it.each(
    Object.values(EventTypeMain).filter(
      channel => !(ALLOWED as string[]).includes(channel)
    )
  )('drops %s', channel => {
    api.sendMessageToMain(channel, 'arg');
    expect(send).not.toHaveBeenCalled();
  });

  it('drops unknown and non-string channels', () => {
    api.sendMessageToMain('not-a-channel');
    api.sendMessageToMain(undefined);
    api.sendMessageToMain({ toString: () => EventTypeMain.ShowLogs });
    expect(send).not.toHaveBeenCalled();
  });

  it('keeps copyToClipboard on its own channel', () => {
    api.copyToClipboard('log text');
    expect(send).toHaveBeenCalledWith(
      EventTypeMain.CopyToClipboard,
      'log text'
    );
  });
});

// HTML shown in the progress view is built in these files. A channel used
// there but missing from the allowlist would make its link silently do nothing.
describe('progress view links only use allowlisted channels', () => {
  const sources = [
    'sessionwindow/sessionwindow.ts',
    'progressview/progressview.ts',
    'server.ts',
    'app.ts'
  ];

  it('every sendMessageToMain(...) channel is allowed', () => {
    const used = new Set<string>();
    for (const file of sources) {
      const text = fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
      const pattern = /sendMessageToMain\(\s*'\$\{\s*EventTypeMain\.(\w+)\s*\}'/g;
      let match: RegExpExecArray | null;
      while ((match = pattern.exec(text))) {
        used.add(match[1]);
      }
    }
    expect(used.size).toBeGreaterThan(0);
    for (const key of used) {
      const channel = (EventTypeMain as any)[key];
      expect(channel).toBeDefined();
      send.mockClear();
      api.sendMessageToMain(channel);
      // Fails with the channel name if the real preload drops it.
      expect(send.mock.calls).toEqual([[channel]]);
    }
  });
});
