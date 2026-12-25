// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import * as path from 'path';
import * as fs from 'fs';
import * as semver from 'semver';
import log from 'electron-log';
import { AddressInfo, createServer, Socket } from 'net';
import { app, nativeTheme, shell } from 'electron';
import { execFileSync, spawn } from 'child_process';

export const DarkThemeBGColor = '#212121';
export const LightThemeBGColor = '#ffffff';

export interface ISaveOptions {
  id: string;
  raw: string;
}

export function isDevMode(): boolean {
  return !app.isPackaged;
}

export function getAppDir(): string {
  let appDir = app.getAppPath();
  if (!isDevMode()) {
    appDir = path.dirname(appDir);
  }

  return appDir;
}

export function getUserHomeDir(): string {
  return app.getPath('home');
}

/** Replace a "~" at the start, as a shell does. */
export function expandHome(folder: string): string {
  return folder.replace(
    process.platform === 'win32' ? /^~(?=$|[\\/])/ : /^~(?=$|\/)/,
    () => getUserHomeDir()
  );
}

/** Whether the path has a ".." in it. "\\" is part of a name except on Windows. */
export function hasParentStep(folder: string): boolean {
  const separator = process.platform === 'win32' ? /[\\/]/ : '/';
  return folder.split(separator).includes('..');
}

/**
 * The folder that the setting names, without links. '' if there is none.
 * realpathSync() would drop "link/.." before it follows the link, and so find
 * another folder. On Windows that is right, and the drive letter stays.
 */
export function findDirectory(setting: string): string {
  const folder = expandHome(setting || '');
  if (!path.isAbsolute(folder)) {
    return '';
  }
  try {
    const found =
      process.platform === 'win32'
        ? fs.realpathSync(folder)
        : fs.realpathSync.native(folder);
    // A name that isn't valid UTF-8 comes back changed, and can then be the name
    // of another folder.
    const isSame = folderId(found) === folderId(folder);
    return isSame && fs.statSync(found).isDirectory() ? found : '';
  } catch {
    return '';
  }
}

/**
 * The folder without "..", or '' if it isn't clear which one is meant: for
 * "link/.." the engines drop both, the system follows the link first. A step
 * that doesn't exist yet can be no link.
 */
export function dropParentSteps(folder: string): string {
  if (!hasParentStep(folder)) {
    return folder;
  }
  if (!path.isAbsolute(folder)) {
    return '';
  }
  if (process.platform === 'win32') {
    return path.normalize(folder);
  }
  let clean = '/';
  for (const step of folder.split('/')) {
    if (step !== '..') {
      clean = path.join(clean, step);
      continue;
    }
    const parent = path.dirname(clean);
    const found = findDirectory(parent);
    if (
      !isMissing(clean) &&
      (!found || findDirectory(`${clean}/..`) !== found)
    ) {
      return '';
    }
    clean = parent;
  }
  return clean;
}

