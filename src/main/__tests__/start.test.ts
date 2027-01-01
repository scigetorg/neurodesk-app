import { spawnSync } from 'child_process';
import * as fs from 'fs';
import { app } from 'electron';
import * as os from 'os';
import * as path from 'path';
import { JupyterApplication } from '../app';
import { customRelaunch } from '../utils';

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'start-'));
const mockApp = JupyterApplication as jest.Mock;
const events: Record<string, (...args: any[]) => void> = {};

jest.mock('../telemetry');
jest.mock('../shellEnv', () => ({
  startShellEnvDiscovery: jest.fn(() => Promise.resolve()),
  ensureShellEnvReady: jest.fn(() => Promise.resolve())
}));
jest.mock('../app', () => ({
  JupyterApplication: jest.fn(() => ({
    handleOpenFilesOrFolders: jest.fn(),
    openSession: jest.fn()
  }))
}));

afterAll(() => fs.rmSync(directory, { recursive: true }));

describe('a file that macOS opens with the app', () => {
  const settle = () => new Promise(resolve => setImmediate(resolve));
  const open = (file: string) =>
    events['open-file']({ preventDefault: jest.fn() }, file);

  it('is what the app starts with, or opens in the running app', async () => {
    Object.assign(app, {
      getPath: () => directory,
      requestSingleInstanceLock: () => true,
      setAboutPanelOptions: jest.fn(),
      setName: jest.fn(),
      setPath: jest.fn(),
      on: (name: string, listener: any) => (events[name] = listener)
    });
    // The app moves old settings folders when it starts.
    const { argv: args, env } = process;
    process.env = {
      ...env,
      APPDATA: directory,
      HOME: directory,
      XDG_CONFIG_HOME: directory
    };
    process.argv = ['electron', 'app'];
    const { log, error, warn, info, debug } = console;
    const listeners = ['SIGINT', 'SIGTERM', 'SIGHUP'].map(
      name => [name, process.listeners(name as any)] as const
    );
    try {
      require('../main');
      open('/data/early.ipynb');
      // A second-instance event arriving before ready should be queued and
      // replayed once JupyterApplication is constructed.
      events['second-instance']({}, [], directory, {
        fileToOpenInMainInstance: '/data/queued.ipynb'
      });
      events.ready();
      await settle();
      expect(mockApp).toHaveBeenCalledTimes(1);
      expect(mockApp.mock.calls[0][0]._).toEqual(['/data/early.ipynb']);
      const { handleOpenFilesOrFolders } = mockApp.mock.results[0].value;
      expect(handleOpenFilesOrFolders.mock.calls).toEqual([
        [['/data/queued.ipynb']]
      ]);

      open('/data/later.ipynb');
      await settle();
      expect(handleOpenFilesOrFolders.mock.calls).toEqual([
        [['/data/queued.ipynb']],
        [['/data/later.ipynb']]
      ]);
    } finally {
      process.argv = args;
      process.env = env;
      Object.assign(console, { log, error, warn, info, debug });
      for (const [name, before] of listeners) {
        process.removeAllListeners(name);
        before.forEach(listener => process.on(name as any, listener as any));
      }
    }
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
        `printf '%s\\n' "$@" > ${out}`,
        'sh',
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
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(fs.readFileSync(out, 'utf8')).toBe(names.join('\n') + '\n');
  }
);
