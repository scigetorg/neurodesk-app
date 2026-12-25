import * as fs from 'fs';
import * as path from 'path';

/** A host directory that a desktop can see. */
export interface IContainerMount {
  hostDirectory: string;
  /** Its folder in Jupyter. The desktop links each mount into its home. */
  jupyterFolder: string;
  /**
   * The real path of the host directory when the desktop started. The desktop
   * keeps that directory, whatever happens to its path later.
   */
  realDirectory?: string;
}

/**
 * The directory that a path leads to now, so that a link that changes later
 * does not matter. A mapped Windows drive keeps its letter.
 */
export function canonicalDirectory(
  directory: string,
  keepDrive = process.platform === 'win32'
): string {
  try {
    const found = keepDrive
      ? fs.realpathSync(directory)
      : fs.realpathSync.native(directory);
    // Node cannot read a name that is not valid UTF-8, but the engine can.
    return found.includes('\ufffd') ? directory : found;
  } catch {
    // The engine creates it.
    return directory;
  }
}

/**
 * The path under which Jupyter shows a host file or folder, or undefined when
 * the desktop cannot see it. Links are resolved first, because a link that
 * leads out of a mount leads nowhere, or somewhere else, in the container. For
 * a desktop that has started, the host path must be a real path already, and
 * still lead to itself: a folder that was replaced meanwhile can hold another
 * file with the same name.
 */
export function toJupyterPath(
  hostPath: string,
  mounts: IContainerMount[],
  hostPlatform: Pick<typeof path, 'isAbsolute' | 'relative' | 'sep'> = path,
  realPath: (path: string) => string = fs.realpathSync.native
): string | undefined {
  for (const { hostDirectory, jupyterFolder, realDirectory } of mounts) {
    let relative: string;
    try {
      if (realDirectory && realPath(hostPath) !== hostPath) {
        return undefined;
      }
      relative = realDirectory
        ? hostPlatform.relative(realDirectory, hostPath)
        : hostPlatform.relative(realPath(hostDirectory), realPath(hostPath));
    } catch {
      continue;
    }
    const parts = relative.split(hostPlatform.sep).filter(Boolean);
    if (parts[0] !== '..' && !hostPlatform.isAbsolute(relative)) {
      return [jupyterFolder, ...parts].join('/');
    }
  }
  return undefined;
}
