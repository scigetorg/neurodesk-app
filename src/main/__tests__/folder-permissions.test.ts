/**
 * A launch must not change the permissions of a folder that the user already
 * has, and must not give the desktop a folder that the user did not choose.
 */
jest.mock('child_process', () => ({
  ...jest.requireActual('child_process'),
  exec: jest.fn((_cmd: string, _opts: any, cb?: any) => {
    const callback = typeof _opts === 'function' ? _opts : cb;
    callback?.(null, '', '');
    return {};
  }),
  execFile: jest.fn(),
  execFileSync: jest.fn(),
  execSync: jest.fn(() => ''),
  spawn: jest.fn()
}));

// The default storage folder must never be the one of the real user.
jest.mock('os', () => ({
  ...jest.requireActual('os'),
  homedir: jest.fn(() => '/nonexistent')
}));

jest.mock('../../package.json', () => ({ version: 'test' }), { virtual: true });
jest.mock('../noticedialog/noticedialog', () => ({ showNotice: jest.fn() }));

import { exec, execFile, execFileSync, execSync, spawn } from 'child_process';
import { app } from 'electron';
import log from 'electron-log';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  SettingType,
  userSettings,
  WorkspaceSettings
} from '../config/settings';
import * as containerCatalog from '../config/catalogInstance';
import { ContainerConfigParser } from '../config/containerConfigParser';
import { showNotice } from '../noticedialog/noticedialog';
import { generateLaunchScript, JupyterServer } from '../server';
import { buildScrubList, scrubString } from '../telemetry';
import {
  createDirectory,
  expandHome,
  findShellSign,
  hasOtherHome,
  hasParentStep,
  hasUnreadHome,
  writtenForms
} from '../utils';

const getUserSetting = userSettings.getValue;
const onLinux = process.platform === 'linux' ? describe : describe.skip;

