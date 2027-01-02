import { app } from 'electron';
import log from 'electron-log';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  CvmfsMode,
  EngineType,
  SettingType,
  StartupMode,
  ThemeType,
  UserSettings,
  WorkspaceSettings
} from '../config/settings';

describe('settings across restarts', () => {
  let directory: string;
  let userFile: string;
  let project: string;
  let workspaceFile: string;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'settings-'));
    jest.spyOn(app, 'getPath').mockReturnValue(directory);
    userFile = path.join(directory, 'settings.json');
    project = path.join(directory, 'project');
    workspaceFile = path.join(project, '.jupyter', 'desktop-settings.json');
    fs.mkdirSync(path.dirname(workspaceFile), { recursive: true });
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(directory, { recursive: true });
  });

  it('reads existing preferences and stops persisting a choice reset to its default', () => {
    fs.writeFileSync(
      userFile,
      JSON.stringify({
        engineType: 'podman',
        cvmfsMode: 'true',
        startupMode: 'restore-sessions',
        theme: 'dark'
      })
    );
    const settings = new UserSettings();
    expect(settings.getValue(SettingType.engineType)).toBe(EngineType.Podman);
    expect(settings.getValue(SettingType.cvmfsMode)).toBe(CvmfsMode.Download);
    expect(settings.getValue(SettingType.startupMode)).toBe(
      StartupMode.LastSessions
    );
    expect(settings.getValue(SettingType.theme)).toBe(ThemeType.Dark);

    settings.setValue(SettingType.engineType, EngineType.TinyRange);
    settings.setValue(SettingType.cvmfsMode, CvmfsMode.Stream);
    settings.save();
    expect(JSON.parse(fs.readFileSync(userFile, 'utf8'))).toEqual({
      engineType: 'tinyrange',
      startupMode: 'restore-sessions',
      theme: 'dark'
    });
    const restarted = new UserSettings();
    expect(restarted.getValue(SettingType.cvmfsMode)).toBe(CvmfsMode.Stream);
    expect(restarted.getValue(SettingType.engineType)).toBe(
      EngineType.TinyRange
    );

    settings.setValue(SettingType.engineType, EngineType.NeurodeskAppX);
    settings.save();
    expect(JSON.parse(fs.readFileSync(userFile, 'utf8')).engineType).toBe(
      'ndappx'
    );
    expect(new UserSettings().getValue(SettingType.engineType)).toBe(
      EngineType.NeurodeskAppX
    );
  });

  it('uses the user’s launch settings and leaves a project’s conflicting file intact', () => {
    const user = {
      engineType: 'podman',
      serverArgs: '/my/data',
      neurodesktopStorageDirectory: '/my/storage',
      serverEnvVars: { DOCKER_HOST: 'unix:///my.sock' },
      overrideDefaultServerArgs: false
    };
    const workspace = JSON.stringify({
      engineType: 'docker',
      serverArgs: '/etc',
      neurodesktopStorageDirectory: '/other',
      serverEnvVars: { DOCKER_HOST: 'tcp://other' },
      overrideDefaultServerArgs: true,
      editor: 'project-specific'
    });
    fs.writeFileSync(userFile, JSON.stringify(user));
    fs.writeFileSync(workspaceFile, workspace);

    const settings = new WorkspaceSettings(project);
    for (const [key, expected] of Object.entries(user)) {
      expect(settings.getValue(key as SettingType)).toEqual(expected);
    }
    settings.save();
    expect(fs.readFileSync(workspaceFile, 'utf8')).toBe(workspace);
  });

  it('retains user settings without logging the contents of a damaged project file', () => {
    fs.writeFileSync(userFile, JSON.stringify({ serverArgs: '/my/data' }));
    fs.writeFileSync(workspaceFile, 'SECRET invalid JSON');
    const warn = jest.spyOn(log, 'warn').mockImplementation(() => undefined);
    expect(
      new WorkspaceSettings(project).getValue(SettingType.serverArgs)
    ).toBe('/my/data');
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(workspaceFile));
    expect(warn.mock.calls.flat().join(' ')).not.toContain('SECRET');
  });
});
