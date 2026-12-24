import * as fs from 'fs';
import * as path from 'path';

/** A host directory that a desktop can see. */
export interface IContainerMount {
  hostDirectory: string;
  /** Its folder in Jupyter. The desktop links each mount into its home. */
  jupyterFolder: string;
}

/**
 * The path under which Jupyter shows a host file or folder, or undefined when
 * the desktop cannot see it. Links are resolved first, because a link that
 * leads out of a mount leads nowhere, or somewhere else, in the container.
 */
export function toJupyterPath(
  hostPath: string,
  mounts: IContainerMount[],
  hostPlatform: Pick<typeof path, 'isAbsolute' | 'relative' | 'sep'> = path,
  realPath: (path: string) => string = fs.realpathSync.native
): string | undefined {
  for (const { hostDirectory, jupyterFolder } of mounts) {
    let relative: string;
    try {
      relative = hostPlatform.relative(
        realPath(hostDirectory),
        realPath(hostPath)
      );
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