onLinux('folders of a launch', () => {
  let home: string;
  const at = (name = '') => path.join(home, name);
  const mode = (name = '') => (fs.statSync(at(name)).mode & 0o777).toString(8);
  let script: string;
  const told = () => (showNotice as jest.Mock).mock.calls[0][1].join();

  beforeEach(() => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'folders-')));
    for (const folder of [
      'project/private',
      '.ssh',
      '{volume_mount}',
      "it's",
      'a:b'
    ]) {
      fs.mkdirSync(at(folder), { recursive: true });
    }
    fs.writeFileSync(at('project/notes.txt'), '', { mode: 0o600 });
    fs.symlinkSync('project', at('link'));
    fs.symlinkSync('project/private', at('deep'));
    fs.symlinkSync('.', at('home-link'));
    for (const folder of ['project/private', 'project', '.ssh', '']) {
      fs.chmodSync(at(folder), 0o700);
    }
    jest.spyOn(app, 'getPath').mockReturnValue(home);
    (os.homedir as jest.Mock).mockReturnValue(home);
    (showNotice as jest.Mock).mockClear();
    (process as any).resourcesPath = '/opt';
    (execFileSync as jest.Mock).mockReturnValue('');
    script = '';
    (spawn as any).mockImplementation((file: string) => {
      script = fs.readFileSync(file, 'utf8');
      const child: any = new EventEmitter();
      return Object.assign(child, {
        stdout: Object.assign(new EventEmitter(), { setEncoding: jest.fn() }),
        stderr: Object.assign(new EventEmitter(), { setEncoding: jest.fn() }),
        kill: jest.fn()
      });
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(home, { recursive: true, force: true });
  });

  async function launch(
    engine: string,
    settings: { additional?: string; storage?: string; env?: any } = {}
  ) {
    const values: { [key: string]: any } = {
      [SettingType.engineType]: engine.replace('rootless ', ''),
      [SettingType.serverArgs]: settings.additional ?? '',
      [SettingType.neurodesktopStorageDirectory]: settings.storage ?? '',
      [SettingType.serverEnvVars]: settings.env ?? {}
    };
    for (const prototype of [userSettings, WorkspaceSettings.prototype]) {
      jest
        .spyOn(prototype as any, 'getValue')
        .mockImplementation(function (key: any) {
          return key in values
            ? values[key]
            : getUserSetting.call(userSettings, key);
        });
    }
    if (engine.startsWith('rootless')) {
      (execFileSync as jest.Mock).mockReturnValue('["name=rootless"]');
    }
    const server = new JupyterServer(
      {
        workingDirectory: home,
        containerConfigName: 'neurodesk',
        port: 1
      } as any,
      null
    );
    let failure: Error;
    server.start().catch(error => (failure = error));
    for (let i = 0; i < 100 && !script && !failure; i++) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    if (!script && failure) {
      throw failure;
    }
    expect(script).not.toBe('');
  }

  const engines = ['docker', 'rootless docker', 'podman', 'tinyrange'];
  const allModes = () =>
    ['', '.ssh', 'project', 'project/private', 'project/notes.txt'].map(name =>
      mode(name)
    );

  it.each(engines)(
    'leaves no folder name in an error report (%s)',
    async engine => {
      const names = [`Smith $pay \`x\` \\y "z" O'Brien`, 'Smith $cost \\y "z"'];
      names.forEach(name => fs.mkdirSync(at(name), { mode: 0o700 }));
      const lines: string[] = [];
      for (const level of ['debug', 'info', 'warn', 'error'] as const) {
        jest
          .spyOn(log, level)
          .mockImplementation((...args) => lines.push(args.join(' ')) as any);
      }
      await launch(engine, {
        additional: at(names[0]),
        storage: `'${at(names[1])}'`
      });
      const report = [script, ...lines].join('\n');
      expect(report).toContain('Smith');
      const list = buildScrubList();
      // The part inside the home folder is private too.
      expect(scrubString(report, list)).not.toMatch(/Smith|Brien|cost/);
    }
  );

  describe.each(engines)('with %s', engine => {
    it.each([
      ['a folder', () => at('project'), 'project'],
      ['a link', () => at('link'), 'project'],
      ['a link with "/"', () => `${at('link')}/`, 'project'],
      ['a path from "~"', () => '~/project', 'project'],
      ['a folder before a link', () => `${at('deep')}/..`, 'project'],
      ['the home folder', () => home, null],
      ['the home folder from "~"', () => `~/../${path.basename(home)}`, null],
      ['a path back to the home folder', () => `${at('project')}/..`, null],
      ['a link to the home folder', () => at('home-link'), null],
      ['the folder above the home folder', () => `${home}/..`, null],
      ['the whole disk', () => home + '/..'.repeat(20), null],
      [
        'a name like a placeholder',
        () => at('{volume_mount}'),
        '{volume_mount}'
      ],
      ['a name with a quote', () => at("it's"), "it's"],
      ['a name with a colon', () => at('a:b'), null],
      ['a missing folder', () => at('gone'), null],
      ['a file', () => at('project/notes.txt'), null],
      ['a relative path', () => `project/../${path.basename(home)}`, null]
    ])('keeps all permissions with %s', async (_what, additional, mounted) => {
      await launch(engine, { additional: additional() });
      expect(allModes()).toEqual(['700', '700', '700', '700', '600']);
      if (mounted !== null) {
        expect(script).toContain(`"${at(mounted)}":/data`);
      } else {
        expect(script).not.toContain(':/data');
        expect(showNotice).toHaveBeenCalledTimes(1);
        expect(told()).toContain(`The additional directory "${additional()}"`);
      }
    });

    it('does not share a folder that holds a link to the home folder', async () => {
      fs.mkdirSync(at('project/users'));
      fs.symlinkSync(at('.ssh'), at('project/users/me'));
      jest.spyOn(app, 'getPath').mockReturnValue(at('project/users/me'));
      await launch(engine, { additional: at('project/users') });
      expect(script).not.toContain(':/data');
      expect(told()).toContain('would share your whole home folder');
    });

    it('does not share the home folder under another name', async () => {
      const realFs = jest.requireActual('fs');
      const stat = realFs.statSync;
      jest
        .spyOn(realFs, 'statSync')
        .mockImplementation((file, options) =>
          stat(file === at('project') ? home : file, options)
        );
      await launch(engine, { additional: at('project') });
      expect(script).not.toContain(':/data');
      expect(told()).toContain('would share your whole home folder');
    });

    it('never takes another folder for a name that is not valid UTF-8', async () => {
      const raw = Buffer.concat([Buffer.from(at('raw')), Buffer.from([0xff])]);
      fs.mkdirSync(raw);
      fs.mkdirSync(at('raw\ufffd'));
      fs.symlinkSync(raw, at('to-raw'));
      await launch(engine, { additional: at('to-raw') });
      expect(script).not.toContain('/data');
      expect(script).not.toContain('\ufffd');
    });

    it('does not advise to open the home folder', async () => {
      await launch(engine, { storage: at('home-link') });
      expect(mode('')).toBe('700');
      const isTold = ['rootless docker', 'podman'].includes(engine);
      expect(showNotice).toHaveBeenCalledTimes(isTold ? 1 : 0);
      if (isTold) {
        expect(told()).toContain('should stay private');
        expect(told()).not.toContain('chmod');
      }
    });

    it('keeps all permissions of a storage folder that the user chose', async () => {
      await launch(engine, { storage: at('project') });
      expect(allModes()).toEqual(['700', '700', '700', '700', '600']);
      expect(script).toContain(`${at('project')}:/neurodesktop-storage`);
    });

    it('deletes only a TinyRange disk that started empty', async () => {
      const disks = () => fs.readdirSync(at('project/build')).sort();
      const save = (name: string) => {
        fs.mkdirSync(at('project/build/persist'), { recursive: true });
        fs.writeFileSync(at(`project/build/persist/${name}`), '');
      };
      save('old');
      await launch(engine, { storage: at('link') });
      if (engine !== 'tinyrange') {
        expect(disks()).toEqual(['persist']);
        return;
      }
      const kept = disks()[0];
      expect(kept).toMatch(/^persist-kept-/);
      expect(disks()).toEqual([kept, 'persist-starts-empty']);
      expect(fs.existsSync(at(`project/build/${kept}/old`))).toBe(true);
      expect(told()).toContain(kept);
      expect(told()).toContain("Don't just move it back");

      save('new');
      await launch(engine, { storage: at('project') });
      expect(disks()).toEqual([kept, 'persist-starts-empty']);

      // This spelling keeps the disk, so the next launch must not delete it.
      save('again');
      await launch(engine, { storage: '~/project' });
      expect(disks()).toEqual(['persist', kept]);
      await launch(engine, { storage: at('project') });
      expect(disks()).toHaveLength(3);
      expect(disks()).not.toContain('persist');
    });

    it.each(['$HOME/project', '~/project', '"${HOME}/project"', '~'])(
      'refuses %s if the variables name another home folder',
      async storage => {
        (exec as jest.Mock).mockClear();
        (execSync as jest.Mock).mockClear();
        const env = { HOME: '/mnt/work' };
        await expect(launch(engine, { storage, env })).rejects.toThrow(
          'name another home folder'
        );
        expect(exec).not.toHaveBeenCalled();
        expect(execSync).not.toHaveBeenCalled();
        env.HOME = `${at('deep')}/..`;
        await expect(launch(engine, { storage, env })).rejects.toThrow(
          'name another home folder'
        );
        await launch(engine, { storage: at('project'), env });
        script = '';
        await launch(engine, { storage: '~/project', env: { HOME: home } });
      }
    );

    it('runs every engine command with the variables of the user', async () => {
      (exec as jest.Mock).mockClear();
      await launch(engine, { env: { DOCKER_HOST: 'tcp://other' } });
      const engineCalls = (exec as jest.Mock).mock.calls.filter(([cmd]) =>
        /docker|podman/.test(cmd)
      );
      expect(engineCalls).toHaveLength(engine === 'tinyrange' ? 0 : 2);
      for (const [, options] of engineCalls) {
        expect(options.cwd).toBe(os.tmpdir());
        expect(options.env.DOCKER_HOST).toBe('tcp://other');
      }
    });

    it('keeps a TinyRange disk that older versions kept', async () => {
      fs.mkdirSync(at('project/build/persist'), { recursive: true });
      await launch(engine, { storage: '~/project' });
      expect(script).toContain(`${at('project')}:/neurodesktop-storage`);
      expect(fs.existsSync(at('project/build/persist'))).toBe(true);
    });

    it.each([
      '$HOME/project',
      '${HOME}/project',
      '"$HOME/project"',
      '~/project'
    ])('finds %s as older versions did', async storage => {
      fs.mkdirSync(at('project/build/persist'), { recursive: true });
      await launch(engine, { storage });
      expect(script).toContain(`${at('project')}:/neurodesktop-storage`);
      expect(fs.existsSync(at('project/build/persist'))).toBe(true);
    });

    it.each([
      '"~/project"',
      "'~/project'",
      "'$HOME/project'",
      '"~/neurodesktop-storage"'
    ])('refuses %s if TinyRange took it for another folder', async storage => {
      fs.mkdirSync(at('project/build/persist'), { recursive: true });
      const start = launch(engine, { storage });
      await (engine === 'tinyrange'
        ? expect(start).rejects.toThrow('did not find your home')
        : start);
      expect(fs.existsSync(at('project/build/persist'))).toBe(true);
    });

    it('leaves a file alone that only has the name of the marker', async () => {
      fs.mkdirSync(at('project/build/persist'), { recursive: true });
      fs.writeFileSync(at('project/build/persist/old'), '');
      const notes = at('project/build/persist-starts-empty');
      fs.writeFileSync(notes, 'existing notes');
      fs.mkdirSync(at('other/build'), { recursive: true });
      fs.symlinkSync(at('gone'), at('other/build/persist-starts-empty'));
      await launch(engine, { storage: at('other') });
      expect(fs.existsSync(at('gone'))).toBe(false);
      await launch(engine, { storage: at('project') });
      await launch(engine, { storage: '~/project' });
      expect(fs.readFileSync(notes, 'utf8')).toBe('existing notes');
      const disks = fs
        .readdirSync(at('project/build'))
        .filter(name => fs.existsSync(at(`project/build/${name}/old`)));
      expect(disks).toHaveLength(1);
    });

    it.each(['""', "''", ' ', '" "', " '\t'"])(
      'refuses %s as a folder',
      async storage => {
        await expect(launch(engine, { storage })).rejects.toThrow(
          "can't be used"
        );
      }
    );

    it.each([
      '{storageMount}',
      'my\\ data',
      '"my data"/project',
      '$MY_FOLDER',
      '`id`',
      "a'b'c"
    ])('refuses %s, which older versions read differently', async name => {
      const folder = at(name);
      fs.mkdirSync(`${folder}/build/persist`, { recursive: true });
      (exec as jest.Mock).mockClear();
      (execSync as jest.Mock).mockClear();
      await expect(launch(engine, { storage: folder })).rejects.toThrow(
        "can't be used"
      );
      expect(exec).not.toHaveBeenCalled();
      expect(execSync).not.toHaveBeenCalled();
      expect(fs.existsSync(`${folder}/build/persist`)).toBe(true);
    });

    it.each([
      'a\tb',
      'a\t',
      'a\n',
      'a\rb',
      'a{\r1..1}',
      'a{1..2..\f5}',
      'a\x01',
      'a\x7fb'
    ])('refuses %j, which has a sign that nobody sees', async name => {
      const before = fs.readdirSync(home);
      for (const quote of ['', '"', "'"]) {
        const storage = `${quote}${at(name)}${quote}`;
        const start = launch(engine, { storage });
        await expect(start).rejects.toThrow('not visible in it');
        await expect(start).rejects.toThrow('enter the full path');
        await expect(start).rejects.not.toThrow('put double quotes');
      }
      expect(fs.readdirSync(home)).toEqual(before);
    });

    it('allows a tab before the path', async () => {
      await launch(engine, { storage: `\t ${at('project')}` });
      expect(script).toContain(`${at('project')}:/neurodesktop-storage`);
    });

    it('refuses the home folder of another user', async () => {
      await expect(launch(engine, { storage: '~root' })).rejects.toThrow(
        '"~root" can\'t be used because of the sign ~ in it'
      );
    });

    it.each(['a=~/b', 'a+=~', 'a[1]=~/b', 'a=b:~/c'])(
      'refuses %j, in which bash replaced the home folder',
      async storage => {
        await expect(launch(engine, { storage })).rejects.toThrow(
          'because of the sign ~ in it'
        );
      }
    );

    it('tells when quotes help', async () => {
      const folder = at('R & D {a,b} -v');
      fs.mkdirSync(folder);
      await expect(launch(engine, { storage: folder })).rejects.toThrow(
        'put double quotes around the whole path'
      );
      await expect(launch(engine, { storage: at('a$b') })).rejects.toThrow(
        /start with ~ instead\.$/
      );
      await launch(engine, { storage: `"${folder}"` });
      expect(script).toContain(`"${folder}":/neurodesktop-storage`);
    });

    it.each(["Anna's data", 'cost$', '"Anna\'s data"'])(
      'uses the folder %s as it is',
      async name => {
        const isQuoted = name.startsWith('"');
        const folder = at(isQuoted ? name.slice(1, -1) : name);
        fs.mkdirSync(folder);
        await launch(engine, { storage: isQuoted ? `"${folder}"` : folder });
        expect(script).toContain(
          `"${folder.replace(/[\\$]/g, '\\$&')}":/neurodesktop-storage`
        );
      }
    );

    it.each(['', 'typed'])(
      'never refuses the default folder, whatever the user is called (%s)',
      async typed => {
        const other = at("a'b'c $HOME `x` \\!%");
        fs.mkdirSync(other);
        jest.spyOn(app, 'getPath').mockReturnValue(other);
        (os.homedir as jest.Mock).mockReturnValue(other);
        const folder = path.join(other, 'neurodesktop-storage');
        await launch(engine, { storage: typed && folder });
        expect(script).toContain(':/neurodesktop-storage');
        script = '';
        await launch(engine, { storage: '~/project' });
        expect(script).toContain('/project":/neurodesktop-storage');
      }
    );

    it.each(['project/../new', 'gone/../new', 'project/private/../../new'])(
      'uses the new storage folder %s',
      async storage => {
        await launch(engine, { storage: `${home}/${storage}` });
        expect(script.replace(/"/g, '')).toContain(
          `${at('new')}:/neurodesktop-storage`
        );
      }
    );

    it('uses a storage path with ".." only if its folder is clear', async () => {
      for (const folder of ['build', 'project/build']) {
        fs.mkdirSync(at(`${folder}/persist`), { recursive: true });
      }
      (exec as jest.Mock).mockClear();
      (execSync as jest.Mock).mockClear();
      for (const storage of [
        `${at('deep')}/..`,
        `${at('gone')}/../deep/../new`,
        `${at('project/notes.txt')}/../new`
      ]) {
        await expect(launch(engine, { storage })).rejects.toThrow(
          "can't be used"
        );
      }
      expect(script).toBe('');
      expect(exec).not.toHaveBeenCalled();
      expect(execSync).not.toHaveBeenCalled();
      expect(fs.existsSync(at('build/persist'))).toBe(true);
      expect(fs.existsSync(at('project/build/persist'))).toBe(true);
      await launch(engine, { storage: `${at('link')}/private/..` });
      expect(script).toMatch(
        /\/(link|project|private\/\.\.)"?:\/neurodesktop-storage/
      );
    });

    it.each(['700', '777'])(
      'keeps the mode of an existing default storage folder (%s)',
      async existing => {
        fs.mkdirSync(at('neurodesktop-storage'));
        fs.chmodSync(at('neurodesktop-storage'), parseInt(existing, 8));
        await launch(engine);
        expect(mode('neurodesktop-storage')).toBe(existing);
      }
    );

    it('opens a new default storage folder only where the engine needs it', async () => {
      await launch(engine);
      const isOpen = ['rootless docker', 'podman'].includes(engine);
      expect(mode('neurodesktop-storage') === '777').toBe(isOpen);
      expect(showNotice).not.toHaveBeenCalled();
    });

    it('mounts a storage folder that is new and also the additional directory', async () => {
      await launch(engine, { additional: at('neurodesktop-storage') });
      expect(script).toContain(`"${at('neurodesktop-storage')}":/data`);
      expect(showNotice).not.toHaveBeenCalled();
    });

    it('says when the desktop may not be able to use a folder', async () => {
      await launch(engine, { additional: at('project') });
      const isTold = ['rootless docker', 'podman'].includes(engine);
      expect(showNotice).toHaveBeenCalledTimes(isTold ? 1 : 0);
      if (isTold) {
        expect(told()).toContain(`chmod o+rwx -- '${at('project')}'`);
      }
    });
  });
});

