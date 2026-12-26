/**
 * A whole launch on the system that runs this test, with a stand-in for the
 * engine. CI runs it on Windows and macOS too.
 */
jest.mock('os', () => ({
  ...jest.requireActual('os'),
  homedir: jest.fn(() => '/nonexistent')
}));
jest.mock('../../package.json', () => ({ version: 'test' }), { virtual: true });
// A command without the variables of this test could reach a real engine, and
// remove a real desktop. Such a command fails here before it runs.
jest.mock('child_process', () => {
  const real = jest.requireActual('child_process');
  const onlyStandIn = (run: any) => (...args: any[]) => {
    const env = args.find(arg => arg?.env)?.env;
    const name = Object.keys(env ?? {}).find(key => /^path$/i.test(key));
    const isStandIn =
      process.env.ENGINE_CALLS && env?.[name] === process.env.PATH;
    if (!isStandIn && !/^(taskkill|lsb_release)/.test(args[0])) {
      throw new Error(`Not sure to reach the stand-in: ${args[0]}`);
    }
    return run(...args);
  };
  const names = ['exec', 'execFile', 'execFileSync', 'execSync', 'spawn'];
  return {
    ...real,
    ...Object.fromEntries(names.map(name => [name, onlyStandIn(real[name])]))
  };
});
jest.mock('../noticedialog/noticedialog', () => ({ showNotice: jest.fn() }));

import { execFileSync } from 'child_process';
import { app } from 'electron';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  SettingType,
  userSettings,
  WorkspaceSettings
} from '../config/settings';
import { showNotice } from '../noticedialog/noticedialog';
import { JupyterServer } from '../server';
import { dropParentSteps, findAdditionalDirectory } from '../utils';

const isWin = process.platform === 'win32';
const FOLDER_NAME = 'my data é';
const getUserSetting = userSettings.getValue;

// Runs inside a copy of Node named "docker", which works on every platform.
const ENGINE = `
const fs = require('fs');
const [first, ...rest] = process.argv.slice(1);
const args = [require('path').basename(first || ''), ...rest];
fs.appendFileSync(process.env.ENGINE_CALLS,
  JSON.stringify({ args, cwd: fs.realpathSync(process.cwd()) }) + '\\n');
if (args[0] === 'image') console.log('exists');
if (args[0] === 'ps' && args.includes('-aq')) console.log('test-container');
if (args[0] === 'run') console.log('test-container');
if (args[0] === 'logs') {
  const script = "require('http').createServer((q, r) => r.end('ok')).listen(" +
    process.env.ENGINE_PORT + ", '127.0.0.1'); setTimeout(() => process.exit(), 20000)";
  require('child_process').spawnSync(process.execPath, ['-e', script], {
    env: { ...process.env, NODE_OPTIONS: '' }
  });
}
process.exit(0);
`;

let base: string;
let home: string;
let folder: string;

beforeEach(() => {
  base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'desktop-')));
  home = path.join(base, 'home');
  folder = path.join(home, FOLDER_NAME);
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  jest.spyOn(app, 'getPath').mockReturnValue(home);
  (process as any).resourcesPath = base;
  (os.homedir as jest.Mock).mockReturnValue(home);
  (showNotice as jest.Mock).mockClear();
});

afterEach(() => {
  jest.restoreAllMocks();
  try {
    fs.rmSync(base, { recursive: true, force: true, maxRetries: 10 });
  } catch (error) {
    // Windows can still be ending the stand-in, and doesn't delete it then.
    if (!isWin) {
      throw error;
    }
  }
});

describe('the additional directory on this system', () => {
  const link = (target: string) => {
    const file = path.join(base, 'link');
    fs.symlinkSync(target, file, 'junction');
    return file;
  };
  const isSame = (found: string) =>
    found !== '' && fs.statSync(found).ino === fs.statSync(folder).ino;

  it.each([
    ['its path', () => folder],
    ['a path from "~"', () => `~/${FOLDER_NAME}`],
    ['a link', () => link(folder)]
  ])('is found by %s', (_what, setting) => {
    expect(isSame(findAdditionalDirectory(setting()))).toBe(true);
  });

  it.each([
    ['nothing', () => ''],
    ['the home folder', () => home],
    ['the home folder from "~"', () => '~'],
    ['a path back to the home folder', () => `${folder}/..`],
    ['the folder above the home folder', () => base],
    ['the whole disk', () => path.parse(home).root],
    ['a link to the home folder', () => link(home)],
    ['a missing folder', () => path.join(home, 'missing')]
  ])('is never %s', (_what, setting) => {
    expect(findAdditionalDirectory(setting())).toBe('');
  });

  it('is not the home folder in capitals', () => {
    const capitals = path.join(base, 'HOME');
    expect(findAdditionalDirectory(capitals)).toBe('');
    // Linux has two folders then, and this one is missing.
    const other = path.join(home, FOLDER_NAME.toUpperCase());
    expect(isSame(findAdditionalDirectory(other))).toBe(fs.existsSync(other));
  });
});

