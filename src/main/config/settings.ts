// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import * as path from 'path';
import * as fs from 'fs';
import log from 'electron-log';
import { getUserDataDir, getUserHomeDir, writePrivateFileSync } from '../utils';

export const DEFAULT_WIN_WIDTH = 1024;
export const DEFAULT_WIN_HEIGHT = 768;

export enum ThemeType {
  System = 'system',
  Light = 'light',
  Dark = 'dark'
}

export enum EngineType {
  Docker = 'docker',
  Podman = 'podman',
  CrumbleCracker = 'crumblecracker',
  /** Legacy persisted value, migrated on read. */
  TinyRange = 'tinyrange'
}

export enum StartupMode {
  WelcomePage = 'welcome-page',
  NewLocalSession = 'new-local-session',
  LastSessions = 'restore-sessions'
}

export enum CvmfsMode {
  Stream = 'false',
  Download = 'true'
}

export enum LogLevel {
  Error = 'error',
  Warn = 'warn',
  Info = 'info',
  Verbose = 'verbose',
  Debug = 'debug'
}

export enum TelemetryConsent {
  Unset = 'unset',
  On = 'on',
  Off = 'off'
}

export enum CtrlWBehavior {
  CloseWindow = 'close',
  Warn = 'warn',
  CloseTab = 'close-tab',
  DoNotClose = 'do-not-close'
}

export type KeyValueMap = { [key: string]: string };

const ENGINE_TYPES = new Set<string>(Object.values(EngineType));
const CVMFS_MODES = new Set<string>(Object.values(CvmfsMode));
const STARTUP_MODES = new Set<string>(Object.values(StartupMode));
const THEME_TYPES = new Set<string>(Object.values(ThemeType));
const LOG_LEVELS = new Set<string>(Object.values(LogLevel));
const CTRL_W_BEHAVIORS = new Set<string>(Object.values(CtrlWBehavior));
const TELEMETRY_CONSENTS = new Set<string>(Object.values(TelemetryConsent));
const FORBIDDEN_ENV_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function isValidEngineType(value: unknown): value is EngineType {
  return typeof value === 'string' && ENGINE_TYPES.has(value);
}

export function isValidCvmfsMode(value: unknown): value is CvmfsMode {
  return typeof value === 'string' && CVMFS_MODES.has(value);
}

export function isValidStartupMode(value: unknown): value is StartupMode {
  return typeof value === 'string' && STARTUP_MODES.has(value);
}

export function isValidThemeType(value: unknown): value is ThemeType {
  return typeof value === 'string' && THEME_TYPES.has(value);
}

export function isValidLogLevel(value: unknown): value is LogLevel {
  return typeof value === 'string' && LOG_LEVELS.has(value);
}

export function isValidCtrlWBehavior(value: unknown): value is CtrlWBehavior {
  return typeof value === 'string' && CTRL_W_BEHAVIORS.has(value);
}

export function isValidTelemetryConsent(
  value: unknown
): value is TelemetryConsent {
  return typeof value === 'string' && TELEMETRY_CONSENTS.has(value);
}

export function sanitizeServerEnvVars(value: unknown): KeyValueMap {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return {};
  }
  const result: KeyValueMap = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (
      typeof k === 'string' &&
      k.length > 0 &&
      !FORBIDDEN_ENV_KEYS.has(k) &&
      typeof v === 'string'
    ) {
      result[k] = v;
    }
  }
  return result;
}

function isValidSettingValue(key: SettingType, value: unknown): boolean {
  switch (key) {
    case SettingType.engineType:
      return isValidEngineType(value);
    case SettingType.cvmfsMode:
      return isValidCvmfsMode(value);
    case SettingType.startupMode:
      return isValidStartupMode(value);
    case SettingType.theme:
      return isValidThemeType(value);
    case SettingType.logLevel:
      return isValidLogLevel(value);
    case SettingType.ctrlWBehavior:
      return isValidCtrlWBehavior(value);
    case SettingType.telemetryConsent:
      return isValidTelemetryConsent(value);
    case SettingType.serverEnvVars:
      return (
        typeof value === 'object' && value !== null && !Array.isArray(value)
      );
    case SettingType.serverArgs:
    case SettingType.defaultWorkingDirectory:
    case SettingType.neurodesktopStorageDirectory:
      return typeof value === 'string';
    case SettingType.checkForUpdatesAutomatically:
    case SettingType.installUpdatesAutomatically:
    case SettingType.syncJupyterLabTheme:
    case SettingType.showNewsFeed:
    case SettingType.overrideDefaultServerArgs:
      return typeof value === 'boolean';
    default:
      return false;
  }
}

