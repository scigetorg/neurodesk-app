import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { customRelaunch } from '../utils';

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'start-'));

jest.mock('../telemetry');
jest.mock('../../package.json', () => ({ version: 'test' }), { virtual: true });
jest.mock('../shellEnv', () => ({
  startShellEnvDiscovery: jest.fn(() => Promise.resolve()),
  ensureShellEnvReady: jest.fn(() => Promise.resolve())
}));
jest.mock('../app', () => ({
  ...jest.requireActual('../app'),
  JupyterApplication: jest.fn(() => ({
    handleOpenFilesOrFolders: jest.fn(),
    openSession: jest.fn()
  }))
}));

afterAll(() => fs.rmSync(directory, { recursive: true }));

describe('Electron startup', () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const { log, error, warn, info, debug } = console;
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
  const listeners = signals.map(
    name => [name, process.listeners(name)] as const
  );
  let home: string;
  let profile: string;

  beforeEach(() => {
    jest.resetModules();
    Object.defineProperty(process, 'platform', { value: 'linux' });
    home = fs.mkdtempSync(path.join(directory, 'home-'));
    profile = path.join(home, 'neurodeskapp');
    // Startup migrates old settings. Keep all possible locations in this test.
    jest.replaceProperty(process, 'env', {
      ...process.env,
      APPDATA: home,
      HOME: home,
      XDG_CONFIG_HOME: home
    });
    jest.replaceProperty(process, 'argv', ['electron', 'app']);
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', platform);
    Object.assign(console, { log, error, warn, info, debug });
    for (const [name, before] of listeners) {
      for (const listener of process.listeners(name)) {
        if (!before.includes(listener)) {
          process.removeListener(name, listener);
        }
      }
    }
    jest.restoreAllMocks();
  });

  function boot() {
    const { app } = require('electron');
    const events: Record<string, (...args: any[]) => void> = {};
    Object.assign(app, {
      getPath: (key: string) => (key === 'userData' ? profile : home),
      on: (name: string, listener: any) => (events[name] = listener)
    });
    require('../main');
    const mockApp: jest.Mock = jest.requireMock('../app').JupyterApplication;
    return { events, mockApp };
  }

  it('opens the first file on startup and delivers queued files once the app is ready', () => {
    const { events, mockApp } = boot();
    const open = (file: string) =>
      events['open-file']({ preventDefault: jest.fn() }, file);
    open('/data/early.ipynb');
    events['second-instance']({}, [], home, {
      fileToOpenInMainInstance: '/data/queued.ipynb'
    });
    events.ready();
    expect(mockApp).toHaveBeenCalledTimes(1);
    expect(mockApp.mock.calls[0][0]._).toEqual(['/data/early.ipynb']);
    const { handleOpenFilesOrFolders } = mockApp.mock.results[0].value;
    expect(handleOpenFilesOrFolders.mock.calls).toEqual([
      [['/data/queued.ipynb']]
    ]);

    open('/data/later.ipynb');
    expect(handleOpenFilesOrFolders.mock.calls).toEqual([
      [['/data/queued.ipynb']],
      [['/data/later.ipynb']]
    ]);
  });

  it('protects Windows child processes before the first shell or engine can start', () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    delete process.env.NoDefaultCurrentDirectoryInExePath;
    const { startShellEnvDiscovery } = jest.requireMock('../shellEnv');
    let initialEnv: NodeJS.ProcessEnv;
    startShellEnvDiscovery.mockImplementation(() => {
      initialEnv = { ...process.env };
      return Promise.resolve();
    });
    boot();
    expect(initialEnv).toMatchObject({
      NoDefaultCurrentDirectoryInExePath: '1'
    });
  });

  it('migrates both settings and saved workspace data from a renamed user profile', () => {
    const stale = path.join(home, 'Sciget App');
    const workspace = path.join('workspaces', 'session.json');
    fs.mkdirSync(path.join(stale, 'workspaces'), { recursive: true });
    fs.writeFileSync(
      path.join(stale, 'settings.json'),
      '{"engineType":"podman"}'
    );
    fs.writeFileSync(
      path.join(stale, 'app-data.json'),
      JSON.stringify({ supportBannerDismissed: true })
    );
    fs.writeFileSync(path.join(stale, workspace), '{"file":"analysis.ipynb"}');
    fs.writeFileSync(path.join(stale, 'current'), 'older version');
    fs.mkdirSync(profile);
    fs.writeFileSync(path.join(profile, 'current'), 'keep me');
    boot();

    // Quitting on this first run saves the in-memory settings and app data.
    const { userSettings } = require('../config/settings');
    const { appData } = require('../config/appdata');
    userSettings.save();
    appData.save();
    expect(
      JSON.parse(fs.readFileSync(path.join(profile, 'settings.json'), 'utf8'))
    ).toMatchObject({ engineType: 'podman' });
    expect(
      JSON.parse(fs.readFileSync(path.join(profile, 'app-data.json'), 'utf8'))
    ).toMatchObject({ supportBannerDismissed: true });
    expect(fs.readFileSync(path.join(profile, workspace), 'utf8')).toBe(
      '{"file":"analysis.ipynb"}'
    );
    expect(fs.readFileSync(path.join(profile, 'current'), 'utf8')).toBe(
      'keep me'
    );
    expect(fs.existsSync(stale)).toBe(false);
  });
});

(process.platform === 'linux' ? it : it.skip)(
  'restarts with the same arguments',
  async () => {
    const out = path.join(directory, 'out');
    const names = ['my file.ipynb', '$HOME `id`; "x" \\'];
    // The script waits for this process, so it needs one that has ended.
    const { pid } = spawnSync('true');
    const { argv, pid: ownPid } = process;
    try {
      process.argv = [
        'sh',
        '-c',
        'out=$1; shift; printf \'%s\\n\' "$@" > "$out.tmp" && mv "$out.tmp" "$out"',
        'sh',
        out,
        ...names
      ];
      Object.defineProperty(process, 'pid', { value: pid, configurable: true });
      customRelaunch();
    } finally {
      process.argv = argv;
      Object.defineProperty(process, 'pid', {
        value: ownPid,
        configurable: true
      });
    }
    for (let i = 0; i < 100 && !fs.existsSync(out); i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    expect(fs.readFileSync(out, 'utf8')).toBe(names.join('\n') + '\n');
  }
);
