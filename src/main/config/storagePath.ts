import { app } from 'electron';
import log from 'electron-log';
import * as path from 'path';
import { defaultStorageMount } from './catalogInstance';
import { EngineType, KeyValueMap, SettingType, userSettings } from './settings';
import { getDefaultStorageDirectory } from './storageMount';
import { showNotice } from '../noticedialog/noticedialog';
import {
  dropParentSteps,
  expandHome,
  findShellSign,
  hasOtherHome,
  hasUnreadHome,
  isControlSign
} from '../utils';

export function getNeurodesktopStoragePath(): string {
  const custom = userSettings.getValue(
    SettingType.neurodesktopStorageDirectory
  );
  if (custom) {
    return expandHome(custom);
  }
  return getDefaultStorageDirectory(
    process.platform,
    defaultStorageMount(),
    app.getPath('home')
  );
}

/** The default folder has no name that a user typed, so it is never refused. */
function checkStorageSigns(
  setting: string,
  defaultFolder: string,
  serverEnvVars: KeyValueMap | undefined,
  engine: EngineType
): void {
  if (hasOtherHome(setting, serverEnvVars)) {
    throw new Error(
      `The storage directory "${setting}" can't be used, because the environment variables in the settings name another home folder. Open the settings and enter the full path of the folder.`
    );
  }
  if (hasUnreadHome(setting, engine)) {
    throw new Error(
      `The storage directory "${setting}" can't be used, because earlier versions did not find your home folder with it and used another folder. Open the settings and enter the full path of the folder.`
    );
  }
  if (!expandHome(setting).trim()) {
    throw new Error(
      `The storage directory "${setting}" can't be used, because it names no folder. Open the settings and enter the full path of a folder, or leave the field empty for the default folder.`
    );
  }
  const sign = findShellSign(setting, engine);
  const quoted = `"${setting.trim()}"`;
  const canBeQuoted =
    !isControlSign(sign) &&
    path.isAbsolute(expandHome(setting)) &&
    !findShellSign(quoted, engine) &&
    !hasUnreadHome(quoted, engine);
  if (sign && expandHome(setting) !== defaultFolder) {
    throw new Error(
      `The storage directory "${setting}" can't be used because of the sign ${
        isControlSign(sign)
          ? 'for a tab, a new line or something else that is not visible'
          : sign.replace(/^ '?-/, '- after a space')
      } in it: earlier versions could take it for another folder. Open the settings and enter the full path of a folder without this sign, or leave the field empty for the default folder. If the sign is in the name of your home folder, let the path start with ${
        process.platform === 'win32' ? '%USERPROFILE%' : '~'
      } instead.${
        canBeQuoted
          ? ' If it belongs to the name of the folder, put double quotes around the whole path.'
          : ''
      }`
    );
  }
}

/** The storage folder that the user chose. Its path must be clear. */
export function findStorageDirectory(
  setting: string,
  defaultFolder: string,
  serverEnvVars: KeyValueMap | undefined,
  engine: EngineType
): string {
  const folder = expandHome(setting);
  checkStorageSigns(setting, defaultFolder, serverEnvVars, engine);
  const clear = folder && dropParentSteps(folder);
  if (folder && !clear) {
    throw new Error(
      `The storage directory "${setting}" can't be used. Enter its full path without ".." in the settings.`
    );
  }
  return clear;
}

const shownNotices = new Set<string>();

/** Show each notice once, and let the launch go on. */
export function showNotices(notices: string[]): void {
  const message = [...new Set(notices)].filter(
    notice => !shownNotices.has(notice)
  );
  if (message.length === 0) {
    return;
  }
  message.forEach(notice => shownNotices.add(notice));
  log.warn(message.join('\n'));
  showNotice('Folders', message);
}