function isMissing(file: string): boolean {
  try {
    fs.lstatSync(file);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

/** The same for every name of a folder. '' if the system has none. */
function folderId(folder: string): string {
  try {
    const { dev, ino } = fs.statSync(folder, { bigint: true });
    return ino > 0 ? `${dev}:${ino}` : '';
  } catch {
    return '';
  }
}

/** Whether the folder is the home folder or holds it, under any name. */
export function holdsHome(folder: string): boolean {
  const id = folderId(folder);
  const home = getUserHomeDir();
  // If the home folder is a link, the folders above both names lead to it.
  for (let parent of [findDirectory(home) || home, home]) {
    for (;;) {
      if (
        path.relative(parent, folder) === '' ||
        (id && id === folderId(parent))
      ) {
        return true;
      }
      if (path.dirname(parent) === parent) {
        break;
      }
      parent = path.dirname(parent);
    }
  }
  return false;
}

/**
 * The folder to share with the desktop as additional directory. '' if there is
 * none, or if it would share the whole home folder.
 */
export function findAdditionalDirectory(setting: string): string {
  const folder = findDirectory(setting);
  return folder && !holdsHome(folder) ? folder : '';
}

/** Say what is wrong with a folder that findAdditionalDirectory() refuses. */
export function describeRefusedDirectory(setting: string): string {
  return findDirectory(setting)
    ? 'would share your whole home folder'
    : 'was not found or is not a folder';
}

/**
 * Create a folder with the given mode. One that exists stays as it is, also if
 * something else creates it at the same moment. So no chmod() afterwards: it
 * could reach a folder that has taken the place of the new one.
 */
export function createDirectory(directory: string, mode?: number): void {
  try {
    fs.lstatSync(directory);
    return;
  } catch {
    // It doesn't exist yet.
  }
  const parent = path.dirname(directory);
  // Windows refuses to create a drive, such as C:/, also if it exists.
  if (!fs.existsSync(parent)) {
    fs.mkdirSync(parent, { recursive: true });
  }
  const umask = mode === undefined ? undefined : process.umask(0);
  try {
    fs.mkdirSync(directory, mode);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      throw error;
    }
  } finally {
    if (umask !== undefined) {
      process.umask(umask);
    }
  }
}

export function getUserDataDir(): string {
  const userDataDir = app.getPath('userData');

  if (!fs.existsSync(userDataDir)) {
    try {
      fs.mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
    } catch (error) {
      log.error(error);
    }
  }

  return userDataDir;
}

/**
 * Write a user configuration or state file with owner-only permissions
 * (0o600 on POSIX). Also chmods best-effort if the file already existed.
 */
export function writePrivateFileSync(filePath: string, data: string): void {
  fs.writeFileSync(filePath, data, { encoding: 'utf8', mode: 0o600 });
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(filePath, 0o600);
    } catch {
      // Best-effort on filesystems without POSIX permissions
    }
  }
}

/**
 * Defense-in-depth CSP for internal data: HTML views (dialogs, progress,
 * welcome, titlebar). Blocks network requests, remote scripts, framing,
 * plugins, base-URI hijacking, and form navigation.
 */
export const INTERNAL_VIEW_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none';";

const DARWIN_FALLBACK_PATH_ENTRIES = [
  '/opt/homebrew/bin',
  '/opt/homebrew/sbin',
  '/usr/local/bin',
  '/usr/bin',
  '/bin',
  '/usr/sbin',
  '/sbin'
];

const SHELL_ENV_BOUNDARY = '__SCIGET_SHELL_ENV_BOUNDARY__';

export interface IFixDarwinPathOptions {
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  execFileSyncFn?: typeof execFileSync;
}

/**
 * Resolve the user's login-shell PATH on macOS so GUI-launched apps can find
 * Docker/Podman binaries (e.g. Homebrew, Rancher Desktop, OrbStack).
 * Replaces the deprecated `fix-path` package (which pulled in vulnerable
 * `cross-spawn@4.x` and appended relative `./node_modules/.bin`).
 */
