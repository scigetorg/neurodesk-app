// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import * as path from 'path';
import * as fs from 'fs';
import { fileURLToPath } from 'url';
import {
  DEFAULT_WIN_HEIGHT,
  DEFAULT_WIN_WIDTH,
  resolveWorkingDirectory,
  SettingType,
  userSettings
} from './settings';
import { ICLIArguments } from '../tokens';

/**
 * The absolute path of a name as given. It keeps "..", because after a link
 * only the system knows where ".." leads.
 */
function absolutePath(name: string, folder: string): string {
  if (/^file:\/\//i.test(name)) {
    // Linux desktops pass a double-clicked file this way.
    try {
      if (process.platform === 'win32') {
        return fileURLToPath(name);
      }
      // Not fileURLToPath: it changes the address before it reads it, for
      // example at "..". What could be read in two ways is not valid here.
      const address = /^file:\/\/(?:localhost)?(\/[^?#\\\0-\x1f]*)$/i.exec(
        name
      );
      return address && !/%2f/i.test(address[1])
        ? decodeURIComponent(address[1])
        : name;
    } catch {
      return name;
    }
  }
  if (process.platform === 'win32') {
    // "D:name" depends on the folder of another process, so it is not valid.
    return /^[a-z]:(?![\\/])/i.test(name) ? name : path.resolve(folder, name);
  }
  return path.isAbsolute(name) ? name : `${folder}/${name}`;
}

/**
 * The real path of a name as given, or undefined when there is none. A name
 * that cannot be read exactly counts as none, as it could be the name of
 * another file or link: an address that is not valid stays as it is, and a name
 * that is not valid UTF-8 has U+FFFD in it.
 */
function realPath(name: string, folder: string): string | undefined {
  const isExact = (filePath: string) =>
    path.isAbsolute(filePath) && !filePath.includes('\ufffd');
  try {
    const given = absolutePath(name, folder);
    const found = isExact(given) ? fs.realpathSync.native(given) : '';
    return isExact(found) ? found : undefined;
  } catch {
    return undefined;
  }
}

export function isFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function isFolder(folderPath: string): boolean {
  try {
    return fs.statSync(folderPath).isDirectory();
  } catch {
    return false;
  }
}

export class SessionConfig {
  x: number = 0;
  y: number = 0;
  width: number = DEFAULT_WIN_WIDTH;
  height: number = DEFAULT_WIN_HEIGHT;
  remoteURL: string = '';
  persistSessionData: boolean = false;
  partition: string = '';
  workingDirectory: string = '';
  /** Real paths, found once where the user's choice enters the app. */
  filesToOpen: string[] = [];
  containerConfigName: string = '';
  imageVersion: string = '';
  lastOpened: Date = new Date();
  /** Whether the user chose the folder or the files for this launch. */
  isChosen = false;
  /** What the user chose, but does not exist or cannot be read. */
  missing: string[] = [];

  url: URL;
  token: string;
  pageConfig: any;
  cookies?: Electron.Cookie[];

  static createLocal(
    workingDirectory?: string,
    filesToOpen?: string[],
    containerConfigName?: string,
    imageVersion?: string
  ): SessionConfig {
    const sessionConfig = new SessionConfig();
    sessionConfig.workingDirectory =
      workingDirectory ||
      userSettings.getValue(SettingType.defaultWorkingDirectory);
    sessionConfig.filesToOpen = [...(filesToOpen ?? [])];
    sessionConfig.containerConfigName = containerConfigName || '';
    sessionConfig.imageVersion = imageVersion || '';

    return sessionConfig;
  }

  /** For a dialog or a double-clicked file, which give absolute paths. */
  static createLocalForFilesOrFolders(
    fileOrFolders: string[] = []
  ): SessionConfig | undefined {
    return SessionConfig._createForChoice(fileOrFolders, process.cwd());
  }

  /**
   * Every choice of the user comes through here. A name that does not lead to
   * a file or a folder is reported, and never looked up anywhere else.
   */
  private static _createForChoice(
    given: string[],
    folder: string,
    workingDirectory?: string
  ): SessionConfig | undefined {
    // An empty name would lead to the folder itself.
    const names = given.filter(Boolean);
    if (names.length === 0 && !workingDirectory) {
      return undefined;
    }
    const files: string[] = [];
    const folders: string[] = [];
    const missing: string[] = [];
    for (const name of names) {
      const found = realPath(name, folder);
      if (found && isFile(found)) {
        files.push(found);
      } else if (found && isFolder(found)) {
        folders.push(found);
      } else {
        missing.push(absolutePath(name, folder));
      }
    }
    const sessionConfig = SessionConfig.createLocal(
      workingDirectory ||
        (files.length > 0 ? path.dirname(files[0]) : folders[0]),
      files
    );
    sessionConfig.isChosen = true;
    sessionConfig.missing = missing;
    return sessionConfig;
  }

  static createRemote(
    remoteURL: string,
    persistSessionData: boolean,
    partition: string
  ): SessionConfig {
    const sessionConfig = new SessionConfig();
    sessionConfig.remoteURL = remoteURL;
    sessionConfig.persistSessionData = persistSessionData !== false;
    if (partition) {
      sessionConfig.partition = partition;
    } else {
      if (sessionConfig.persistSessionData) {
        sessionConfig.partition = `persist:${Date.now()}`;
      } else {
        sessionConfig.partition = `partition:${Date.now()}`;
      }
    }

    return sessionConfig;
  }

  static createFromArgs(cliArgs: ICLIArguments): SessionConfig | undefined {
    const names = cliArgs._.map(String);
    // A second app start may pass null.
    if (cliArgs.workingDir === undefined || cliArgs.workingDir === null) {
      return SessionConfig._createForChoice(names, cliArgs.cwd);
    }
    const workingDir = String(cliArgs.workingDir);
    const found = workingDir && realPath(workingDir, cliArgs.cwd);
    if (found && isFolder(found)) {
      return SessionConfig._createForChoice(names, found, found);
    }
    // Without its folder, a name could lead to another file.
    const sessionConfig = SessionConfig.createLocal();
    sessionConfig.isChosen = true;
    sessionConfig.missing = [
      workingDir ? absolutePath(workingDir, cliArgs.cwd) : '--working-dir'
    ];
    return sessionConfig;
  }

  get isRemote(): boolean {
    return this.remoteURL !== '';
  }

  get resolvedWorkingDirectory(): string {
    return resolveWorkingDirectory(this.workingDirectory);
  }

  deserialize(jsonData: any) {
    if ('x' in jsonData) {
      this.x = jsonData.x;
    }
    if ('y' in jsonData) {
      this.y = jsonData.y;
    }
    if ('width' in jsonData) {
      this.width = jsonData.width;
    }
    if ('height' in jsonData) {
      this.height = jsonData.height;
    }
    if ('lastOpened' in jsonData) {
      this.lastOpened = new Date(jsonData.lastOpened);
    }
    if ('remoteURL' in jsonData) {
      this.remoteURL = jsonData.remoteURL;
    }
    if ('persistSessionData' in jsonData) {
      this.persistSessionData = jsonData.persistSessionData;
    }
    if (this.persistSessionData && 'partition' in jsonData) {
      this.partition = jsonData.partition;
    }
    if ('workingDirectory' in jsonData) {
      this.workingDirectory = jsonData.workingDirectory;
    }
    if ('filesToOpen' in jsonData) {
      // Older versions saved paths relative to the working directory. The
      // resolved directory can be the home folder, with other files.
      const folder = this.workingDirectory || this.resolvedWorkingDirectory;
      this.filesToOpen = jsonData.filesToOpen
        .filter(Boolean)
        .map((file: string) => realPath(file, folder))
        .filter((file?: string) => file && isFile(file));
    }
    if ('imageVersion' in jsonData) {
      this.imageVersion = jsonData.imageVersion;
    }
  }

  serialize(): any {
    const jsonData: any = {
      x: this.x,
      y: this.y,
      width: this.width,
      height: this.height,
      lastOpened: this.lastOpened.toISOString()
    };

    if (this.remoteURL !== '') {
      jsonData.remoteURL = this.remoteURL;
    }

    if (this.persistSessionData === false) {
      jsonData.persistSessionData = this.persistSessionData;
    }

    if (this.persistSessionData) {
      jsonData.partition = this.partition;
    }

    if (this.workingDirectory !== '') {
      jsonData.workingDirectory = this.workingDirectory;
    }

    if (this.filesToOpen.length > 0) {
      jsonData.filesToOpen = [...this.filesToOpen];
    }

    if (this.imageVersion !== '') {
      jsonData.imageVersion = this.imageVersion;
    }

    return jsonData;
  }
}
