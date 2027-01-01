import { app } from 'electron';
import { defaultStorageMount } from './catalogInstance';
import { SettingType, userSettings } from './settings';
import { getDefaultStorageDirectory } from './storageMount';
import { expandHome } from '../utils';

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