export function fixDarwinPath(options: IFixDarwinPathOptions = {}): void {
  const platform = options.platform ?? process.platform;
  if (platform !== 'darwin') {
    return;
  }

  const env = options.env ?? process.env;
  const runFileSync = options.execFileSyncFn ?? execFileSync;
  const shellBin =
    env.SHELL && path.isAbsolute(env.SHELL) ? env.SHELL : '/bin/zsh';

  let resolvedPath = '';
  try {
    const raw = runFileSync(
      shellBin,
      ['-ilc', `echo ${SHELL_ENV_BOUNDARY}; env; echo ${SHELL_ENV_BOUNDARY}`],
      {
        encoding: 'utf8',
        timeout: 5000,
        stdio: ['ignore', 'pipe', 'ignore'],
        env: { ...env, DISABLE_AUTO_UPDATE: 'true' }
      }
    );
    const parts = String(raw).split(SHELL_ENV_BOUNDARY);
    if (parts.length >= 3) {
      // Strip ANSI CSI escape sequences emitted by interactive shell profiles.
      const cleaned = parts[1].replace(/\u001b\[[0-9;]*[a-zA-Z]/g, '');
      const pathLine = cleaned
        .split(/\r?\n/)
        .find(line => line.startsWith('PATH='));
      if (pathLine) {
        resolvedPath = pathLine.slice('PATH='.length).trim();
      }
    }
  } catch {
    // Fall back to standard macOS binary locations below.
  }

  if (resolvedPath) {
    env.PATH = resolvedPath;
    return;
  }

  const existing = (env.PATH || '').split(':').filter(Boolean);
  const merged = [...existing];
  for (const entry of DARWIN_FALLBACK_PATH_ENTRIES) {
    if (!merged.includes(entry)) {
      merged.push(entry);
    }
  }
  env.PATH = merged.join(':');
}

export function getSchemasDir(): string {
  return path.normalize(path.join(getAppDir(), './build/schemas'));
}

export function isDarkTheme(themeType: string) {
  if (themeType === 'light') {
    return false;
  } else if (themeType === 'dark') {
    return true;
  } else {
    return nativeTheme.shouldUseDarkColors;
  }
}

// data:, about:blank and other opaque sources serialize to the literal "null"
// origin, which must never be treated as a real origin.
function originOf(url: string | undefined | null): string | null {
  if (!url) {
    return null;
  }
  try {
    const { origin } = new URL(url);
    return origin === 'null' ? null : origin;
  } catch {
    return null;
  }
}

/**
 * Strict same-origin check between two URLs. False when either URL is absent,
 * unparseable, or has an opaque origin. Never throws.
 */
export function isSameServerOrigin(
  senderUrl: string | undefined | null,
  serverUrl: string | undefined | null
): boolean {
  const sender = originOf(senderUrl);
  const server = originOf(serverUrl);
  return sender !== null && server !== null && sender === server;
}

/**
 * Escape untrusted text before interpolating it into an HTML template string.
 */
export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Allow only http: and https: URLs with a non-empty hostname.
 */
export function isAllowedHttpUrl(rawUrl: unknown): boolean {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      parsed.hostname !== ''
    );
  } catch {
    return false;
  }
}

/**
 * Format a URL for logging without leaking query parameters, fragments,
 * or embedded userinfo credentials.
 */
export function redactUrlForLog(rawUrl: string | URL): string {
  try {
    const parsed = typeof rawUrl === 'string' ? new URL(rawUrl) : rawUrl;
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } catch {
    return '<invalid-url>';
  }
}

/**
 * Prevent internal app views (dialogs, progress, welcome, titlebar) from
 * navigating to remote/local origins with their privileged preload attached.
 * Safe http(s) links are handed off to the OS browser instead.
 */
export function attachInternalViewNavigationGuard(
  webContents: Electron.WebContents
): void {
  const openExternalIfHttp = (rawUrl: string): void => {
    if (isAllowedHttpUrl(rawUrl)) {
      void shell.openExternal(new URL(rawUrl).href);
    }
  };

  webContents.on('will-navigate', (event, url) => {
    event.preventDefault();
    openExternalIfHttp(url);
  });

  if (typeof webContents.setWindowOpenHandler === 'function') {
    webContents.setWindowOpenHandler(({ url }) => {
      openExternalIfHttp(url);
      return { action: 'deny' };
    });
  }

  webContents.on('will-attach-webview', event => {
    event.preventDefault();
  });
}

const ALLOWED_WEB_PERMISSIONS = new Set<string>([
  'clipboard-sanitized-write',
  'clipboard-read',
  'fullscreen'
]);

/**
 * Explicit allowlist for Chromium browser permissions requested by JupyterLab
 * or remote servers. Denies camera/mic, geolocation, USB/HID/serial, MIDI,
 * notifications, and non-http(s) origins by default.
 */