onLinux('a new folder', () => {
  it('keeps its mode if something else created it first', () => {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'folder-new-'));
    fs.chmodSync(folder, 0o700);
    createDirectory(folder, 0o777);
    expect(fs.statSync(folder).mode & 0o777).toBe(0o700);
    fs.rmdirSync(folder);
  });

  it('has its mode from the start, whatever the umask is', () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'folder-new-'));
    const umask = process.umask(0o077);
    try {
      createDirectory(path.join(parent, 'new'), 0o777);
      expect(process.umask()).toBe(0o077);
    } finally {
      process.umask(umask);
    }
    expect(fs.statSync(path.join(parent, 'new')).mode & 0o777).toBe(0o777);
    fs.rmSync(parent, { recursive: true });
  });
});

onLinux('a catalog that changes during a launch', () => {
  it('does not change which container is replaced', async () => {
    const entry = containerCatalog.requireContainerEntry('neurodesk');
    const find = jest
      .spyOn(containerCatalog, 'requireContainerEntry')
      .mockReturnValue(entry);
    const server = new JupyterServer(
      { workingDirectory: '/', containerConfigName: 'neurodesk' } as any,
      null
    );
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'folder-home-'));
    jest.spyOn(app, 'getPath').mockReturnValue(home);
    (os.homedir as jest.Mock).mockReturnValue(home);
    (process as any).resourcesPath = '/opt';
    (execFileSync as jest.Mock).mockReturnValue('');
    ((spawn as unknown) as jest.Mock).mockImplementation(() =>
      Object.assign(new EventEmitter(), {
        stdout: Object.assign(new EventEmitter(), { setEncoding: jest.fn() }),
        stderr: Object.assign(new EventEmitter(), { setEncoding: jest.fn() })
      })
    );
    server.start().catch(() => undefined);
    find.mockReturnValue({ ...entry, containerName: 'other' });
    for (let i = 0; i < 100 && !server.info.containerName; i++) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    expect(server.info.containerName).toContain(entry.containerName);
    jest.restoreAllMocks();
    fs.rmSync(home, { recursive: true });
  });
});