it('finds a new storage folder behind ".." on this system', () => {
  expect(path.resolve(dropParentSteps(`${folder}/../new`))).toBe(
    path.join(home, 'new')
  );
});

describe('a launch on this system', () => {
  // Read by name, because Windows can call the first one "Path".
  const saved = ['PATH', 'NODE_OPTIONS', 'ENGINE_CALLS', 'ENGINE_PORT'].map(
    name => [name, process.env[name]] as const
  );
  let callsFile: string;
  const calls = (): { args: string[]; cwd: string }[] =>
    fs
      .readFileSync(callsFile, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line));

  beforeEach(() => {
    const bin = path.join(base, 'bin');
    callsFile = path.join(base, 'calls');
    fs.mkdirSync(bin);
    fs.writeFileSync(callsFile, '');
    fs.writeFileSync(path.join(bin, 'engine.js'), ENGINE);
    if (isWin) {
      fs.copyFileSync(process.execPath, path.join(bin, 'docker.exe'));
    } else {
      fs.symlinkSync(process.execPath, path.join(bin, 'docker'));
    }
    process.env.PATH = bin + path.delimiter + process.env.PATH;
    process.env.ENGINE_CALLS = callsFile;
    process.env.NODE_OPTIONS = `--require "${path
      .join(bin, 'engine.js')
      .replace(/\\/g, '/')}"`;
    // Never go on with a real engine.
    execFileSync('docker', ['ps'], { env: process.env });
    expect(calls()).toHaveLength(1);
    fs.writeFileSync(callsFile, '');
  });

  afterEach(() => {
    for (const [name, value] of saved) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  });

  async function launch(values: { [key: string]: any }) {
    const settings: { [key: string]: any } = {
      [SettingType.engineType]: 'docker',
      [SettingType.neurodesktopStorageDirectory]: '',
      [SettingType.serverArgs]: '',
      [SettingType.serverEnvVars]: {},
      ...values
    };
    for (const prototype of [userSettings, WorkspaceSettings.prototype]) {
      jest
        .spyOn(prototype as any, 'getValue')
        .mockImplementation(function (key: any) {
          return key in settings
            ? settings[key]
            : getUserSetting.call(userSettings, key);
        });
    }
    const port = await new Promise<number>(resolve => {
      const probe = require('net').createServer();
      probe.listen(0, '127.0.0.1', () => {
        const found = probe.address().port;
        probe.close(() => resolve(found));
      });
    });
    process.env.ENGINE_PORT = String(port);
    const server = new JupyterServer(
      { workingDirectory: home, containerConfigName: 'neurodesk', port } as any,
      null
    );
    await server.start();
    await server.stop();
    const run = calls().find(
      ({ args }) => args[0] === 'run' && args[1] !== '--rm'
    );
    const mounted = (target: string) => {
      const found = run.args.find(arg => arg.endsWith(`:${target}`));
      return (
        found &&
        path.resolve(found.replace(/^-v=/, '').slice(0, -target.length - 1))
      );
    };
    return { server, mounted };
  }

  const modes = () =>
    [base, home, folder].map(name => fs.statSync(name).mode.toString(8));

  it('works with default settings, and removes the desktop', async () => {
    const before = modes();
    const storage = isWin
      ? 'C:\\neurodesktop-storage'
      : path.join(home, 'neurodesktop-storage');
    const isNew = !fs.existsSync(storage);
    try {
      const { mounted } = await launch({});
      expect(fs.statSync(storage).isDirectory()).toBe(true);
      expect(mounted('/neurodesktop-storage')).toBe(storage);
      expect(mounted('/data')).toBeUndefined();
      expect(showNotice).not.toHaveBeenCalled();
      expect(modes()).toEqual(before);
      const all = calls();
      expect(all[all.length - 2].args.slice(0, 3)).toEqual([
        'ps',
        '-aq',
        '--filter'
      ]);
      expect(all[all.length - 2].args[3]).toMatch(/^label=sciget-launch-/);
      expect(all[all.length - 1].args).toEqual(['rm', '-f', 'test-container']);
      expect(new Set(all.map(({ cwd }) => cwd))).toEqual(
        new Set([fs.realpathSync(os.tmpdir())])
      );
    } finally {
      if (isWin && isNew) {
        fs.rmdirSync(storage);
      }
    }
  }, 60000);

  it.each([
    ['by their paths', () => folder],
    [
      'over a link',
      () => {
        const link = path.join(base, 'link');
        fs.symlinkSync(folder, link, 'junction');
        return link;
      }
    ]
  ])(
    'mounts the folders that the user chose %s',
    async (_how, choose) => {
      const storage = path.join(home, 'other', FOLDER_NAME);
      fs.mkdirSync(storage, { recursive: true });
      const before = modes();
      const { mounted } = await launch({
        [SettingType.neurodesktopStorageDirectory]: storage,
        [SettingType.serverArgs]: choose()
      });
      expect(mounted('/neurodesktop-storage')).toBe(storage);
      expect(mounted('/data')).toBe(folder);
      expect(showNotice).not.toHaveBeenCalled();
      expect(modes()).toEqual(before);
    },
    60000
  );
});
