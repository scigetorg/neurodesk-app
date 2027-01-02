import { spawn } from 'child_process';
import * as os from 'os';
import * as path from 'path';
import log from 'electron-log';

const PATH_START_MARKER = '__SCIGET_PATH_START__';
const PATH_END_MARKER = '__SCIGET_PATH_END__';
const SHELL_PROBE_TIMEOUT_MS = 10000;
const MAX_PROBE_STDOUT_BYTES = 1024 * 1024;

let discoveryPromise: Promise<void> | null = null;

/**
 * Common binary locations on macOS/Linux that packaged GUI apps frequently miss
 * when launched from Finder / desktop entries.
 */
export function getFallbackPathEntries(
  platform: NodeJS.Platform = process.platform,
  homeDir: string = os.homedir()
): string[] {
  if (platform === 'win32') {
    return [];
  }
  const entries = [
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
    path.posix.join(homeDir, '.docker', 'bin')
  ];
  if (platform === 'darwin') {
    entries.unshift('/opt/homebrew/bin', '/opt/homebrew/sbin');
  }
  return entries;
}

/** Merge PATH entries while preserving order and deduplicating entries. */
export function mergePathEntries(
  primary: string | undefined,
  secondary: string[],
  delimiter: string = path.delimiter
): string {
  const seen = new Set<string>();
  const result: string[] = [];
  const push = (entry: string) => {
    const trimmed = entry.trim();
    if (!trimmed || seen.has(trimmed)) {
      return;
    }
    seen.add(trimmed);
    result.push(trimmed);
  };

  if (primary) {
    for (const entry of primary.split(delimiter)) {
      push(entry);
    }
  }
  for (const entry of secondary) {
    push(entry);
  }
  return result.join(delimiter);
}

/** Extract the PATH string printed between our sentinel markers. */
export function extractPathMarker(stdout: string): string | null {
  const start = stdout.indexOf(PATH_START_MARKER);
  if (start === -1) {
    return null;
  }
  const valueStart = start + PATH_START_MARKER.length;
  const end = stdout.indexOf(PATH_END_MARKER, valueStart);
  if (end === -1) {
    return null;
  }
  const value = stdout.slice(valueStart, end).trim();
  return value.length > 0 ? value : null;
}

/**
 * Probe the user's login shell PATH with closed stdin and an independent
 * SIGKILL deadline. Interactive shells (`bash -ic`) ignore SIGTERM, so
 * relying on `execFile`'s default SIGTERM timeout can hang indefinitely.
 */
export function probeLoginShellPath(
  shellPath: string,
  timeoutMs: number
): Promise<string | null> {
  return new Promise(resolve => {
    let settled = false;
    let stdout = '';
    let timer: NodeJS.Timeout | undefined;
    const command = `printf '%s%s%s' '${PATH_START_MARKER}' "$PATH" '${PATH_END_MARKER}'`;

    const finish = (value: string | null) => {
      if (settled) {
        return;
      }
      settled = true;
      if (timer) {
        clearTimeout(timer);
      }
      resolve(value);
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(shellPath, ['-ilc', command], {
        stdio: ['ignore', 'pipe', 'ignore'],
        env: {
          ...process.env,
          // Avoid interactive prompts from shell plugins during probe
          DISABLE_AUTO_UPDATE: 'true'
        }
      });
    } catch (error) {
      log.warn(
        `Login shell PATH probe (${shellPath}) failed to spawn: ${error}`
      );
      finish(null);
      return;
    }

    timer = setTimeout(() => {
      log.warn(
        `Login shell PATH probe (${shellPath}) timed out after ${timeoutMs}ms; killing with SIGKILL`
      );
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore if already exited
      }
      finish(null);
    }, timeoutMs);
    timer.unref();

    child.stdout?.on('data', chunk => {
      if (stdout.length < MAX_PROBE_STDOUT_BYTES) {
        stdout += chunk.toString('utf8');
      }
    });

    child.once('error', error => {
      log.warn(`Login shell PATH probe (${shellPath}) error: ${error.message}`);
      finish(null);
    });

    child.once('close', code => {
      if (code !== 0) {
        log.warn(
          `Login shell PATH probe (${shellPath}) exited with code ${code}`
        );
        finish(null);
        return;
      }
      finish(extractPathMarker(stdout));
    });
  });
}

/**
 * Start asynchronous login-shell PATH discovery on macOS/Linux without blocking
 * Electron startup. Immediately ensures common CLI directories are on PATH as
 * a safe baseline while the login shell probe runs in the background.
 */
export function startShellEnvDiscovery(
  timeoutMs: number = SHELL_PROBE_TIMEOUT_MS
): Promise<void> {
  if (discoveryPromise) {
    return discoveryPromise;
  }

  if (process.platform === 'win32') {
    discoveryPromise = Promise.resolve();
    return discoveryPromise;
  }

  // Apply standard fallback entries synchronously (fast, no I/O) so anything
  // launched immediately still sees Homebrew/Docker/system binaries.
  const delimiter = path.posix.delimiter;
  const fallbacks = getFallbackPathEntries(process.platform);
  process.env.PATH = mergePathEntries(process.env.PATH, fallbacks, delimiter);

  const shellPath =
    process.env.SHELL ||
    (process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash');

  discoveryPromise = probeLoginShellPath(shellPath, timeoutMs)
    .then(shellPathValue => {
      if (shellPathValue) {
        const existing = (process.env.PATH || '').split(delimiter);
        process.env.PATH = mergePathEntries(
          shellPathValue,
          [...existing, ...fallbacks],
          delimiter
        );
        log.debug('Updated PATH from user login shell');
      }
    })
    .catch(error => {
      log.warn(`Shell PATH discovery error: ${error}`);
    });

  return discoveryPromise;
}

/**
 * Wait for background login-shell PATH discovery (if started) before launching
 * container engines so user-installed Docker/Podman binaries are visible.
 */
export async function ensureShellEnvReady(): Promise<void> {
  if (!discoveryPromise) {
    return;
  }
  await discoveryPromise;
}

/** Reset discovery state (for unit tests). */
export function resetShellEnvDiscoveryForTests(): void {
  discoveryPromise = null;
}