export enum SettingType {
  checkForUpdatesAutomatically = 'checkForUpdatesAutomatically',
  installUpdatesAutomatically = 'installUpdatesAutomatically',

  theme = 'theme',
  syncJupyterLabTheme = 'syncJupyterLabTheme',
  showNewsFeed = 'showNewsFeed',
  cvmfsMode = 'cvmfsMode',
  defaultWorkingDirectory = 'defaultWorkingDirectory',
  neurodesktopStorageDirectory = 'neurodesktopStorageDirectory',
  serverArgs = 'serverArgs',
  overrideDefaultServerArgs = 'overrideDefaultServerArgs',
  serverEnvVars = 'serverEnvVars',
  engineType = 'engineType',
  startupMode = 'startupMode',

  ctrlWBehavior = 'ctrlWBehavior',

  logLevel = 'logLevel',

  telemetryConsent = 'telemetryConsent'
}

// The default server launch args live in
// src/main/config/baseContainerConfig.yml (defaultServerArgs) and are read
// through ContainerConfigParser.getDefaultServerArgs().

export class Setting<T> {
  constructor(defaultValue: T, options?: Setting.IOptions) {
    this._defaultValue = defaultValue;
    this._options = options;
  }

  set value(val: T) {
    this._value = val;
    this._valueSet = true;
  }

  get value(): T {
    return this._valueSet ? this._value : this._defaultValue;
  }

  get differentThanDefault(): boolean {
    return this.value !== this._defaultValue;
  }

  get wsOverridable(): boolean {
    return this?._options?.wsOverridable;
  }

  private _defaultValue: T;
  private _value: T;
  private _valueSet = false;
  private _options: Setting.IOptions;
}

export namespace Setting {
  export interface IOptions {
    wsOverridable?: boolean;
  }
}

export class UserSettings {
  constructor(readSettings: boolean = true) {
    this._settings = {
      checkForUpdatesAutomatically: new Setting<boolean>(true),
      installUpdatesAutomatically: new Setting<boolean>(true),
      showNewsFeed: new Setting<boolean>(true),

      /* making themes workspace overridable is not feasible.
      When app has multiple windows, different window titlebars shouldn't have different themes.
      Also, JupyterLab theme is stored as user settings in {USER_DATA}/jupyterlab-desktop/lab/.
      An individual working-dir cannot have a different theme with common lab settings.
      */
      theme: new Setting<ThemeType>(ThemeType.System),
      syncJupyterLabTheme: new Setting<boolean>(true),

      defaultWorkingDirectory: new Setting<string>(''),
      neurodesktopStorageDirectory: new Setting<string>(''),
      // Launch-affecting settings are never workspace-overridable so opening
      // an untrusted folder with .jupyter/desktop-settings.json cannot alter
      // host execution env vars or container mounts.
      serverArgs: new Setting<string>(''),
      overrideDefaultServerArgs: new Setting<boolean>(false),
      serverEnvVars: new Setting<KeyValueMap>({}),
      engineType: new Setting<EngineType>(EngineType.Docker),
      startupMode: new Setting<StartupMode>(StartupMode.WelcomePage),
      cvmfsMode: new Setting<CvmfsMode>(CvmfsMode.Stream),
      ctrlWBehavior: new Setting<CtrlWBehavior>(CtrlWBehavior.CloseTab),

      logLevel: new Setting<string>(LogLevel.Info),

      telemetryConsent: new Setting<TelemetryConsent>(TelemetryConsent.Unset)
    };

    if (readSettings) {
      this.read();
    }
  }

  getValue(setting: SettingType) {
    return this._settings[setting].value;
  }

  setValue(setting: SettingType, value: any) {
    this._settings[setting].value = value;
  }

  read() {
    const userSettingsPath = this._getUserSettingsPath();
    if (!fs.existsSync(userSettingsPath)) {
      return;
    }
    const data = fs.readFileSync(userSettingsPath);
    const jsonData = JSON.parse(data.toString());

    for (let key in SettingType) {
      if (key in jsonData) {
        const settingKey = key as SettingType;
        if (!isValidSettingValue(settingKey, jsonData[key])) {
          continue;
        }
        const setting = this._settings[key];
        setting.value =
          settingKey === SettingType.serverEnvVars
            ? sanitizeServerEnvVars(jsonData[key])
            : key === SettingType.engineType && jsonData[key] === 'tinyrange'
            ? EngineType.CrumbleCracker
            : jsonData[key];
      }
    }
  }