onLinux('variables for the engine', () => {
  it('are the same when the container is removed', async () => {
    const env = { DOCKER_HOST: 'tcp://other', PATH: '/engine:{PATH}' };
    const own = `/engine:${process.env.PATH}`;
    const isSet = expect.objectContaining({
      DOCKER_HOST: 'tcp://other',
      PATH: own
    });
    const server: any = new JupyterServer(
      { workingDirectory: '/', containerConfigName: 'neurodesk' } as any,
      null
    );
    server._info.serverEnvVars = env;
    server._info.containerName = 'test';
    (execFile as any).mockClear();
    (execFile as any).mockImplementation((...args: any[]) => args.pop()(null));
    await server._removeContainer();
    const [, options] = (execFile as any).mock.calls[0];
    expect(options).toMatchObject({ cwd: os.tmpdir(), env: isSet });
  });
});

it('launches nothing if the session is closed before it has a port', async () => {
  (execFile as any).mockClear();
  (spawn as any).mockClear();
  const server = new JupyterServer(
    { workingDirectory: '/', containerConfigName: 'neurodesk' } as any,
    null
  );
  const started = server.start();
  await server.stop();
  await expect(started).rejects.toThrow('cancelled');
  expect(server.info.containerName).toBeFalsy();
  expect(execFile).not.toHaveBeenCalled();
  expect(spawn).not.toHaveBeenCalled();
});

