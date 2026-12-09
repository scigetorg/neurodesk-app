import { app } from 'electron';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  CvmfsMode,
  EngineType,
  SettingType,
  StartupMode,
  ThemeType,
  UserSettings
} from '../config/settings';

describe('GPU acceleration preference', () => {
  let profile: string;

  beforeEach(() => {
    profile = fs.mkdtempSync(path.join(os.tmpdir(), 'neurodesk-settings-'));
    jest.spyOn(app, 'getPath').mockReturnValue(profile);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.unlinkSync(path.join(profile, 'settings.json'));
    fs.rmdirSync(profile);
  });

  it('leaves GPU acceleration on Auto when applying an unrelated setting', () => {
    const settings = new UserSettings();
    settings.setValue(SettingType.theme, ThemeType.Dark);
    settings.save();

    const reloaded = new UserSettings();
    expect(reloaded.getValue(SettingType.theme)).toBe(ThemeType.Dark);
    expect(reloaded.getGPUAccelerationPreference()).toBeUndefined();
  });

  it.each([true, false])(
    'preserves explicit %s and lets the user restore Auto',
    enabled => {
      const settings = new UserSettings();
      settings.setValue(SettingType.gpuAcceleration, enabled);
      settings.save();

      const reloaded = new UserSettings();
      expect(reloaded.getGPUAccelerationPreference()).toBe(enabled);
      reloaded.setValue(SettingType.gpuAcceleration, undefined);
      reloaded.save();
      expect(new UserSettings().getGPUAccelerationPreference()).toBeUndefined();
    }
  );
});

describe('EngineType enum', () => {
  it('has Docker value', () => {
    expect(EngineType.Docker).toBe('docker');
  });

  it('has Podman value', () => {
    expect(EngineType.Podman).toBe('podman');
  });

  it('has TinyRange value', () => {
    expect(EngineType.TinyRange).toBe('tinyrange');
  });
});

describe('CvmfsMode enum', () => {
  it('Stream maps to "false"', () => {
    expect(CvmfsMode.Stream).toBe('false');
  });

  it('Download maps to "true"', () => {
    expect(CvmfsMode.Download).toBe('true');
  });
});

describe('StartupMode enum', () => {
  it('has WelcomePage mode', () => {
    expect(StartupMode.WelcomePage).toBe('welcome-page');
  });

  it('has NewLocalSession mode', () => {
    expect(StartupMode.NewLocalSession).toBe('new-local-session');
  });

  it('has LastSessions mode', () => {
    expect(StartupMode.LastSessions).toBe('restore-sessions');
  });
});

describe('ThemeType enum', () => {
  it('has System, Light, and Dark', () => {
    expect(ThemeType.System).toBe('system');
    expect(ThemeType.Light).toBe('light');
    expect(ThemeType.Dark).toBe('dark');
  });
});