  save() {
    const userSettingsPath = this._getUserSettingsPath();
    const userSettings: { [key: string]: any } = {};

    for (let key in SettingType) {
      const setting = this._settings[key];
      if (setting.differentThanDefault) {
        userSettings[key] = setting.value;
      }
    }

    writePrivateFileSync(
      userSettingsPath,
      JSON.stringify(userSettings, null, 2)
    );
  }

  get resolvedWorkingDirectory(): string {
    return resolveWorkingDirectory(
      this._settings[SettingType.defaultWorkingDirectory].value
    );
  }

  private _getUserSettingsPath(): string {
    const userDataDir = getUserDataDir();
    return path.join(userDataDir, 'settings.json');
  }

  protected _settings: { [key: string]: Setting<any> };
}

export class WorkspaceSettings extends UserSettings {
  constructor(workingDirectory: string) {
    super(false);

    this._workingDirectory = resolveWorkingDirectory(workingDirectory, false);
    this.read();
  }

  getValue(setting: SettingType) {
    if (setting in this._wsSettings) {
      return this._wsSettings[setting].value;
    } else {
      return this._settings[setting].value;
    }
  }

  setValue(setting: SettingType, value: any) {
    if (!(setting in this._wsSettings)) {
      this._wsSettings[setting] = Object.assign({}, this._settings[setting]);
    }

    this._wsSettings[setting].value = value;
  }

  read() {
    super.read();

    const wsSettingsPath = this._getWorkspaceSettingsPath();
    if (!fs.existsSync(wsSettingsPath)) {
      return;
    }
    try {
      const data = fs.readFileSync(wsSettingsPath);
      const jsonData = JSON.parse(data.toString());

      for (let key in SettingType) {
        if (key in jsonData) {
          const userSetting = this._settings[key];
          if (userSetting.wsOverridable) {
            this._wsSettings[key] = Object.assign({}, userSetting);
            this._wsSettings[key].value = jsonData[key];
          }
        }
      }
    } catch (error) {
      // A damaged file in a folder must not keep the desktop from starting.
      // The message of the error can hold text of the file, and the log can be
      // part of an error report.
      log.warn(`Ignored the settings in ${wsSettingsPath}: not readable`);
    }
  }

  save() {
    const wsSettingsPath = this._getWorkspaceSettingsPath();
    const wsSettings: { [key: string]: any } = {};

    for (let key in SettingType) {
      const setting = this._wsSettings[key];
      if (
        setting &&
        this._settings[key].wsOverridable &&
        this._isDifferentThanUserSetting(key as SettingType)
      ) {
        wsSettings[key] = setting.value;
      }
    }

    // Only persist when workspace-overridable settings differ from user
    // settings; leave existing workspace files untouched otherwise.
    if (Object.keys(wsSettings).length > 0) {
      fs.mkdirSync(path.dirname(wsSettingsPath), { recursive: true });
      fs.writeFileSync(wsSettingsPath, JSON.stringify(wsSettings, null, 2));
    }
  }

  private _isDifferentThanUserSetting(setting: SettingType): boolean {
    if (
      setting in this._settings &&
      setting in this._wsSettings &&
      this._settings[setting].value !== this._wsSettings[setting].value
    ) {
      return true;
    }

    return false;
  }

  private _getWorkspaceSettingsPath(): string {
    return path.join(
      this._workingDirectory,
      '.jupyter',
      'desktop-settings.json'
    );
  }

  private _workingDirectory: string;
  private _wsSettings: { [key: string]: Setting<any> } = {};
}

export function resolveWorkingDirectory(
  workingDirectory: string,
  resetIfInvalid: boolean = true
): string {
  const home = getUserHomeDir();
  let resolved = workingDirectory || '';
  if (!resolved) {
    resolved = home;
    resetIfInvalid = false;
  }

  if (resetIfInvalid) {
    try {
      const stat = fs.lstatSync(resolved);

      if (!stat.isDirectory()) {
        resolved = home;
      }
    } catch (error) {
      resolved = home;
    }
  }

  return resolved;
}

export const userSettings = new UserSettings();