it('a missing or empty list of variables names no other home folder', () => {
  expect(hasOtherHome('~/project', null)).toBe(false);
  expect(hasOtherHome('~/project', undefined)).toBe(false);
});

describe('settings in an opened folder', () => {
  let folder: string;
  const file = () => path.join(folder, '.jupyter', 'desktop-settings.json');
  const content = JSON.stringify({
    serverArgs: '/etc',
    overrideDefaultServerArgs: true,
    serverEnvVars: { DOCKER_HOST: 'tcp://other' },
    engineType: 'podman'
  });

  beforeEach(() => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'folder-settings-'));
    fs.mkdirSync(path.join(folder, '.jupyter'));
    fs.writeFileSync(file(), content);
  });

  afterEach(() => fs.rmSync(folder, { recursive: true, force: true }));

  it.each(['{', 'null', '3', '', 'SECRET'])(
    'are ignored if damaged (%j)',
    text => {
      fs.writeFileSync(file(), text);
      const warn = log.warn as jest.Mock;
      warn.mockClear();
      const settings = new WorkspaceSettings(folder);
      expect(settings.getValue(SettingType.serverArgs)).toBe(
        userSettings.getValue(SettingType.serverArgs)
      );
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls.join()).not.toContain('SECRET');
    }
  );

  it('do not change the launch', () => {
    const settings = new WorkspaceSettings(folder);
    for (const key of [
      SettingType.serverArgs,
      SettingType.overrideDefaultServerArgs,
      SettingType.serverEnvVars,
      SettingType.engineType
    ]) {
      expect(settings.getValue(key)).toEqual(userSettings.getValue(key));
    }
  });

  it('stay as they are', () => {
    new WorkspaceSettings(folder).save();
    expect(fs.readFileSync(file(), 'utf8')).toBe(content);
  });
});