export function isPermissionAllowed(
  permission: string,
  requestingUrl: string | undefined | null
): boolean {
  return (
    ALLOWED_WEB_PERMISSIONS.has(permission) && isAllowedHttpUrl(requestingUrl)
  );
}

/**
 * Install deny-by-default permission request and check handlers on a session.
 */
export function configureSessionPermissions(ses: Electron.Session): void {
  const isAllowedForWebContents = (
    webContents: Electron.WebContents | null | undefined,
    permission: string,
    requestingUrl: string | undefined | null
  ): boolean => {
    const pageUrl = webContents?.getURL?.();
    const targetUrl = requestingUrl || pageUrl;
    if (!isPermissionAllowed(permission, targetUrl)) {
      return false;
    }
    // Block cross-origin iframes (e.g. embedded notebook outputs) from
    // inheriting clipboard or fullscreen permissions from the host page.
    if (isAllowedHttpUrl(pageUrl)) {
      return isSameServerOrigin(targetUrl, pageUrl);
    }
    return true;
  };

  ses.setPermissionRequestHandler(
    (webContents, permission, callback, details) => {
      callback(
        isAllowedForWebContents(webContents, permission, details?.requestingUrl)
      );
    }
  );

  ses.setPermissionCheckHandler((webContents, permission, requestingOrigin) => {
    return isAllowedForWebContents(webContents, permission, requestingOrigin);
  });
}

export function clearSession(session: Electron.Session): Promise<void> {
  return new Promise((resolve, reject) => {
    try {
      Promise.all([
        session.clearCache(),
        session.clearAuthCache(),
        session.clearStorageData(),
        session.flushStorageData()
      ]).then(() => {
        resolve();
      });
    } catch (error) {
      reject();
    }
  });
}

export function isPortInUse(port: number): Promise<boolean> {
  return new Promise<boolean>((resolve, reject) => {
    let inUse = false;
    const socket = new Socket();
    socket.setTimeout(200);
    socket.once('error', err => {
      inUse = false;
      socket.destroy();
    });
    socket.on('timeout', () => {
      inUse = false;
      socket.destroy();
    });
    socket.on('connect', () => {
      inUse = true;
      socket.destroy();
    });
    socket.on('close', exception => {
      resolve(inUse);
    });
    socket.connect({ port: port, host: '127.0.0.1' });
  });
}

export function getFreePort(): Promise<number> {
  return new Promise<number>(resolve => {
    const getPort = () => {
      const server = createServer(socket => {
        socket.write('Echo server\r\n');
        socket.pipe(socket);
      });

      server.on('error', function (e) {
        getPort();
      });
      server.on('listening', function (e: any) {
        const port = (server.address() as AddressInfo).port;
        server.close();

        resolve(port);
      });

      server.listen(0, '127.0.0.1');
    };

    getPort();
  });
}

export async function waitForDuration(duration: number): Promise<boolean> {
  return new Promise(resolve => {
    setTimeout(() => {
      resolve(false);
    }, duration);
  });
}

/**
 * Wait for a function to finish for max. timeout milliseconds (copied from galata)
 *
 * @param fn Function
 * @param timeout Timeout
 */
export async function waitForFunction(
  fn: () => boolean,
  timeout?: number
): Promise<void> {
  return new Promise((resolve, reject) => {
    let checkTimer: NodeJS.Timeout = null;
    let timeoutTimer: NodeJS.Timeout = null;
    const check = async () => {
      checkTimer = null;
      if (await Promise.resolve(fn())) {
        if (timeoutTimer) {
          clearTimeout(timeoutTimer);
        }
        resolve();
      } else {
        checkTimer = setTimeout(check, 200);
      }
    };

    void check();

    if (timeout) {
      timeoutTimer = setTimeout(() => {
        timeoutTimer = null;
        if (checkTimer) {
          clearTimeout(checkTimer);
        }
        reject(new Error('Timed out waiting for condition to be fulfilled.'));
      }, timeout);
    }
  });
}

