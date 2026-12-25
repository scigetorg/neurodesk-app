// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import * as path from 'path';
import * as fs from 'fs';
import {
  DEFAULT_WIN_HEIGHT,
  DEFAULT_WIN_WIDTH,
  resolveWorkingDirectory,
  SettingType,
  userSettings
} from './settings';
import { ICLIArguments } from '../tokens';

/**
 * path.resolve(), but ".." after a link leads where the system goes. On
 * Windows, the system itself removes ".." first.
 */
export function resolvePath(folder: string, filePath: string): string {
  if (process.platform === 'win32' || !filePath.split('/').includes('..')) {
    return path.resolve(folder, filePath);
  }
  const fullPath = path.isAbsolute(filePath)
    ? filePath
    : `${path.resolve(folder)}/${filePath}`;
  try {
    return fs.realpathSync.native(fullPath);
  } catch {
    // Missing. path.resolve() could lead to another file that exists.
    return fullPath;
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
  /** Absolute paths, so that they do not depend on the working directory. */
  filesToOpen: string[] = [];
  containerConfigName: string = '';
  imageVersion: string = '';
  lastOpened: Date = new Date();
  /** Whether the user named the folder or files when the app started. */
  isFromCommandLine = false;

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
    if (filesToOpen) {
      sessionConfig.setFilesToOpen(filesToOpen);
    }
    sessionConfig.containerConfigName = containerConfigName || '';
    sessionConfig.imageVersion = imageVersion || '';

    return sessionConfig;
  }

  static createLocalForFilesOrFolders(fileOrFolders?: string[]) {
    const folders: string[] = [];
    const files: string[] = [];

    fileOrFolders.forEach(filePath => {
      try {
        const stat = fs.statSync(filePath);

        if (stat.isFile()) {
          files.push(filePath);
        } else if (stat.isDirectory()) {
          folders.push(filePath);
        }
      } catch (error) {
        console.error('Failed to get info for selected files');
      }
    });

    if (files.length > 0) {
      return SessionConfig.createLocal(path.dirname(files[0]), files);
    } else if (folders.length > 0) {
      return SessionConfig.createLocal(folders[0]);
    }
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

  static createFromArgs(cliArgs: ICLIArguments) {
    let workingDir = cliArgs.workingDir;
    let fileOrFolders: string[] = [];

    try {
      let skipFilePaths = false;
      if (workingDir) {
        workingDir = resolvePath(cliArgs.cwd, workingDir as string);
        if (!fs.existsSync(workingDir as string)) {
          workingDir = null;
          skipFilePaths = true;
        }
      }

      if (!skipFilePaths) {
        for (let filePath of cliArgs._) {
          if (workingDir) {
            filePath = resolvePath(workingDir as string, filePath.toString());
            if (fs.existsSync(filePath)) {
              fileOrFolders.push(filePath);
            }
          } else {
            filePath = resolvePath(cliArgs.cwd, filePath.toString());
            fileOrFolders.push(filePath);
          }
        }
      }
    } catch (error) {
      return;
    }

    if (!(workingDir || fileOrFolders.length > 0)) {
      return;
    }

    const sessionConfig = workingDir
      ? SessionConfig.createLocal(workingDir as string, fileOrFolders)
      : SessionConfig.createLocalForFilesOrFolders(fileOrFolders);
    if (sessionConfig) {
      sessionConfig.isFromCommandLine = true;
    }
    return sessionConfig;
  }

  get isRemote(): boolean {
    return this.remoteURL !== '';
  }

  get resolvedWorkingDirectory(): string {
    return resolveWorkingDirectory(this.workingDirectory);
  }

  setFilesToOpen(filePaths: string[]) {
    this.filesToOpen = [];

    for (const filePath of filePaths) {
      const fullPath = this._absolutePath(filePath);
      try {
        const stats = fs.statSync(fullPath);
        if (stats.isFile()) {
          this.filesToOpen.push(fullPath);
        }
      } catch (error) {
        console.log('Failed to get file info', error);
      }
    }
  }

  // Not the resolved directory: that is the home folder when this one is a link
  // or missing, and another file with the same name may be there.
  private _absolutePath(filePath: string): string {
    return resolvePath(
      this.workingDirectory || this.resolvedWorkingDirectory,
      filePath
    );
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
      // Older versions saved paths relative to the working directory.
      this.filesToOpen = jsonData.filesToOpen
        .filter(Boolean)
        .map((file: string) => this._absolutePath(file));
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