describe('an old storage setting on Windows', () => {
  const platform = process.platform;
  const setPlatform = (value: string) =>
    Object.defineProperty(process, 'platform', { value });

  beforeEach(() => {
    jest.spyOn(app, 'getPath').mockReturnValue('C:\\Users\\me');
    setPlatform('win32');
  });

  afterEach(() => {
    setPlatform(platform);
    jest.restoreAllMocks();
  });

  it.each([
    ['"C:\\R&D"', 'C:\\R&D', ''],
    ["C:\\Anna's data", "C:\\Anna's data", ''],
    ['%UserProfile%\\data', 'C:\\Users\\me\\data', ''],
    ['C:\\$x `y', 'C:\\$x `y', ''],
    ['"C:\\a^b"', 'C:\\a^b', '^'],
    ['C:\\a$$b', 'C:\\a$$b', '$'],
    [' "C:\\data"', 'C:\\data', ''],
    ['C:\\a"&calc&"b', 'C:\\a"&calc&"b', '"'],
    ['%DATA%\\x', '%DATA%\\x', '%'],
    ['C:\\a^b', 'C:\\a^b', '^'],
    ['"C:\\a!b"', 'C:\\a!b', '!'],
    ['"C:\\a\nb"', 'C:\\a\nb', '\n'],
    ['C:\\a - b', 'C:\\a - b', ''],
    ["'data'", "'data'", ''],
    ["'~'", "'~'", ''],
    ["'a -v b'", "'a -v b'", ' -'],
    ['"C:\\a -v b"', 'C:\\a -v b', ''],
    ['C:\\a -v b', 'C:\\a -v b', ' -']
  ])('is read as before or refused (%j)', (setting, name, sign) => {
    expect(expandHome(setting)).toBe(name);
    expect(findShellSign(setting, 'docker')).toBe(sign);
  });

  it.each(['docker', 'tinyrange'])(
    'is found in each form that a script has (%s)',
    engine => {
      const folders = ['D:\\Smith 50%!^x', 'D:\\Smith\\pay^%'];
      const script = generateLaunchScript({
        parser: new ContainerConfigParser(
          path.join(__dirname, '../config/baseContainerConfig.yml'),
          containerCatalog.requireContainerEntry('neurodesk')
        ),
        engineType: engine as any,
        platform: 'win32',
        port: 1,
        cvmfsMode: 'false',
        osVersion: '',
        tinyrangePath: 'tinyrange',
        containerName: 'n',
        storageDirectory: folders[0],
        additionalDirectory: folders[1]
      });
      expect(script).toContain('Smith');
      expect(scrubString(script, folders.flatMap(writtenForms))).not.toContain(
        'Smith'
      );
    }
  );

  it('with ~ was no home folder for TinyRange', () => {
    expect(hasUnreadHome('~\\data', 'tinyrange')).toBe(true);
    expect(hasUnreadHome('~', 'tinyrange')).toBe(true);
    expect(hasUnreadHome('~\\data', 'docker')).toBe(false);
    expect(hasUnreadHome('%USERPROFILE%\\data', 'tinyrange')).toBe(false);
    expect(hasUnreadHome("'~'", 'tinyrange')).toBe(false);
  });

  it('may be in a home folder with any name', () => {
    jest.spyOn(app, 'getPath').mockReturnValue('C:\\Users\\50% me!^');
    expect(findShellSign('~\\data', 'docker')).toBe('');
    expect(expandHome('~\\data')).toBe('C:\\Users\\50% me!^\\data');
  });
});