// remove alpha / beta suffixes
export function versionWithoutSuffix(version: string) {
  return `${semver.major(version, { loose: true })}.${semver.minor(version, {
    loose: true
  })}.${semver.patch(version, { loose: true })}`;
}

export function getLogFilePath(processType: 'main' | 'renderer' = 'main') {
  switch (process.platform) {
    case 'win32':
      return path.join(getUserDataDir(), `\\logs\\${processType}.log`);
    case 'darwin':
      return path.join(
        getUserHomeDir(),
        `/Library/Logs/neurodeskapp/${processType}.log`
      );
    default:
      return path.join(
        getUserHomeDir(),
        `/.config/neurodeskapp/logs/${processType}.log`
      );
  }
}

export interface ISetupCliSymlinksOptions {
  platform?: NodeJS.Platform;
  targetPath: string;
  symlinkPath?: string;
  legacyPath?: string;
}

function ensureSymlink(target: string, linkPath: string): void {
  if (fs.existsSync(linkPath)) {
    return;
  }

  // Remove a dangling symlink (e.g. pointing to a renamed/removed app bundle)
  try {
    const stat = fs.lstatSync(linkPath);
    if (stat.isSymbolicLink()) {
      fs.unlinkSync(linkPath);
    }
  } catch {
    // Link path does not exist at all
  }

  fs.symlinkSync(target, linkPath);
}

/**
 * Create macOS CLI symlinks in /usr/local/bin when writable, without failing
 * loudly on managed/Apple Silicon systems where /usr/local/bin is root-owned
 * or absent.
 */
export function setupCliSymlinks(options: ISetupCliSymlinksOptions): void {
  const {
    platform = process.platform,
    targetPath,
    symlinkPath = '/usr/local/bin/scigetapp',
    legacyPath = '/usr/local/bin/neurodeskapp'
  } = options;

  if (platform !== 'darwin' || !fs.existsSync(targetPath)) {
    return;
  }

  // After a DMG install, mode may reset — ensure CLI script is executable
  // independently of whether /usr/local/bin is writable.
  try {
    fs.chmodSync(targetPath, 0o755);
  } catch (error) {
    log.warn(`Could not set executable permissions on ${targetPath}: ${error}`);
  }

  if (fs.existsSync(symlinkPath) && fs.existsSync(legacyPath)) {
    return;
  }

  const binDir = path.dirname(symlinkPath);
  try {
    fs.accessSync(binDir, fs.constants.W_OK);
  } catch {
    log.warn(
      `Skipping CLI symlink setup: ${binDir} does not exist or is not writable`
    );
    return;
  }

  try {
    ensureSymlink(targetPath, symlinkPath);
    // Backward-compatible alias so "neurodeskapp" still works
    ensureSymlink(symlinkPath, legacyPath);
  } catch (error) {
    log.warn(`Could not create CLI symlinks in ${binDir}: ${error}`);
  }
}

/**
 * Windows looks for a program in the current folder first, and that can be the
 * folder of an opened file. With this variable it uses only the PATH.
 */
export function ignoreProgramsInCurrentFolder(): void {
  if (process.platform === 'win32') {
    process.env.NoDefaultCurrentDirectoryInExePath = '1';
  }
}

export function customRelaunch(): void {
  // Pass PID and argv as positional parameters rather than interpolating
  // process.argv into a shell string (prevents command injection via filenames).
  const script =
    'while kill -0 "$1" 2>/dev/null; do sleep 0.1; done; shift; exec "$@"';
  const child = spawn(
    'sh',
    ['-c', script, '_', String(process.pid), ...process.argv],
    {
      shell: false,
      detached: true,
      stdio: 'ignore'
    }
  );
  child.unref();
}
