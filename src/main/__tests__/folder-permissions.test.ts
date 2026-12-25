/**
 * A launch must not change the permissions of a folder that the user already
 * has, and must not give the desktop a folder that the user did not choose.
 */
jest.mock('child_process', () => ({
  ...jest.requireActual('child_process'),
  execFile: jest.fn(),
  spawn: jest.fn(),
  execFileSync: jest.fn(),
  execSync: jest.fn(() => '')
}));

// The default storage folder must never be the one of the real user.
jest.mock('os', () => ({
  ...jest.requireActual('os'),
  homedir: jest.fn(() => '/nonexistent')
}));

import { execFileSync, spawn } from 'child_process';
import { app, dialog } from 'electron';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { PassThrough } from 'stream';
import {
  EngineType,
  SettingType,
  userSettings,
  WorkspaceSettings
} from '../config/settings';
import { JupyterServer } from '../server';

const onLinux = process.platform === 'linux' ? describe : describe.skip;

onLinux('folders of a launch', () => {
  let home: string;
  const at = (name = '') => path.join(home, name);
  const mode = (name = '') => (fs.statSync(at(name)).mode & 0o777).toString(8);
  let showMessageBox: jest.Mock;
  let script: string;

  beforeEach(() => {
    home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'folders-')));
    for (const folder of ['project/private', '.ssh']) {
      fs.mkdirSync(at(folder), { recursive: true });
    }
    fs.writeFileSync(at('project/notes.txt'), '', { mode: 0o600 });
    fs.symlinkSync('project', at('link'));
    for (const folder of ['project/private', 'project', '.ssh', '']) {
      fs.chmodSync(at(folder), 0o700);
    }
    jest.spyOn(app, 'getPath').mockReturnValue(home);
    (os.homedir as jest.Mock).mockReturnValue(home);
    showMessageBox = jest.fn();
    (dialog as any).showMessageBox = showMessageBox;
    (process as any).resourcesPath = '/opt';
    (execFileSync as jest.Mock).mockReturnValue('');
    script = '';
    (spawn as any).mockImplementation((file: string) => {
      script = fs.readFileSync(file, 'utf8');
      const child: any = new EventEmitter();
      return Object.assign(child, {
        stdout: new PassThrough(),
        stderr: new PassThrough(),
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
    settings: { additional?: string; storage?: string; workspace?: object } = {}
  ) {
    const values: { [key: string]: any } = {
      [SettingType.engineType]: engine.replace('rootless ', ''),
      [SettingType.serverArgs]: settings.additional ?? '',
      [SettingType.neurodesktopStorageDirectory]: settings.storage ?? ''
    };
    const real = userSettings.getValue;
    for (const prototype of [userSettings, WorkspaceSettings.prototype]) {
      jest
        .spyOn(prototype as any, 'getValue')
        .mockImplementation(function (key: any) {
          return key in values ? values[key] : real.call(userSettings, key);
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
    server.start().catch(() => undefined);
    for (let i = 0; i < 100 && !script; i++) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    expect(script).not.toBe('');
  }

  const engines = ['docker', 'rootless docker', 'podman'];
  const allModes = () =>
    ['', '.ssh', 'project', 'project/private', 'project/notes.txt'].map(name =>
      mode(name)
    );

  describe.each(engines)('with %s', engine => {
    it.each([
      ['a folder', () => at('project'), 'project'],
      ['a link', () => at('link'), 'project'],
      ['a link with "/"', () => `${at('link')}/`, 'project'],
      ['a path from "~"', () => '~/project', 'project'],
      ['a missing folder', () => at('gone'), null],
      ['a file', () => at('project/notes.txt'), null],
      ['a relative path', () => `project/../${path.basename(home)}`, null]
    ])('keeps all permissions with %s', async (_what, additional, mounted) => {
      await launch(engine, { additional: additional() });
      expect(allModes()).toEqual(['700', '700', '700', '700', '600']);
      if (mounted) {
        expect(script).toContain(`"${at(mounted)}":/data`);
      } else {
        expect(script).not.toContain(':/data');
        expect(showMessageBox).toHaveBeenCalledTimes(1);
        expect(showMessageBox.mock.calls[0][0].message).toContain(
          `"${additional()}" was not found`
        );
      }
    });

    it('keeps all permissions of a storage folder that the user chose', async () => {
      await launch(engine, { storage: at('project') });
      expect(allModes()).toEqual(['700', '700', '700', '700', '600']);
      expect(script).toContain(`"${at('project')}":/neurodesktop-storage`);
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
      expect(showMessageBox).not.toHaveBeenCalled();
    });

    it('says when the desktop may not be able to use a folder', async () => {
      await launch(engine, { additional: at('project') });
      const isTold = ['rootless docker', 'podman'].includes(engine);
      expect(showMessageBox).toHaveBeenCalledTimes(isTold ? 1 : 0);
      if (isTold) {
        expect(showMessageBox.mock.calls[0][0].message).toContain(
          `chmod o+rwx '${at('project')}'`
        );
      }
    });
  });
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