it.each([
  ['/a/../b', true, true],
  ['/a\\../b', false, true],
  ['/a/..b', false, false]
])('finds a ".." in %s', (folder, onUnix, onWindows) => {
  const platform = process.platform;
  try {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    expect(hasParentStep(folder)).toBe(onUnix);
    Object.defineProperty(process, 'platform', { value: 'win32' });
    expect(hasParentStep(folder)).toBe(onWindows);
  } finally {
    Object.defineProperty(process, 'platform', { value: platform });
  }
});

// What the launch script of version 2.2.3 gave to the engine, from a run of it.
// null: it did not start. The home folder was /h/me.
onLinux('an old storage setting', () => {
  it.each([
    ['/d/plain', '/d/plain'],
    ["/d/Annas'data", null],
    ["/d/Anna's data", null],
    ["/d/a'b'c", '/d/abc'],
    ['/d/a"b"c', '/d/abc'],
    ['/d/a`b', '/d/ab'],
    ['/d/a\\b', '/d/ab'],
    ['/d/cost$', '/d/cost$'],
    ['/d/cost$/x', '/d/cost$/x'],
    ['/d/a$.b', '/d/a$.b'],
    ['/d/a$-b', '/d/ahBb'],
    ['/d/a$b', '/d/a'],
    ['/d/a$1', '/d/a'],
    ['/d/a$$', '/d/a$'],
    ['/d/a$%', '/d/a$%'],
    ['/d/a$=x', '/d/a$=x'],
    ['/d/a$[1]', '/d/a1'],
    ['/d/a$~', '/d/a$~'],
    ['/d/a$:x', '/d/a$:x'],
    ['/d/a!b', '/d/a!b'],
    ['/d/a%b', '/d/a%b'],
    ['/d/a^b', '/d/a^b'],
    [' \t/d/ab', '/d/ab'],
    [' "/d/a b"', '/d/a b'],
    ['" /d/ab"', ' /d/ab'],
    ['" ~/ab"', ' ~/ab'],
    ['/d/{port}', '/d/{port}'],
    ['/d/a{b,c}', null],
    ['/d/a{1..1}', '/d/a1'],
    ['/d/a{b..b}c', '/d/abc'],
    ["'/d/a{1..1}'", '/d/a{1..1}'],
    ['/d/a{b..}', '/d/a{b..}'],
    ['/d/a<(b)', '/d/a/dev/fd/63'],
    ['/d/a -v /d/b', '/d/b'],
    ['/d/a:/k -e X=1 -v /d/b', '/d/b'],
    ['"/d/a -v /d/b"', '/d/a -v /d/b'],
    ['/d/a - b', null],
    ['/d/a b', null],
    ['/d/a<<', ''],
    ['/d/a>b', ''],
    ['/d/a {-i,-v} /d/b', '/d/b'],
    ['/d/a [x]', ''],
    ["/d/a:/k '-eX", '/d/a'],
    ['-e{-i,-v}', '-e-i'],
    ['"-data"', '-data'],
    ['{/d/a,-eX}', '/d/a'],
    ['"/d/a {b,c} & d"', '/d/a {b,c} & d'],
    ['/d/a{,b', '/d/a{,b'],
    ["/d/a'b\u2028c'd", '/d/ab\u2028cd'],
    ['/d/a (b) #1', null],
    ['"/d/a>b"', '/d/a>b'],
    ['/d/{storageDir}', '/d/{storageDir}'],
    ['/d/{storageMount}', '/d/neurodesktop-storage'],
    ['/d/a{1..2..5}', '/d/a1'],
    ['/d/a{1..5}', null],
    ['/d/a{\u00a01..1}', '/d/a{\u00a01..1}'],
    ['/d/a{b..1}', '/d/a{b..1}'],
    [
      '/d/a{99999999999999999999..99999999999999999999}',
      '/d/a{99999999999999999999..99999999999999999999}'
    ],
    ['/d/a{1..1..99999999999999999999}', '/d/a{1..1..99999999999999999999}'],
    ['"/d/Anna\'s data"', "/d/Anna's data"],
    ['"/d/a\\b"', '/d/a\\b'],
    ['"/d/a\\\\b"', '/d/a\\b'],
    ['"/d/a$b"', '/d/a'],
    ["'/d/a$b\\c`\"'", '/d/a$b\\c`"'],
    ["'/d/a b'", '/d/a b'],
    ['~/x', '/h/me/x'],
    ['$HOME/x', '/h/me/x'],
    ['${HOME}/x', '/h/me/x'],
    ['"$HOME/Anna\'s"', "/h/me/Anna's"],
    ['~/a$', '/h/me/a$']
  ])('%s still means the same folder or is refused', (setting, before) => {
    jest.spyOn(app, 'getPath').mockReturnValue('/h/me');
    const isSame = before === null || expandHome(setting) === before;
    expect(findShellSign(setting, 'docker') === '').toBe(isSame);
    jest.restoreAllMocks();
  });

  it.each([
    ['/d/a{1..1}', '{1..1}'],
    ['/d/a{0..4294967296}', '{0..4294967296}'],
    ['/d/a{0..4294967295}', ''],
    ['/d/a{1..2..5}', ''],
    ['/d/a{99999999999999999999..99999999999999999999}', '']
  ])('is read as by bash 3.2 on macOS (%s)', (setting, sign) => {
    const platform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    try {
      expect(findShellSign(setting, 'docker')).toBe(sign);
    } finally {
      Object.defineProperty(process, 'platform', { value: platform });
    }
  });

  it('is refused only with TinyRange if that used another build folder', () => {
    const refusing = ['docker', 'podman', 'tinyrange'].filter(engine =>
      findShellSign('/d/{storageDir}', engine)
    );
    expect(refusing).toEqual(['tinyrange']);
  });
});
