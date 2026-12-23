import * as fs from 'fs';
import * as path from 'path';

/** Folder under the app's userData that holds one cache per working directory. */
export const CRUMBLECRACKER_CACHE_DIR = 'crumblecracker';

const WORKSPACE_PREFIX = 'workspace-';

/**
 * Image data inside one workspace cache, relative to it. These paths follow the
 * layout of the CrumbleCracker backend pinned in
 * .github/actions/build-crumblecracker/action.yml; recheck them when that pin
 * moves.
 *
 * - oci: downloaded blobs and unpacked layers
 * - images/ndappx: the image tree the VM boots from (hard links into oci, so
 *   both must go before any space is freed)
 * - headless/images: reference -> digest index; the backend re-validates each
 *   entry against the image store, so it is only dropped to avoid stale files
 *
 * Deliberately kept: images/_homes (persistent guest home folders on Linux and
 * macOS) and runtime (the guest kernel, small and image independent).
 */
export const CRUMBLECRACKER_IMAGE_PATHS = [
  'oci',
  path.join('images', 'ndappx'),
  path.join('headless', 'images')
];

export interface ICrumbleCrackerCacheClearResult {
  /** Workspace caches that were cleaned. */
  workspaces: number;
  /** Bytes freed, counting each hard-linked file once. */
  freedBytes: number;
  /** Paths that could not be removed, with the reason. */
  errors: string[];
}

/**
 * Remove the downloaded image data from every workspace cache under root,
 * keeping persistent home folders. The caller must make sure no CrumbleCracker
 * backend is running: it holds these files open.
 */
export async function clearCrumbleCrackerImageCache(
  root: string
): Promise<ICrumbleCrackerCacheClearResult> {
  const result: ICrumbleCrackerCacheClearResult = {
    workspaces: 0,
    freedBytes: 0,
    errors: []
  };

  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(root, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return result;
    }
    throw error;
  }

  const seenInodes = new Set<string>();
  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(WORKSPACE_PREFIX)) {
      continue;
    }
    const workspace = path.join(root, entry.name);
    let cleaned = false;
    for (const relative of CRUMBLECRACKER_IMAGE_PATHS) {
      const target = path.join(workspace, relative);
      if (!fs.existsSync(target)) {
        continue;
      }
      result.freedBytes += await diskUsage(target, seenInodes);
      try {
        await fs.promises.rm(target, { recursive: true, force: true });
        cleaned = true;
      } catch (error) {
        result.errors.push(`${target}: ${(error as Error).message}`);
      }
    }
    if (cleaned) {
      result.workspaces++;
    }
  }
  return result;
}

/** Size of a tree, counting each inode once (layers are hard-linked). */
async function diskUsage(target: string, seen: Set<string>): Promise<number> {
  let stat: fs.Stats;
  try {
    stat = await fs.promises.lstat(target);
  } catch {
    return 0;
  }
  if (stat.isDirectory()) {
    let total = 0;
    let names: string[] = [];
    try {
      names = await fs.promises.readdir(target);
    } catch {
      return 0;
    }
    for (const name of names) {
      total += await diskUsage(path.join(target, name), seen);
    }
    return total;
  }
  // Some filesystems report no inode number; count those files every time.
  if (stat.ino) {
    const key = `${stat.dev}:${stat.ino}`;
    if (seen.has(key)) {
      return 0;
    }
    seen.add(key);
  }
  return stat.size;
}
