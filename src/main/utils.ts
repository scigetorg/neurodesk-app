// Copyright (c) Jupyter Development Team.
// Distributed under the terms of the Modified BSD License.

import * as path from 'path';
import * as fs from 'fs';
import * as semver from 'semver';
import log from 'electron-log';
import { AddressInfo, createServer, Socket } from 'net';
import { app, nativeTheme } from 'electron';
import { spawn } from 'child_process';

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

// Spaces before the path were left to the shell too.
const SPACES = /^[ \t]+/;

/** cmd reads a "'" as a part of the name. */
function findQuotes(setting: string): RegExpExecArray | null {
  return (process.platform === 'win32'
    ? /^(")([^]+)\1$/
    : /^(["'])([^]+)\1$/
  ).exec(setting.replace(SPACES, ''));
}

function withoutQuotes(setting: string): string {
  return findQuotes(setting)?.[2] ?? setting.replace(SPACES, '');
}

function homeAtStart(): RegExp {
  return process.platform === 'win32'
    ? /^(~|%USERPROFILE%)(?=$|[\\/])/i
    : /^(~|\$HOME|\${HOME})(?=$|\/)/;
}

/**
 * Replace the home folder at the start, and quotes around the whole path.
 * Version 2.2.3 left both to the shell.
 */
export function expandHome(setting: string): string {
  return withoutQuotes(setting).replace(homeAtStart(), () => getUserHomeDir());
}

/**
 * Whether the setting starts at the home folder, and the user's own variables
 * name another one. The shell of version 2.2.3 used that one.
 */
export function hasOtherHome(
  setting: string,
  variables: { [name: string]: string }
): boolean {
  const isWin = process.platform === 'win32';
  const homes = Object.keys(variables || {})
    .filter(name => (isWin ? /^USERPROFILE$/i : /^HOME$/).test(name))
    .map(name => variables[name]);
  return (
    homeAtStart().test(withoutQuotes(setting)) &&
    homes.some(home => home !== getUserHomeDir())
  );
}

/**
 * Whether the shell of version 2.2.3 left the home folder at the start unread:
 * cmd a "~", the other shells one in quotes. TinyRange then used a folder with
 * the name "~" in the temporary folder. Docker and Podman did not start.
 */
export function hasUnreadHome(setting: string, engine: string): boolean {
  const quote = findQuotes(setting)?.[1];
  const [home] = homeAtStart().exec(withoutQuotes(setting)) ?? [''];
  const isUnread =
    process.platform === 'win32'
      ? home === '~'
      : quote === "'"
      ? home !== ''
      : quote === '"' && home === '~';
  return engine === 'tinyrange' && isUnread;
}

const RANGE = /\{([-+]?\d+|[a-z])\.\.([-+]?\d+|[a-z])(?:\.\.([-+]?\d+))?\}/gi;

/**
 * A range that bash replaces by one word, such as "{1..1}". It leaves a range
 * with a number of more than 64 bits as it is. With more words than one,
 * version 2.2.3 could not start.
 */
function findOneWordRange(name: string): string {
  const isNumber = (text: string) => /\d/.test(text);
  for (const [range, first, last, step] of name.matchAll(RANGE)) {
    // The bash of macOS knows no steps.
    if (
      isNumber(first) !== isNumber(last) ||
      (step && process.platform === 'darwin')
    ) {
      continue;
    }
    const [from, to, by] = [first, last, step ?? '1'].map(text =>
      isNumber(text)
        ? BigInt(text.replace('+', ''))
        : BigInt(text.charCodeAt(0))
    );
    const isShort = [from, to, by].every(
      value => BigInt.asIntN(64, value) === value
    );
    const size = (value: bigint) => (value < 0 ? -value : value);
    // The bash of macOS then goes on with 32 bits.
    const isOne =
      process.platform === 'darwin'
        ? BigInt.asIntN(32, from) === BigInt.asIntN(32, to)
        : from === to || size(by) > size(to - from);
    if (isShort && isOne) {
      return range;
    }
  }
  return '';
}

/** A tab, a new line and other signs that nobody sees. */
export function isControlSign(sign: string): boolean {
  return sign < ' ' || sign === '\x7f';
}

/** Names that earlier versions replaced in a storage setting too. */
const PLACEHOLDER = /\{(storageMount|additionalDir|imageRegistry|volume_mount|macAddress|podmanNetworkOpts|containerName)\}/;

/** bash also replaces the "~" in a name such as "a=~/b" or "a=b:~/c". */
const ASSIGNED_HOME = /^[a-z_]\w*(\[[^]*\])?\+?=([^]*:)?~/i;

/**
 * A sign in a storage setting for which the shell of version 2.2.3 may have
 * found another folder. '' if that version used the name as it is, or could not
 * start with it at all. The name of the home folder was never read.
 */
export function findShellSign(setting: string, engine: string): string {
  const quote = findQuotes(setting)?.[1];
  const path = withoutQuotes(setting);
  const name = path.replace(homeAtStart(), '');
  // The shells read these in many ways, and hardly any folder has one.
  const controlSign = [...name].find(isControlSign);
  if (controlSign) {
    return controlSign;
  }
  let signs: RegExp;
  if (process.platform === 'win32') {
    // cmd keeps a quoted "^" in some lines. But version 2.2.3 quit at its start
    // if there were quotes, because Windows can't create a folder with them.
    signs = quote ? /["%!^]|\$(?=[$&`'])/ : /["%!^]|\$(?=[$&`'])| -(?=\S)/;
  } else if (quote === "'") {
    signs = /'|\$(?=[$&`])/;
  } else if (quote === '"') {
    signs = /["`]|\\(?=["$`\\])|\$(?=[\w{([@*#?!$&'-])/;
  } else {
    // One "'" alone has no end, so version 2.2.3 did not start.
    // "<" and ">" were never read as a part of the name.
    signs = /["`\\<>]|'(?=[^]*')|\$(?=[\w{([@*#?!$&'-])/;
    // Nor was a name with a space. With one of these signs, the text after it
    // could become an option such as "-v /other".
    const option = name.includes(' ') && /[{[*?;|&]| '?-(?=\S)/.exec(name);
    if (option) {
      return option[0];
    }
    // At the start, braces and "-" could do the same without a space.
    if (/^[{-]/.test(path)) {
      return path[0];
    }
    if (name === path && (name.startsWith('~') || ASSIGNED_HOME.test(name))) {
      return '~';
    }
    const range = findOneWordRange(name);
    if (range) {
      return range;
    }
  }
  const sign = (signs.exec(name) ?? PLACEHOLDER.exec(name))?.[0] ?? '';
  // Only the build folder of TinyRange had this name replaced.
  return !sign && engine === 'tinyrange' && name.includes('{storageDir}')
    ? '{storageDir}'
    : sign;
}

/** Text for between double quotes in the launch script. */
export function escapeForScript(
  text: string,
  isWin: boolean,
  hasDelayedExpansion: boolean
): string {
  if (!isWin) {
    return text.replace(/[\\"$`]/g, '\\$&');
  }
  const escaped = text.replace(/%/g, '%%');
  // cmd reads "!" and "^" a second time, but only in a command with a "!".
  return hasDelayedExpansion ? escaped.replace(/[\^!]/g, '^$&') : escaped;
}

/** Text as one word of bash. */
export function quoteForShell(text: string): string {
  return `'${text.replace(/'/g, "'\\''")}'`;
}

/** The path as it is, and each way in which a launch writes it. */
export function writtenForms(folder: string): string[] {
  const isWin = process.platform === 'win32';
  const paths = isWin
    ? [folder, folder.replace(/\\/g, '/'), folder.replace(/\\/g, '//')]
    : [folder];
  return paths.flatMap(text => [
    text,
    escapeForScript(text, isWin, false),
    escapeForScript(text, isWin, true),
    quoteForShell(text).slice(1, -1)
  ]);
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
      fs.mkdirSync(userDataDir, { recursive: true });
    } catch (error) {
      log.error(error);
    }
  }

  return userDataDir;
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
  // The arguments can be names of files, so the shell must not read them.
  const script =
    'while kill -0 "$0" 2>/dev/null; do sleep 0.1; done; exec "$@"';
  spawn('sh', ['-c', script, String(process.pid), ...process.argv], {
    detached: true,
    stdio: 'ignore'
  });
}
