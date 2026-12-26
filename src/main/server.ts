import { ChildProcess, exec, execFile, spawn } from 'child_process';
import { dialog } from 'electron';
import { ArrayExt } from '@lumino/algorithm';
import log from 'electron-log';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { request as httpRequest } from 'http';
import { request as httpsRequest } from 'https';
import { getBaseContainerConfigPath, getTinyrangeBinaryPath } from './appPaths';
import { EventTypeMain } from './eventtypes';
import { ensureShellEnvReady } from './shellEnv';
import { IDisposable } from './tokens';
import { getFreePort, getUserDataDir, getUserHomeDir } from './utils';

export const SERVER_TOKEN_PREFIX = 'jlab:srvr:';
import {
  EngineType,
  KeyValueMap,
  SettingType,
  userSettings,
  WorkspaceSettings
} from './config/settings';
import { createHash, randomBytes } from 'crypto';
import { ProgressView } from './progressview/progressview';
import { LineBuffer, PullProgress } from './pullprogress';
import {
  ContainerConfigParser,
  PlatformType,
  VariableContext
} from './config/containerConfigParser';
import { IContainerCatalogEntry } from './config/containerCatalogSchema';
import { canonicalDirectory, IContainerMount } from './config/containerMounts';
import { getDefaultStorageDirectory } from './config/storageMount';
import {
  defaultContainerId,
  getContainerCatalog,
  requireContainerEntry
} from './config/catalogInstance';

export { getDefaultStorageDirectory } from './config/storageMount';

const SERVER_LAUNCH_TIMEOUT = 40 * 60000; // milliseconds, excludes the image download
const PULL_STALL_TIMEOUT = 10 * 60000; // milliseconds without any new data
const LAUNCHER_KILL_TIMEOUT = 6000; // milliseconds to wait for the launch script to end
const SHELL = process.platform === 'win32' ? 'cmd.exe' : '/bin/bash';
const REMOVAL_TIMEOUT = 10000; // milliseconds to wait for the container's removal
const LAST_OUTPUT_TIMEOUT = 2000; // milliseconds to wait for output after exit
const JUPYTER_STARTUP_TIMEOUT = 10 * 60000; // 10 min for Jupyter to start after container is up
const SERVER_RESTART_LIMIT = 1; // max server restarts

const PULL_STARTED_MARKER = '[neurodesk-app] Image download started';
const PULL_FINISHED_MARKER = '[neurodesk-app] Image download finished';

/** The image could not be downloaded, so no container was started. */
export class ImageDownloadError extends Error {}

/** A desktop runs, or may still run, so that it cannot be started again. */
export class DesktopRunningError extends Error {}

/**
 * A TinyRange launch clears a folder in the storage folder. Only a launch that
 * names its desktop may do that, so files and folders do not start one.
 */
export const TINYRANGE_NEEDS_CARD =
  'With TinyRange, a desktop starts only from its card on the welcome page. ' +
  'Start it there, then open your file in the desktop. ' +
  'Or choose another container engine in the settings.';

/** The user cancelled the launch. */
export class LaunchCancelledError extends Error {}

/** Time limit of one launch. Nothing may act on it once the launch has ended. */
interface ILaunchDeadline {
  value: number;
  ended: boolean;
}

function waitForDeadline(deadline: ILaunchDeadline): Promise<boolean> {
  return new Promise(resolve => {
    let lastCheck = Date.now();
    const check = () => {
      if (deadline.ended) {
        return;
      }
      // Checks stop while the computer sleeps, and so does the download.
      const pause = Date.now() - lastCheck;
      if (pause > 30000) {
        deadline.value += pause;
      }
      lastCheck = Date.now();
      if (Date.now() >= deadline.value) {
        resolve(false);
      } else {
        setTimeout(check, 1000);
      }
    };
    check();
  });
}

function createTempFile(
  fileName = 'temp',
  data = '',
  encoding: BufferEncoding = 'utf8'
) {
  const tempDirPath = path.join(os.tmpdir(), 'sciget_app');
  const tmpDir = fs.mkdtempSync(tempDirPath);
  const tmpFilePath = path.join(tmpDir, fileName);

  fs.writeFileSync(tmpFilePath, data, { encoding });

  return tmpFilePath;
}

/**
 * cmd.exe reads a batch file in an older encoding, which would change folder
 * names, and "chcp 65001" ends such a script. So the file gets variables for
 * all other text, which keep it as it is.
 */
export function toBatchFile(
  script: string
): { script: string; env: Record<string, string> } {
  const env: Record<string, string> = {};
  const ascii = script.replace(/[^\0-\x7f]+/g, text => {
    const name = `SCIGET_TEXT_${Object.keys(env).length}`;
    env[name] = text;
    return `%${name}%`;
  });
  return { script: ascii, env };
}

export interface INfsMountInfo {
  server: string;
  exportPath: string;
  nfsVersion: string;
  mountPoint: string;
}

function getLinuxFileSystemType(directory: string): string {
  if (process.platform !== 'linux') {
    return '';
  }

  try {
    // Use /proc/mounts instead of stat -f which can hang on NFS mounts
    const mounts = fs.readFileSync('/proc/mounts', 'utf8');
    let bestMatch = '';
    let bestFsType = '';
    for (const line of mounts.split('\n')) {
      const parts = line.split(' ');
      if (parts.length >= 3 && directory.startsWith(parts[1])) {
        if (parts[1].length > bestMatch.length) {
          bestMatch = parts[1];
          bestFsType = parts[2];
        }
      }
    }
    return bestFsType.toLowerCase();
  } catch (error) {
    log.warn(`Failed to determine filesystem type for ${directory}: ${error}`);
    return '';
  }
}

export interface ILaunchScriptParams {
  /** Loaded container configuration — the single source of the launch args. */
  parser: ContainerConfigParser;
  engineType: EngineType;
  /** Node platform string: 'win32' | 'darwin' | 'linux'. */
  platform: string;
  port: number;
  token: string;
  cvmfsMode: string;
  /** Host OS version (Ubuntu YYMM); empty when unknown. */
  osVersion: string;
  tinyrangePath: string;
  /** Name already scoped to the host user, when resolved by createLaunchScript. */
  containerName?: string;
  /** Tells the container of this launch from others with its name. */
  launchLabel?: string;
  /**
   * Several host users share this container engine. Switches the container
   * from the legacy fixed MAC (and Podman IP) to a per-user MAC.
   */
  sharedHost?: boolean;
  /** Explicit container MAC address; overrides the sharedHost default. */
  macAddress?: string;
  /** Host directory mounted at the configured storage mount. */
  storageDirectory?: string;
  /** Host directory mounted at /data, if the user configured one. */
  additionalDirectory?: string;
  isNfsAdditionalDirectory?: boolean;
  /** Nobody else gets access to the additional directory. */
  keepPermissions?: boolean;
  overrideDefaultServerArgs?: boolean;
}

/**
 * The host user's identity, shared by everything scoped to one user (container
 * name and MAC address) so they always agree:
 * the numeric UID on Unix, the account name on Windows.
 */
export function currentUserId(): string | number {
  return process.getuid?.() ?? os.userInfo().username;
}

/** User ID made safe for Docker object names. */
export function userSuffix(userId: string | number): string {
  return String(userId).replace(/[^a-zA-Z0-9_.-]/g, '-');
}

/** Keep a stable container name for each host user across app restarts. */
export function getUserScopedContainerName(
  name: string,
  userId: string | number = currentUserId()
): string {
  return `${name}-${userSuffix(userId)}`;
}

/**
 * MAC address every container used before shared-host support. It is pinned
 * so MATLAB, which binds its activation to the MAC, does not ask to be
 * reactivated each time the container is re-created (see the Neurodesk FAQ).
 * Single-user hosts keep it so existing activations stay valid.
 */
export const LEGACY_MAC_ADDRESS = '88:75:56:ef:3e:d6';

/** Static Podman bridge IP used alongside the legacy MAC on single-user hosts. */
export const LEGACY_PODMAN_IP = '10.88.0.10';

const MAC_PREFIX = '88:75:56';
const LEGACY_MAC_SUFFIX = 0xef3ed6;

/**
 * Stable, per-user container MAC address, used only on shared hosts.
 *
 * The MAC stays fixed across restarts (MATLAB activation keeps working), but
 * differs between host users: containers sharing a MAC on the same bridge
 * confuse the bridge's forwarding table, so a second user's container becomes
 * unreachable through its published port and the app hangs at startup.
 *
 * The last three bytes are the low 24 bits of a numeric UID (no collisions
 * between UIDs less than 2^24 apart, which covers local and most directory
 * UIDs), or the first three bytes of a SHA-256 of a Windows account name.
 * The one value that would reproduce the legacy MAC is bumped by one, so a
 * shared-host container can never collide with a single-user one.
 */
export function getUserScopedMacAddress(
  userId: string | number = currentUserId()
): string {
  const id = String(userId);
  let suffix = /^\d+$/.test(id)
    ? Number(id) & 0xffffff
    : createHash('sha256').update(id).digest().readUIntBE(0, 3);
  if (suffix === LEGACY_MAC_SUFFIX) {
    suffix = (suffix + 1) & 0xffffff;
  }
  const hex = suffix.toString(16).padStart(6, '0');
  return `${MAC_PREFIX}:${hex.slice(0, 2)}:${hex.slice(2, 4)}:${hex.slice(4)}`;
}

/**
 * One shell command that prints one line per running container:
 * `<name> <mac> [<mac>...]` (one MAC per attached network).
 */
export function buildSharedHostProbeCommand(
  engineType: EngineType,
  platform: string = process.platform
): string {
  const inspectFormat =
    '{{.Name}}{{range .NetworkSettings.Networks}} {{.MacAddress}}{{end}}';
  if (platform === 'win32') {
    return `for /f %i in ('${engineType} ps -q') do @${engineType} inspect -f "${inspectFormat}" %i`;
  }
  return (
    `ids=$(${engineType} ps -q); ` +
    `[ -z "$ids" ] || ${engineType} inspect -f '${inspectFormat}' $ids`
  );
}

/**
 * True when a running container other than this user's own already uses the
 * legacy MAC, i.e. another host user's Neurodesk container (from this or an
 * older app version) is up on the same engine. Starting a second container
 * with the same MAC would make one of them unreachable.
 */
export function parseSharedHostProbe(
  output: string,
  ownContainerName: string
): boolean {
  return output
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean)
    .some(line => {
      const [rawName, ...macs] = line.split(/\s+/);
      const name = rawName.replace(/^\//, '');
      return (
        name !== ownContainerName &&
        macs.some(mac => mac.toLowerCase() === LEGACY_MAC_ADDRESS)
      );
    });
}

const containerLaunchQueues = new Map<string, Promise<void>>();

/**
 * Serialize pre-launch `rm -f` and shared-host detection per container name so
 * a removal and its immediately following probe do not interleave.
 */
async function withContainerLock<T>(
  containerName: string,
  task: () => Promise<T>
): Promise<T> {
  const previous =
    containerLaunchQueues.get(containerName) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(resolve => {
    release = resolve;
  });
  const chained = previous.then(() => current);
  containerLaunchQueues.set(containerName, chained);

  await previous;
  try {
    return await task();
  } finally {
    release();
    if (containerLaunchQueues.get(containerName) === chained) {
      containerLaunchQueues.delete(containerName);
    }
  }
}

function execAsync(
  command: string,
  options: { env?: NodeJS.ProcessEnv; timeout?: number } = {}
): Promise<string> {
  return new Promise((resolve, reject) => {
    exec(
      command,
      {
        encoding: 'utf-8',
        env: options.env,
        timeout: options.timeout
      },
      (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(typeof stdout === 'string' ? stdout : String(stdout || ''));
      }
    );
  });
}

/**
 * Detect whether another host user's container already holds the legacy MAC.
 * Rootless Docker/Podman give each user their own daemon and network, so
 * other users' containers are invisible there and cannot collide anyway.
 * Any failure or timeout falls back to single-user, which keeps the
 * pre-existing launch flags.
 */
export async function detectSharedHost(
  engineType: EngineType,
  ownContainerName: string,
  platform: string = process.platform,
  env: NodeJS.ProcessEnv = process.env
): Promise<boolean> {
  if (engineType === EngineType.TinyRange) {
    return false;
  }
  try {
    const output = await execAsync(
      buildSharedHostProbeCommand(engineType, platform),
      {
        env,
        timeout: 5000
      }
    );
    return parseSharedHostProbe(output, ownContainerName);
  } catch (error) {
    log.warn(`Shared-host detection failed, assuming single user: ${error}`);
    return false;
  }
}

/** Resolve the user-scoped name and remove any existing container with it. */
export async function resolveContainerName(
  engineType: EngineType,
  name: string,
  userId?: string | number,
  env: NodeJS.ProcessEnv = process.env
): Promise<string> {
  const containerName = getUserScopedContainerName(name, userId);
  const isTinyRange = engineType === EngineType.TinyRange;
  if (isTinyRange) {
    return containerName;
  }

  // Always remove any existing container with the name
  const isLinux = process.platform === 'linux';
  const rmCmd =
    process.platform === 'win32'
      ? `${engineType} rm -f ${containerName} >NUL 2>&1`
      : `${
          isLinux ? 'timeout 30 ' : ''
        }${engineType} rm -f ${containerName} &>/dev/null`;
  try {
    await execAsync(rmCmd, { env, timeout: 35000 });
  } catch {
    // Container doesn't exist, rm failed, or timed out — proceed
    log.error(
      `Failed to remove existing container with name ${containerName} (it may not exist): ${engineType} rm -f ${containerName}`
    );
  }
  return containerName;
}

/** Text for between double quotes in the launch script. */
function escapeForScript(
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

/**
 * Pure function that generates the launch script content.
 *
 * Every run flag, the image reference and the server args come from
 * baseContainerConfig.yml via ContainerConfigParser.buildLaunchArgs — this
 * function only wraps the resulting command in the engine lifecycle
 * scaffolding (image check, pull, stale container removal, log follow).
 *
 * Exported for testing.
 */
export function generateLaunchScript(params: ILaunchScriptParams): string {
  const {
    parser,
    engineType,
    platform,
    port,
    token,
    cvmfsMode,
    osVersion,
    tinyrangePath,
    containerName: resolvedContainerName,
    launchLabel = 'sciget-launch',
    sharedHost = false,
    macAddress: requestedMacAddress,
    storageDirectory,
    additionalDirectory = '',
    isNfsAdditionalDirectory = false,
    keepPermissions = false,
    overrideDefaultServerArgs = false
  } = params;

  const isWin = platform === 'win32';
  const isLinux = platform === 'linux';
  const platformType: PlatformType = isWin ? 'windows' : 'unix';
  const isTinyRange = engineType === EngineType.TinyRange;
  const isPodman = engineType === EngineType.Podman;
  const strPort = port.toString();

  const imageName = parser.getImageName();
  const storageMount = parser.getDefaultStorageMount();
  // Use the same name in --name and every lifecycle command.
  const containerName =
    resolvedContainerName ||
    getUserScopedContainerName(parser.getContainerName());
  const volumeMount = parser.getVolumeMount();

  // Keep path separators forward-slashed so the generated script is identical
  // no matter which OS generates it (the Windows tests run on Linux).
  const resolvedStorageDirectory =
    storageDirectory || getDefaultStorageDirectory(platform, storageMount);
  const storageDir = isWin
    ? resolvedStorageDirectory.replace(/\\/g, '//')
    : resolvedStorageDirectory;
  const hasDelayedExpansion =
    !isTinyRange || `${storageDir}${additionalDirectory}`.includes('!');
  const escape = (text: string) =>
    escapeForScript(text, isWin, hasDelayedExpansion);
  const quoteIfNeeded = (text: string) =>
    /^[\w@+:./~-]*$/.test(text) ? text : `"${escape(text)}"`;
  // Already escaped, for between double quotes.
  const additionalDir = escape(
    isWin ? additionalDirectory.replace(/\\/g, '/') : additionalDirectory
  );

  // Docker and Podman publish the host port onto the container's fixed
  // Jupyter port; TinyRange forwards the host port and serves on it directly.
  const serverPort = isTinyRange ? strPort : parser.getContainerPort();

  // Single-user hosts keep the legacy fixed MAC/IP so existing MATLAB
  // activations survive the upgrade. Shared hosts need a distinct MAC per user
  // and must let Podman assign the IP, or the second user's container is
  // unreachable (Docker) or fails to start (Podman).
  const macAddress =
    requestedMacAddress ||
    (sharedHost ? getUserScopedMacAddress() : LEGACY_MAC_ADDRESS);
  const podmanNetworkOpts = sharedHost
    ? `mac=${macAddress}`
    : `ip=${LEGACY_PODMAN_IP},mac=${macAddress}`;

  const context: VariableContext = {
    port: strPort,
    serverPort,
    token,
    cvmfsDisable: cvmfsMode,
    tinyrangePath,
    containerName,
    launchLabel,
    buildDir: quoteIfNeeded(`${storageDir}/build`),
    storageDir: quoteIfNeeded(storageDir),
    additionalDir,
    volumeMount,
    macAddress,
    podmanNetworkOpts
  };

  const launchCmd = parser
    .buildLaunchArgs(engineType, context, {
      platform: platformType,
      osVersion,
      additionalDir,
      keepPermissions,
      includeServerArgs: !overrideDefaultServerArgs
    })
    .filter(arg => arg !== '')
    .join(' ');

  const volumeCheck = isWin
    ? `${engineType} volume inspect ${volumeMount} >NUL 2>&1 || ${engineType} volume create ${volumeMount}`
    : `${engineType} volume exists ${volumeMount} &> /dev/null || ${engineType} volume create ${volumeMount}`;
  const volumeCreate = isPodman ? volumeCheck : '';

  // Fix ownership of /home/jovyan on the persistent volume before launching.
  // The volume may have .cache or other dirs owned by root from a previous run
  // (e.g. when --user=root processes create files before the entrypoint chowns).
  // This prevents "Permission denied" errors like: mkdir: cannot create directory '/home/jovyan/.cache/run-one'
  // This runs in a separate container (no FUSE/CVMFS active), so chown -R is safe.
  const fixPermissionsCmd = isTinyRange
    ? ''
    : isWin
    ? `${engineType} run --rm --entrypoint chown -v ${volumeMount}:/home/jovyan ${imageName} -R 1000:100 /home/jovyan >NUL 2>NUL`
    : `${engineType} run --rm --entrypoint chown -v ${volumeMount}:/home/jovyan ${imageName} -R "$(id -u):100" /home/jovyan 2>/dev/null || true`;

  const removeCmd = isWin
    ? `${engineType} container exists ${containerName} >NUL 2>&1 && ${engineType} rm -f ${containerName} >NUL 2>&1`
    : `${engineType} container exists ${containerName} &> /dev/null && ${
        isLinux ? 'timeout --foreground 30 ' : ''
      }${engineType} rm -f ${containerName} &> /dev/null`;
  const stopCmd = isPodman
    ? removeCmd
    : isTinyRange
    ? ''
    : isWin
    ? `${engineType} rm -f ${containerName} >NUL 2>&1`
    : `${
        isLinux ? 'timeout --foreground 30 ' : ''
      }${engineType} rm -f ${containerName} &> /dev/null`;

  const pullCmd = `${engineType} pull ${imageName}`;
  // Docker and Podman only report bytes to a terminal, which `script` provides.
  // Podman omits its progress bars when the terminal has no width.
  const ttyPullCmd = `stty cols 200; exec ${pullCmd}`;
  const [ttyProbe, ttyPull] = isLinux
    ? ['script -qefc true /dev/null', `script -qefc '${ttyPullCmd}' /dev/null`]
    : [
        'script -q /dev/null true',
        `script -q /dev/null /bin/sh -c '${ttyPullCmd}'`
      ];
  // Fails with the engine's own message when it is missing or not running.
  const engineProbe = `${engineType} version`;
  const pullUnix = `${engineProbe} >/dev/null || exit 1
          echo "${PULL_STARTED_MARKER}"
          trap 'kill $! 2>/dev/null; exit 143' TERM
          if ${ttyProbe} </dev/null &>/dev/null; then
            ${ttyPull} </dev/null &
          else
            ${pullCmd} &
          fi
          wait $!
          PULL_EXIT=$?
          trap - TERM
          if [ $PULL_EXIT -ne 0 ]; then
            echo "[neurodesk-app] ERROR: ${engineType} pull exited with code $PULL_EXIT" >&2
            exit $PULL_EXIT
          fi
          echo "${PULL_FINISHED_MARKER}"`;

  let script: string;

  // Resolve HOST_GATEWAY_IP: use 'host-gateway' if supported, otherwise resolve the actual IP.
  // Podman only added 'host-gateway' support in v4.1.0.
  // On macOS/Windows, Podman runs in a VM so host-gateway does not reliably resolve to the host.
  // We always resolve the actual gateway IP for Podman on macOS/Windows.
  const hostGatewayResolveWin = isTinyRange
    ? ''
    : `
        SET HOST_GATEWAY_IP=host-gateway
        ${
          isPodman
            ? `REM Windows: Podman runs in a VM, host-gateway does not reliably resolve to the Windows host
        REM Use PowerShell Get-NetRoute (locale-independent) to find the IPv4 default gateway
        FOR /F "delims=" %%i IN ('powershell -NoProfile -Command "try{(Get-NetRoute -DestinationPrefix 0.0.0.0/0 -ErrorAction Stop)[0].NextHop}catch{}"') DO SET HOST_GATEWAY_IP=%%i`
            : ''
        }`;

  const hostGatewayResolveUnix = isTinyRange
    ? ''
    : `
        HOST_GATEWAY_IP="host-gateway"
        ${
          isPodman
            ? isLinux
              ? `PODMAN_VER=$(${engineType} --version 2>/dev/null | awk '{print $3}')
        PODMAN_MAJOR=$(echo "$PODMAN_VER" | cut -d. -f1)
        PODMAN_MINOR=$(echo "$PODMAN_VER" | cut -d. -f2)
        if [ "$PODMAN_MAJOR" -lt 4 ] 2>/dev/null || { [ "$PODMAN_MAJOR" -eq 4 ] && [ "$PODMAN_MINOR" -lt 1 ]; } 2>/dev/null; then
          HOST_GATEWAY_IP=$(ip route | grep default | awk '{print $3}' | head -1)
          echo "[neurodesk-app] Podman $PODMAN_VER does not support host-gateway, using resolved IP: $HOST_GATEWAY_IP"
        fi`
              : `# macOS: Podman runs in a VM, host-gateway does not reliably resolve to the macOS host
        HOST_GATEWAY_IP=$(route -n get default 2>/dev/null | awk '/gateway:/{print $2}')
        [ -z "$HOST_GATEWAY_IP" ] && HOST_GATEWAY_IP="host-gateway"
        echo "[neurodesk-app] macOS Podman: using resolved gateway IP: $HOST_GATEWAY_IP"`
            : ''
        }`;

  if (isWin) {
    if (isTinyRange) {
      script = `
        setlocal enabledelayedexpansion
        ${launchCmd}
      `;
    } else {
      script = `
        setlocal enabledelayedexpansion
        SET ERRORCODE=0
        SET IMAGE_EXISTS=
        ${hostGatewayResolveWin}
        where ${engineType} >nul 2>nul
          if %ERRORLEVEL% neq 0 (
              echo "${engineType} command not found"
              ${launchCmd}
          )
        FOR /F "usebackq delims=" %%i IN (\`${engineType} image inspect ${imageName} --format="exists" 2^>nul\`) DO SET IMAGE_EXISTS=%%i
        if "%IMAGE_EXISTS%"=="exists" (
            echo "Image exists. Starting container..."
            FOR /F "usebackq delims=" %%i IN (\`${engineType} container inspect -f "{{.State.Status}}" ${containerName}\`) DO SET CONTAINER_STATUS=%%i
              ${stopCmd}
              ${volumeCreate}
              ${fixPermissionsCmd}
              ${launchCmd}
        ) else (
            echo "Image does not exist. Start downloading..."
            ${stopCmd}
            ${volumeCreate}
            ${engineProbe} >nul
            if !ERRORLEVEL! neq 0 exit 1
            echo ${PULL_STARTED_MARKER}
            ${pullCmd}
            if !ERRORLEVEL! neq 0 (
                echo "[neurodesk-app] ERROR: ${engineType} pull failed" 1>&2
                exit 1
            )
            echo ${PULL_FINISHED_MARKER}
            ${fixPermissionsCmd}
            ${launchCmd}
        )
        ${engineType} logs -f ${containerName}
      `;
    }
  } else {
    if (isTinyRange) {
      script = `
        umask 000
        ${launchCmd}
        `;
    } else {
      script = `
        ${hostGatewayResolveUnix}
        echo $HOST_GATEWAY_IP
        echo "[neurodesk-app] Launch script started at $(date -Iseconds)"
        echo "[neurodesk-app] Engine: ${engineType}"
        echo "[neurodesk-app] Image: ${imageName}"
        echo "[neurodesk-app] Additional directory: ${additionalDir || 'none'}"
        echo "[neurodesk-app] NFS additional directory: ${isNfsAdditionalDirectory}"
        echo "[neurodesk-app] Container name: ${containerName}"
        echo "[neurodesk-app] Port: ${strPort}"
        ${
          additionalDir
            ? `echo "[neurodesk-app] Additional dir mount info: $(mount | grep "${additionalDir
                .split('/')
                .slice(0, 3)
                .join('/')}" 2>/dev/null || echo 'no mount found')"`
            : ''
        }
        ${
          additionalDir
            ? `echo "[neurodesk-app] Additional dir accessible: $(ls -ld "${additionalDir}" 2>&1)"`
            : ''
        }
        ${
          isNfsAdditionalDirectory && additionalDir
            ? `
        if ! timeout 5 ls -ld "${additionalDir}" &>/dev/null; then
          echo "[neurodesk-app] ERROR: Additional directory not accessible (NFS mount may be stale)" >&2
          exit 1
        fi
        echo "[neurodesk-app] NFS mount check passed for ${additionalDir}"
        `
            : ''
        }
        if [[ "$(${engineType} image inspect ${imageName} --format='exists' 2> /dev/null)" == "exists" ]]; then
          ${stopCmd}
          ${volumeCreate}
          ${fixPermissionsCmd}
          CONTAINER_ID=$(${
            isLinux ? 'timeout --foreground 300 ' : ''
          }${launchCmd})
          LAUNCH_EXIT=$?
        else
          ${stopCmd}
          ${volumeCreate}
          ${pullUnix}
          ${fixPermissionsCmd}
          CONTAINER_ID=$(${
            isLinux ? 'timeout --foreground 300 ' : ''
          }${launchCmd})
          LAUNCH_EXIT=$?
        fi
        ${
          isLinux
            ? `
        if [ $LAUNCH_EXIT -eq 124 ]; then
          echo "[neurodesk-app] ERROR: ${engineType} run timed out after 300s — Docker daemon may be stuck on NFS mount operations" >&2
          echo "[neurodesk-app] ERROR: If this persists, try: sudo systemctl restart docker" >&2
          exit 124
        fi`
            : ''
        }

        if [ $LAUNCH_EXIT -ne 0 ]; then
          echo "[neurodesk-app] ERROR: ${engineType} run exited with code $LAUNCH_EXIT" >&2
          echo "[neurodesk-app] ERROR: Checking container status:" >&2
          ${engineType} ps -a --filter name=${containerName} --format '{{.ID}} {{.Status}} {{.Names}}' 2>&1 >&2
          ${engineType} logs ${containerName} 2>&1 || true
          exit $LAUNCH_EXIT
        else
          echo "[neurodesk-app] Container started: $CONTAINER_ID"
          ${engineType} logs -f ${containerName} 2>&1
        fi
        `;
    }
  }

  return script;
}

let cachedHostOsVersion: string | null = null;

/**
 * Detect the host OS version used to gate conditional run flags.
 * Returns '' when it cannot be determined (non-Linux, or no lsb_release).
 */
async function getHostOsVersion(): Promise<string> {
  if (os.platform() !== 'linux') {
    return '';
  }
  if (cachedHostOsVersion !== null) {
    return cachedHostOsVersion;
  }
  try {
    const stdout = await execAsync('lsb_release -a | grep Description', {
      timeout: 5000
    });
    cachedHostOsVersion = stdout
      .split('Description:')[1]
      .trim()
      .split(' ')[1]
      .split('.')
      .join('')
      .slice(0, 4);
    return cachedHostOsVersion;
  } catch (error) {
    log.warn(`Could not determine host OS version: ${error}`);
    cachedHostOsVersion = '';
    return '';
  }
}

function resolveTinyrangePath(isWin: boolean): string {
  return getTinyrangeBinaryPath(isWin);
}

function isDirectory(directory: string): boolean {
  try {
    return fs.statSync(directory).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Whether a path can end at a link. Without "..", path.resolve() only removes
 * what does not matter, such as a "/" at the end, which would hide the link.
 */
function canBeLink(directory: string): boolean {
  return (
    directory.split(path.sep).includes('..') ||
    fs.lstatSync(path.resolve(directory)).isSymbolicLink()
  );
}

/**
 * The host directories that a desktop can see: its storage folder, and the
 * additional directory if the user has set one.
 */
export function getContainerMounts(
  storageMount: string,
  additionalDirectory: string
): IContainerMount[] {
  const mounts = [
    {
      hostDirectory:
        userSettings.getValue(SettingType.neurodesktopStorageDirectory) ||
        getDefaultStorageDirectory(process.platform, storageMount),
      jupyterFolder: storageMount
    }
  ];
  // Without it, no other folder takes its place.
  if (additionalDirectory && isDirectory(additionalDirectory)) {
    mounts.push({
      hostDirectory: additionalDirectory,
      jupyterFolder: 'data'
    });
  }
  return mounts;
}

interface ILaunch {
  script: string;
  containerName: string;
  label: string;
  mounts: IContainerMount[];
}

/**
 * Resolve the host-side inputs (settings, paths, OS probing) and hand them to
 * generateLaunchScript.
 */
async function createLaunchScript(
  serverInfo: JupyterServer.IInfo,
  engineType: EngineType,
  port: number,
  token: string,
  containerEntry: IContainerCatalogEntry,
  env: NodeJS.ProcessEnv,
  imageVersion?: string
): Promise<ILaunch> {
  const isWin = process.platform === 'win32';
  const isTinyRange = engineType === EngineType.TinyRange;

  const baseContainerConfigPath = getBaseContainerConfigPath();
  log.debug(
    `baseContainerConfigPath: ${baseContainerConfigPath}, containerConfigName: ${serverInfo.containerConfigName}`
  );

  const parser = new ContainerConfigParser(
    baseContainerConfigPath,
    containerEntry,
    imageVersion
  );

  if (!parser.isValid) {
    throw new Error(
      `Invalid container config: ${serverInfo.containerConfigName}`
    );
  }

  const customStorageDirectory = userSettings.getValue(
    SettingType.neurodesktopStorageDirectory
  );
  const configuredMounts = getContainerMounts(
    containerEntry.defaultStorageMount,
    serverInfo.serverArgs
  );
  const configuredStorage = configuredMounts[0].hostDirectory;
  if (!customStorageDirectory && !fs.existsSync(configuredStorage)) {
    fs.mkdirSync(configuredStorage, { recursive: true });
    if (process.platform === 'linux') {
      fs.chmodSync(configuredStorage, 0o777);
    }
  }
  // The launch and the later search for a file use exactly these. TinyRange
  // opens no files, and it clears a folder below the storage folder, so that
  // path stays as the user set it.
  const mounts = isTinyRange
    ? configuredMounts
    : configuredMounts.map(mount => ({
        ...mount,
        hostDirectory: canonicalDirectory(mount.hostDirectory),
        realDirectory: canonicalDirectory(mount.hostDirectory, false)
      }));
  const storageDirectory = mounts[0].hostDirectory;

  if (isTinyRange) {
    const buildDir = path.join(storageDirectory, 'build');
    if (fs.existsSync(buildDir)) {
      fs.rmSync(path.join(buildDir, 'persist'), {
        recursive: true,
        force: true
      });
      log.info(`Removed TinyRange buildDir due to port change: ${buildDir}`);
    }
  }

  // The "additional working directory" setting is the only host directory
  // mounted into the container (at /data).
  const additionalDirectory = mounts[1]?.hostDirectory ?? '';
  if (serverInfo.serverArgs && !additionalDirectory) {
    log.warn('The additional directory does not exist, so it is not mounted.');
  }
  const keepPermissions =
    !!additionalDirectory &&
    (canBeLink(configuredMounts[1].hostDirectory) ||
      // Other users must not get access to everything in the home directory.
      canonicalDirectory(additionalDirectory) ===
        canonicalDirectory(getUserHomeDir()));
  if (additionalDirectory && process.platform === 'linux' && !keepPermissions) {
    fs.chmodSync(additionalDirectory, 0o777);
  }

  const additionalDirFsType = additionalDirectory
    ? getLinuxFileSystemType(additionalDirectory)
    : '';
  const isNfsAdditionalDirectory =
    process.platform === 'linux' &&
    ['nfs', 'nfs4'].includes(additionalDirFsType);

  const targetContainerName = getUserScopedContainerName(
    parser.getContainerName()
  );
  const { containerName, sharedHost } = await withContainerLock(
    targetContainerName,
    async () => {
      const resolvedName = await resolveContainerName(
        engineType,
        parser.getContainerName(),
        undefined,
        env
      );
      // Runs after resolveContainerName removed this user's own previous
      // container, which may still carry the legacy MAC.
      const isShared = await detectSharedHost(
        engineType,
        resolvedName,
        process.platform,
        env
      );
      return { containerName: resolvedName, sharedHost: isShared };
    }
  );
  log.info(
    `Shared-host detection: ${
      sharedHost
        ? "another user's container holds the legacy MAC, using per-user MAC address"
        : 'no other user running, using legacy MAC address'
    }`
  );

  log.info(
    `Server launch: port=${port} engine=${engineType} container=${containerName} image=${parser.getImageName()}`
  );
  log.info(
    `Additional directory diagnostics: raw="${serverInfo.serverArgs}" resolved="${additionalDirectory}" fsType="${additionalDirFsType}" isNfs=${isNfsAdditionalDirectory}`
  );

  const label = `sciget-launch-${randomBytes(16).toString('hex')}`;
  const osVersion = await getHostOsVersion();
  const script = generateLaunchScript({
    parser,
    engineType,
    platform: process.platform,
    port,
    token,
    cvmfsMode: serverInfo.cvmfsMode.toString(),
    osVersion,
    tinyrangePath: resolveTinyrangePath(isWin),
    containerName,
    launchLabel: label,
    sharedHost,
    storageDirectory,
    additionalDirectory,
    isNfsAdditionalDirectory,
    keepPermissions,
    overrideDefaultServerArgs: serverInfo.overrideDefaultServerArgs
  });

  log.info(`Server launch script:\n${script}`);

  return { script, containerName, label, mounts };
}

async function checkIfUrlExists(url: URL): Promise<boolean> {
  return new Promise<boolean>(resolve => {
    let resolved = false;
    const done = (result: boolean) => {
      if (!resolved) {
        resolved = true;
        resolve(result);
      }
    };

    const requestFn = url.protocol === 'https:' ? httpsRequest : httpRequest;
    const req = requestFn(url, function (r) {
      // Consume response body to free the socket
      r.resume();
      done(r.statusCode! >= 200 && r.statusCode! < 400);
      log.debug(`Checking if ${url} exists... ${r.statusCode}`);
    });
    req.on('error', function (err) {
      done(false);
    });
    // Per-request timeout: if a single request hangs (e.g. TCP connected
    // but no HTTP response), abort it so polling can continue.
    // The outer waitForDeadline still controls the overall timeout.
    req.setTimeout(10000, () => {
      log.debug(`checkIfUrlExists: request to ${url} timed out`);
      req.destroy();
      done(false);
    });
    req.end();
  });
}

async function waitUntilServerIsUp(
  url: URL,
  deadline: ILaunchDeadline
): Promise<boolean> {
  return new Promise<boolean>(resolve => {
    async function checkUrl() {
      const exists = await checkIfUrlExists(url);
      if (deadline.ended) {
        return;
      }
      if (exists) {
        return resolve(true);
      } else {
        setTimeout(async () => {
          await checkUrl();
        }, 500);
      }
    }

    checkUrl();
  });
}

/** Send a signal to a process group. Returns false when it has ended. */
function signalGroup(
  id: number | undefined,
  signal: NodeJS.Signals | 0
): boolean {
  try {
    return id !== undefined && process.kill(-id, signal);
  } catch {
    return false;
  }
}

export class JupyterServer {
  constructor(options: JupyterServer.IOptions, progressView: ProgressView) {
    this._options = options;
    this._progressView = progressView;
    const workingDir =
      this._options.workingDirectory || userSettings.resolvedWorkingDirectory;
    this._info.workingDirectory = workingDir;
    // Automatic sessions and file or folder launches name no config.
    this._info.containerConfigName =
      this._options.containerConfigName || defaultContainerId();
    this._containerEntry = getContainerCatalog().getEntry(
      this._info.containerConfigName
    );
    this._info.imageVersion = this._options.imageVersion;

    const wsSettings = new WorkspaceSettings(workingDir);
    this._info.engine = wsSettings.getValue(SettingType.engineType);
    this._info.cvmfsMode = wsSettings.getValue(SettingType.cvmfsMode);
    this._info.serverArgs = wsSettings.getValue(SettingType.serverArgs);
    this._info.overrideDefaultServerArgs = wsSettings.getValue(
      SettingType.overrideDefaultServerArgs
    );
    this._info.serverEnvVars = wsSettings.getValue(SettingType.serverEnvVars);
    this._userEnv = this._buildUserEnv();
  }

  private _buildUserEnv(): KeyValueMap {
    const userEnv: KeyValueMap = { ...this._info.serverEnvVars };
    // allow modifying PATH without replacing by using {PATH} variable
    if (process.env.PATH && userEnv.PATH) {
      userEnv.PATH = userEnv.PATH.replace('{PATH}', () => process.env.PATH!);
    }
    return userEnv;
  }

  get info(): JupyterServer.IInfo {
    return this._info;
  }

  /**
   * What this server launches. It stays the same when the catalog changes, as
   * the check for a conflict and the launch must mean the same container.
   */
  get containerEntry(): IContainerCatalogEntry {
    this._containerEntry ??= requireContainerEntry(
      this._info.containerConfigName
    );
    return this._containerEntry;
  }

  /**
   * Start a local Jupyter server. This method can be
   * called multiple times without initiating multiple starts.
   *
   * @return a promise that is resolved when the server has started.
   */
  public start(port?: number, token?: string): Promise<JupyterServer.IInfo> {
    if (this._startServer) {
      return this._startServer;
    }
    if (this._stopping) {
      this._startServer = Promise.reject(
        new LaunchCancelledError('The launch was cancelled')
      );
      return this._startServer;
    }
    this._launching = true;
    let started = false;
    let stderrChunks: string[] = [];
    let stdoutChunks: string[] = [];

    log.info('Starting Jupyter server....');
    this._startServer = new Promise<JupyterServer.IInfo>(
      // eslint-disable-next-line no-async-promise-executor
      async (resolve, reject) => {
        this._cancelStart = reject;
        const isWin = process.platform === 'win32';
        log.debug('isWin: ' + isWin);
        // const pythonPath = this._info.environment.path;
        // if (!fs.existsSync(pythonPath)) {
        //   reject(`Error: Environment not found at: ${pythonPath}`);
        //   return;
        // }
        // this._info.engine = getEngineType() || EngineType.Podman;
        this._info.port = port || this._options.port || (await getFreePort());
        this._info.token =
          token || this._options.token || this._generateToken();
        if (this._stopping) {
          return;
        }

        this._info.url = new URL(
          `http://127.0.0.1:${this._info.port}/lab?token=${this._info.token}`
        );

        log.debug('token', this._info.token);
        log.info(`ServerApp.port=${this._info.port}`);

        let launchScriptPath: string;
        let scriptEnv: Record<string, string> = {};
        try {
          if (this._info.engine === EngineType.TinyRange) {
            if (process.platform === 'darwin' && process.arch === 'x64') {
              throw new Error(
                'TinyRange is not supported on Intel Macs. Please select Docker or Podman in Settings.'
              );
            }
            if (!this._options.containerConfigName) {
              throw new Error(TINYRANGE_NEEDS_CARD);
            }
          }
          await ensureShellEnvReady();
          if (this._stopping) {
            return;
          }
          this._userEnv = this._buildUserEnv();
          // A restart repeats the first launch. With a refreshed catalog, a new
          // script could replace the container of another window.
          this._launch ??= await createLaunchScript(
            this._info,
            this._info.engine,
            this._info.port,
            this._info.token,
            this.containerEntry,
            this._engineEnv,
            this._info.imageVersion
          );
          if (this._stopping) {
            return;
          }
          this._info.containerName = this._launch.containerName;
          this._info.mounts = this._launch.mounts;
          let script = this._launch.script;
          if (isWin) {
            ({ script, env: scriptEnv } = toBatchFile(script));
          }
          launchScriptPath = createTempFile(
            `launch.${isWin ? 'bat' : 'sh'}`,
            script
          );
          if (!isWin) {
            fs.chmodSync(launchScriptPath, 0o755);
          }
        } catch (error) {
          this._stopAfterFailure();
          reject(error);
          return;
        }

        const jlabWorkspacesDir = path.join(
          this._info.workingDirectory,
          '.jupyter',
          'desktop-workspaces'
        );

        const execOptions = {
          cwd: os.tmpdir(),
          shell: isWin ? 'cmd.exe' : '/bin/bash',
          env: {
            ...process.env,
            JUPYTER_CONFIG_DIR:
              process.env.JLAB_DESKTOP_CONFIG_DIR || getUserDataDir(),
            JUPYTERLAB_WORKSPACES_DIR:
              process.env.JLAB_DESKTOP_WORKSPACES_DIR || jlabWorkspacesDir,
            ...this._userEnv,
            ...scriptEnv
          },
          timeout: 500000000,
          // Its own process group, so that all of it can be stopped.
          detached: !isWin
        };

        // console.debug(
        //   `Server launch parameters:\n  [script]: ${launchScriptPath}\n  [options]: ${JSON.stringify(
        //     execOptions
        //   )}`
        // );

        // Not execFile: it kills the script once its output exceeds a limit,
        // which a long download with live progress would reach.
        this._nbServer = spawn(launchScriptPath, [], execOptions);
        this._launcherEnded = false;
        this._nbServer.stdout!.setEncoding('utf8');
        this._nbServer.stderr!.setEncoding('utf8');

        const deadline: ILaunchDeadline = (this._deadline = {
          value: Date.now() + SERVER_LAUNCH_TIMEOUT,
          ended: false
        });
        this._pullProgress = new PullProgress();
        this._isPulling = false;
        const fail = (error: Error) => {
          // stop() removes the container and settles a cancelled launch.
          if (this._stopping || deadline.ended) {
            return;
          }
          deadline.ended = true;
          this._cleanupListeners();
          this._stopAfterFailure();
          reject(error);
        };

        Promise.race([
          waitUntilServerIsUp(this._info.url, deadline),
          waitForDeadline(deadline)
        ])
          .then((up: boolean) => {
            if (this._stopping || deadline.ended) {
              return;
            }
            if (up) {
              fs.unlinkSync(launchScriptPath);
              deadline.ended = true;
              started = true;
              log.debug('delete launchScriptPath', launchScriptPath);
              resolve(this._info);
            } else {
              log.error("Server didn't start in time");
              if (this._isPulling) {
                fail(
                  new ImageDownloadError(
                    `No data was received for ${
                      PULL_STALL_TIMEOUT / 60000
                    } minutes. Check your internet connection and try again.`
                  )
                );
                return;
              }
              fail(
                new Error(
                  'Failed to launch container from Promise ' +
                    this._info.port +
                    stderrChunks +
                    stdoutChunks
                )
              );
            }
          })
          .catch(err => {
            log.error('Server start race failed:', err);
            fail(err);
          });

        const onStdout = (data: string) => {
          if (this._stopping) {
            return;
          }
          // console.debug(`stdout: ${data}`);
          data = this._followPull(data, deadline);
          if (!data) {
            return;
          }
          if (!started) {
            stdoutChunks = stdoutChunks.concat(data);
          }
          if (this._progressView) {
            this._progressView.setChildProcessLog(data);
          }
          // When container starts, extend deadline for Jupyter startup
          if (data.includes('[neurodesk-app] Container started:')) {
            const newDeadline = Date.now() + JUPYTER_STARTUP_TIMEOUT;
            if (newDeadline > deadline.value) {
              log.info(
                `Container started — extending timeout by ${
                  JUPYTER_STARTUP_TIMEOUT / 60000
                } min for Jupyter startup`
              );
              deadline.value = newDeadline;
            }
          }
        };

        const onStderr = (data: string) => {
          if (this._stopping) {
            return;
          }
          // console.debug(`stderr: ${data}`);
          data = this._followPull(data, deadline);
          if (!data) {
            return;
          }
          if (data.includes('The input device is not a TTY.')) {
            log.error('The input device is not a TTY.');
            // Handle the error appropriately here
          } else if (!data.includes('ERROR failed to dial vm port')) {
            log.warn(`stderr: ${data}`);
            if (!started) {
              stderrChunks = stderrChunks.concat(data);
            }
            if (this._progressView) {
              this._progressView.setChildProcessLog(data);
            } else {
              log.debug('no progress view');
            }
            if (
              this._info.engine === EngineType.TinyRange &&
              !started &&
              (data.includes('operation not permitted') ||
                data.includes('FATAL') ||
                data.includes('panic:'))
            ) {
              log.error(`TinyRange fatal error detected: ${data}`);
              this._isPulling = false;
              deadline.value = Date.now();
            }
          }
        };

        const stdoutLines = new LineBuffer(onStdout);
        const stderrLines = new LineBuffer(onStderr);
        this._nbServer.stdout!.on('data', data => stdoutLines.push(data));
        this._nbServer.stderr!.on('data', data => stderrLines.push(data));

        this._nbServer.on('error', (err: Error) => {
          if (started) {
            dialog.showMessageBox({
              message: `Container process errored: ${err.message}`,
              type: 'error'
            });
          } else {
            fail(err);
          }
        });

        const onExit = (
          code: number | null,
          signal: NodeJS.Signals | null,
          started: boolean
        ) => {
          stdoutLines.flush();
          stderrLines.flush();
          const _code: number | null = code;
          stdoutChunks.concat(
            'child process exited with ' +
              `code ${code} and signal ${signal} on this._restartCount ${this._restartCount}`
          );
          log.info(
            'child process exited with ' + `code ${code} and signal ${signal}`
          );
          if (_code !== 0 && !started) {
            log.error(
              `Server process failed (code=${code}, signal=${signal}). ` +
                `engine=${this._info.engine} port=${this._info.port} container=${this._info.containerName} ` +
                `workingDir=${this._info.workingDirectory}\n` +
                `Last stderr: ${stderrChunks.slice(-5).join('')}\n` +
                `Last stdout: ${stdoutChunks.slice(-5).join('')}`
            );
          }
          if (
            _code === 0 &&
            !started &&
            this._info.engine !== EngineType.TinyRange
          ) {
            return;
          }
          if (_code === 0 || started) {
            /* On Windows, JupyterLab server sometimes crashes randomly during websocket
              connection. As a result of this, users experience kernel connections failures.
              This crash only happens when server is launched from electron app. Since we
              haven't been able to detect the exact cause of these crashes we are restarting the
              server at the same port. After the restart, users are able to launch new kernels
              for the notebook.
              */
            this._cleanupListeners();

            if (
              !this._stopping &&
              this._restartCount < SERVER_RESTART_LIMIT &&
              this._info.engine !== EngineType.TinyRange
            ) {
              this._startServer = null;
              this.start(this._info.port, this._info.token).catch(err => {
                log.error('Server restart failed:', err);
              });
              this._restartCount++;
            }
          } else {
            const output = [...stdoutChunks, ...stderrChunks].join('');
            fail(
              this._isPulling
                ? new ImageDownloadError(
                    output.split(PULL_STARTED_MARKER).pop()!.trim() ||
                      'The container engine gave no reason.'
                  )
                : new Error(
                    'Container process terminated: ' +
                      stderrChunks.join('').split(PULL_STARTED_MARKER).pop()
                  )
            );
          }
        };

        this._nbServer.on('exit', (code, signal) => {
          this._launcherEnded = isWin || !signalGroup(this._nbServer.pid, 0);
          // The engine's last message can still be on its way. A process that
          // the script left behind can hold the output open, so wait briefly.
          const wasStarted = started;
          const finish = () => {
            clearTimeout(timer);
            this._nbServer.removeListener('close', finish);
            onExit(code, signal, wasStarted);
          };
          const timer = setTimeout(finish, LAST_OUTPUT_TIMEOUT);
          this._nbServer.once('close', finish);
        });
      }
    );
    this._trackLaunch();

    return this._startServer;
  }

  /** Whether a launch is in progress, so that there is something to cancel. */
  get launching(): boolean {
    return this._launching;
  }

  private _trackLaunch() {
    const settled = () => {
      this._launching = false;
    };
    this._startServer.then(settled, settled);
  }

  /**
   * Stop the currently executing Jupyter server.
   *
   * @return a promise that is resolved when the server has stopped. When its
   * container could not be removed, the next call tries again.
   */
  public stop(): Promise<void> {
    // If stop has already been initiated, just return the promise
    if (this._stopServer) {
      return this._stopServer;
    }
    this._stopping = true;
    if (this._deadline) {
      this._deadline.ended = true;
    }

    this._stopServer = this._endServer();
    this._stopServer.then(
      () => {
        this._stopped = true;
        this._cancelStart?.(
          new LaunchCancelledError('The launch was cancelled')
        );
      },
      error => {
        this._stopServer = null;
        this._cancelStart?.(error);
      }
    );
    return this._stopServer;
  }

  /** Whether the server is to end, because of stop() or a failed launch. */
  get stopping(): boolean {
    return this._stopping;
  }

  /** Whether the server has ended and its container is removed. */
  get stopped(): boolean {
    return this._stopped;
  }

  get started(): Promise<boolean> {
    return new Promise<boolean>((resolve, reject) => {
      const checkStartServerPromise = () => {
        if (this._startServer) {
          this._startServer
            .then(() => {
              resolve(true);
            })
            .catch(reject);
        } else {
          setTimeout(() => {
            checkStartServerPromise();
          }, 100);
        }
      };

      checkStartServerPromise();
    });
  }

  /**
   * The environment of every engine command. The user can choose another engine
   * endpoint with it, so a launch and its removal need the same one.
   */
  private get _engineEnv(): NodeJS.ProcessEnv {
    return { ...process.env, ...this._userEnv };
  }

  /** Remove what a failed launch left behind, without holding up its error. */
  private _stopAfterFailure(): void {
    this.stop().catch(error => {
      log.error('Failed to clean up after a failed launch:', error);
    });
  }

  private async _endServer(): Promise<void> {
    if (this._nbServer === undefined) {
      return;
    }
    const endLauncher = this._endLauncherCommand;
    if (this._info.engine === EngineType.TinyRange) {
      if (endLauncher) {
        execFile(endLauncher, { shell: SHELL });
      }
      return;
    }
    // The removal comes last, as a script that still runs could start the
    // container again. One command does both, because the app may be gone
    // before the script has ended, such as when the user logs out.
    // Removing the container also stops Jupyter. An HTTP shutdown request
    // here races with rm -f and can fail with "socket hang up".
    await this._removeContainer(endLauncher);
    if (!endLauncher) {
      return;
    }
    if (!(await this._waitForLauncher(1000))) {
      throw new DesktopRunningError(
        'The launch could not be stopped, so the desktop may still start. Try again.'
      );
    }
    // taskkill can fail, and the script can then end by itself after it has
    // started the container. Nothing can start one any more from here on.
    await this._removeContainer();
  }

  /**
   * Remove the container of this launch. A later launch gives its container the
   * same name, and can be the one of another app when this app was killed.
   */
  private _removeContainer(endLauncher = ''): Promise<void> {
    const { engine } = this._info;
    const list = `${engine} ps -aq --filter "label=${this._launch?.label}"`;
    // "for" does not pass on a failure of its command, and fails by itself when
    // there is no container.
    const remove =
      process.platform === 'win32'
        ? `(for /f %i in ('${list} ^|^| echo failed') do (if %i==failed ` +
          `(exit 1) else (${engine} rm -f %i || exit 1))) & exit 0`
        : `ids=$(${list}) && { [ -z "$ids" ] || ${engine} rm -f $ids; }`;
    return new Promise<void>((resolve, reject) => {
      execFile(
        `${endLauncher}${remove}`,
        {
          shell: SHELL,
          env: this._engineEnv,
          timeout: REMOVAL_TIMEOUT + (endLauncher ? LAUNCHER_KILL_TIMEOUT : 0)
        },
        (error, _stdout, stderr) => {
          // Also when the removal failed, so that the next try leaves the
          // process ID alone.
          this._hasLauncherEnded();
          if (
            error &&
            !/no such container|no container with name or ID/i.test(stderr)
          ) {
            reject(
              new DesktopRunningError(
                `The desktop could not be removed, so it may still be running. ${
                  stderr.trim() || error.message
                }`
              )
            );
          } else {
            resolve();
          }
        }
      );
    });
  }

  /** Whether the launch script and everything that it started has ended. */
  private _hasLauncherEnded(): boolean {
    const { exitCode, pid, signalCode } = this._nbServer;
    this._launcherEnded =
      this._launcherEnded ||
      !pid ||
      (process.platform === 'win32'
        ? // The script waits for all that it starts, so it is the last to end.
          (exitCode ?? signalCode ?? null) !== null
        : !signalGroup(pid, 0));
    return this._launcherEnded;
  }

  private async _waitForLauncher(timeout: number): Promise<boolean> {
    const deadline = Date.now() + timeout;
    while (!this._hasLauncherEnded() && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    return this._launcherEnded;
  }

  /**
   * The start of a shell command that ends the launch script and everything
   * that it started. Empty when they have ended, as another program may have
   * the process ID by now.
   */
  private get _endLauncherCommand(): string {
    if (this._hasLauncherEnded()) {
      return '';
    }
    const { pid } = this._nbServer;
    if (process.platform === 'win32') {
      // kill() would only end cmd.exe.
      return `taskkill /PID ${pid} /T /F >NUL 2>&1 & `;
    }
    const signal = (name: string) => `kill -${name} -- -${pid} 2>/dev/null`;
    // SIGKILL after 5 seconds, and one more second for its effect.
    // Without LC_ALL, macOS can expect a decimal comma.
    return (
      `${signal('TERM')}; for i in {1..120}; do ${signal('0')} || break; ` +
      `[ $i != 100 ] || ${signal('KILL')}; LC_ALL=C sleep 0.05; done; `
    );
  }

  private _cleanupListeners(): void {
    this._nbServer.removeAllListeners();
    this._nbServer.stderr?.removeAllListeners();
    this._nbServer.stdout?.removeAllListeners();
  }

  private _generateToken() {
    return SERVER_TOKEN_PREFIX + randomBytes(19).toString('hex');
  }

  /**
   * The child process object for the Jupyter server
   */
  private _nbServer: ChildProcess;
  private _stopServer: Promise<void> = null;
  private _startServer: Promise<JupyterServer.IInfo> = null;
  private _options: JupyterServer.IOptions;
  private _launch?: ILaunch;
  private _userEnv: NodeJS.ProcessEnv = {};
  private _containerEntry?: IContainerCatalogEntry;
  /** Whether nothing that the launch script started runs any more. */
  private _launcherEnded = false;
  private _info: JupyterServer.IInfo = {
    type: 'local',
    engine: null,
    url: null,
    port: null,
    token: null,
    workingDirectory: null,
    containerConfigName: null,
    serverArgs: '',
    overrideDefaultServerArgs: false,
    serverEnvVars: {},
    version: null,
    cvmfsMode: null
  };
  private _stopping: boolean = false;
  private _stopped = false;
  private _restartCount: number = 0;
  private _progressView: ProgressView;
  private _pullProgress = new PullProgress();
  private _isPulling: boolean = false;
  private _deadline?: ILaunchDeadline;
  private _cancelStart?: (reason: Error) => void;
  private _launching = false;

  /**
   * Show the image download, and let it run for as long as data arrives.
   *
   * @return the output without the layer progress lines.
   */
  private _followPull(data: string, deadline: ILaunchDeadline): string {
    if (deadline.ended) {
      return data;
    }
    const isTinyRange = this._info.engine === EngineType.TinyRange;
    // Windows also prints the script itself, so only a whole line counts.
    const lines = data.split(/[\r\n]+/).map(line => line.trim());
    if (lines.includes(PULL_STARTED_MARKER)) {
      this._isPulling = true;
      deadline.value = Date.now() + PULL_STALL_TIMEOUT;
      this._showDownload('Downloading image', 'Contacting the image registry');
    }
    if (!this._isPulling && !isTinyRange) {
      return data;
    }

    const isFirstLayer = this._pullProgress.totalLayers === 0;
    const { advanced, log: output } = this._pullProgress.update(data);
    if (advanced) {
      // TinyRange downloads and boots in one command, without markers.
      if (isTinyRange) {
        this._isPulling = this._pullProgress.canDetectStall;
      }
      deadline.value = this._pullProgress.canDetectStall
        ? Date.now() + PULL_STALL_TIMEOUT
        : isTinyRange
        ? Date.now() + SERVER_LAUNCH_TIMEOUT
        : Infinity;
      this._showPullProgress();
    }

    if (lines.includes(PULL_FINISHED_MARKER)) {
      this._isPulling = false;
      deadline.value = Date.now() + SERVER_LAUNCH_TIMEOUT;
      this._progressView?.setProgress(
        'Starting container',
        '<div class="message-row">Image download complete. Starting up...</div>',
        true
      );
    }
    // Marks where the download begins, for the message when it fails.
    return isTinyRange && advanced && isFirstLayer
      ? `${PULL_STARTED_MARKER}\n${output}`
      : output;
  }

  private _showPullProgress() {
    const { receivedBytes, receivedLayers, totalLayers } = this._pullProgress;
    const size = receivedBytes
      ? `, ${(receivedBytes / 1e6).toFixed(0)} MB received`
      : '';
    // TinyRange fetches layers one at a time and never says how many there are.
    if (this._info.engine === EngineType.TinyRange) {
      this._showDownload(
        receivedLayers < totalLayers ? 'Downloading image' : 'Preparing image',
        `Downloaded ${receivedLayers} layers${size}`
      );
      return;
    }
    const percent = Math.round((receivedLayers / totalLayers) * 100);
    this._showDownload(
      `Downloading image — ${percent}%`,
      `Downloaded ${receivedLayers} of ${totalLayers} layers${size}`
    );
  }

  private _showDownload(title: string, status: string) {
    this._progressView?.setProgress(
      title,
      `<div class="message-row">${status}</div>
      <div class="message-row">Large images can take hours on a slow connection. If you cancel, the next attempt may have to start again.</div>
      <div class="message-row"><a href="javascript:void(0);" onclick="sendMessageToMain('${EventTypeMain.CancelSessionLaunch}')">Cancel</a></div>`,
      true
    );
  }
}

export namespace JupyterServer {
  export interface IOptions {
    port?: number;
    token?: string;
    workingDirectory?: string;
    containerConfigName?: string;
    imageVersion?: string;
  }

  export interface IInfo {
    type: 'local' | 'remote';
    engine: EngineType;
    url: URL;
    port: number;
    token: string;
    workingDirectory: string;
    containerConfigName?: string;
    imageVersion?: string;
    containerName?: string;
    /** The host directories that the container can see. */
    mounts?: IContainerMount[];
    serverArgs?: string;
    overrideDefaultServerArgs?: boolean;
    serverEnvVars?: KeyValueMap;
    version?: string;
    pageConfig?: any;
    cvmfsMode: string;
  }
}

export interface IServerFactory {
  /**
   * Create and start a 'free' server is none exists.
   *
   * @param opts the Jupyter server options.
   *
   * @return the factory item.
   */
  createFreeServersIfNeeded: (
    opts?: JupyterServer.IOptions,
    freeCount?: number
  ) => Promise<void>;

  /**
   * Create and start a 'free' server. The server created will be returned
   * in the next call to 'createServer'.
   *
   * This method is a way to pre-launch Jupyter servers to improve load
   * times.
   *
   * @param opts the Jupyter server options.
   *
   * @return the factory item.
   */
  createFreeServer: (
    opts?: JupyterServer.IOptions
  ) => Promise<JupyterServerFactory.IFactoryItem>;

  /**
   * Create a Jupyter server.
   *
   * If a free server is available, it is preferred over
   * server creation.
   *
   * @param opts the Jupyter server options.
   * @param forceNewServer force the creation of a new server over a free server.
   *
   * @return the factory item.
   */
  createServer: (
    opts?: JupyterServer.IOptions,
    progressView?: ProgressView,
    check?: () => void
  ) => Promise<JupyterServerFactory.IFactoryItem>;

  /**
   * Kill all currently running servers.
   *
   * @return a promise that is fulfilled when all servers are killed.
   */
  killAllServers: () => Promise<void[]>;
}

export namespace IServerFactory {
  export interface IServerStarted {
    readonly factoryId: number;
    type: 'local' | 'remote';
    url: string;
    token: string;
    error?: Error;
    pageConfig?: any;
  }

  export interface IServerStop {
    factoryId: number;
  }
}

export class JupyterServerFactory implements IServerFactory, IDisposable {
  async createFreeServersIfNeeded(
    opts?: JupyterServer.IOptions,
    freeCount: number = 1
  ): Promise<void> {
    const unusedServerCount = await this._geUnusedServerCount();
    for (let i = unusedServerCount; i < freeCount; ++i) {
      this.createFreeServer(opts);
    }
  }

  /**
   * Create and start a 'free' server. The server created will be returned
   * in the next call to 'createServer'.
   *
   * This method is a way to pre-launch Jupyter servers to improve load
   * times.
   *
   * @param opts the Jupyter server options.
   *
   * @return the factory item.
   */
  async createFreeServer(
    opts?: JupyterServer.IOptions
  ): Promise<JupyterServerFactory.IFactoryItem> {
    let item: JupyterServerFactory.IFactoryItem;

    log.debug('~ createFreeServer', opts);
    item = this._createServer(opts);
    this._servers.push(item);
    item.server.start().catch(error => {
      log.error('Failed to start server ~~', error);
      this._removeServer(item.factoryId);
    });
    return item;
  }

  /**
   * Create a Jupyter server.
   *
   * If a free server is available, it is preferred over
   * server creation.
   *
   * @param opts the Jupyter server options.
   * @param check throws when the launch must not go on after a wait.
   */
  async createServer(
    opts?: JupyterServer.IOptions,
    progressView?: ProgressView,
    check?: () => void
  ): Promise<JupyterServerFactory.IFactoryItem> {
    let item: JupyterServerFactory.IFactoryItem;
    log.info('~ createServer', opts);

    const unused = await this._findUnusedServer(opts);
    item = unused || this._createServer(opts, progressView);
    // Another launch that arrives during a wait below must not take this one.
    item.used = true;
    const findConflict = () => {
      // Before it takes the desktop, or another launch would be refused.
      check?.();
      return this._findConflict(item.server);
    };
    try {
      // Nothing may be awaited between the last check and the list below, or
      // two launches at the same time could both pass.
      let other: JupyterServer | undefined;
      while ((other = findConflict())) {
        if (!other.stopping) {
          throw new DesktopRunningError(
            'This desktop is already running in another window. Close that session first, then try again.'
          );
        }
        await other.stop();
      }
    } catch (error) {
      item.used = false;
      throw error;
    }
    this._servers = this._servers.filter(({ server }) => !server.stopped);
    if (!unused) {
      this._servers.push(item);
    }

    // A server that failed to start stays until its container is removed.
    item.server.start().catch(error => {
      log.error('~ Failed to start server', error);
    });

    log.debug('~ createServer ~ ', item);
    return item;
  }

  /**
   * Stop a Jupyter server.
   *
   * @param factoryId the factory item id.
   */
  stopServer(factoryId: number): Promise<void> {
    let idx = this._getServerIdx(factoryId);
    if (idx < 0) {
      return Promise.reject(new Error('Invalid server id: ' + factoryId));
    }

    let server = this._servers[idx];
    if (server.closing) {
      return server.closing;
    }
    let promise = new Promise<void>((res, rej) => {
      server.server
        .stop()
        .then(() => {
          this._removeServer(factoryId);
          res();
        })
        .catch(e => {
          log.error(e);
          server.closing = null;
          rej(e);
        });
    });
    server.closing = promise;
    return promise;
  }

  /**
   * Kill all currently running servers.
   *
   * @return a promise that is fulfilled when all servers are killed.
   */
  killAllServers(): Promise<void[]> {
    // Get stop promises from all servers
    let stopPromises = this._servers.map(server => {
      return server.server.stop();
    });
    // Empty the server array.
    this._servers = [];
    // One that fails must not cut the others short when the app quits.
    return Promise.allSettled(stopPromises).then(() =>
      Promise.all(stopPromises)
    );
  }

  dispose(): Promise<void> {
    if (this._disposePromise) {
      return this._disposePromise;
    }

    this._disposePromise = new Promise<void>((resolve, reject) => {
      this.killAllServers()
        .then(() => {
          resolve();
        })
        .catch(reject);
    });

    return this._disposePromise;
  }

  /**
   * The server in use that a launch of this one would end. A desktop has one
   * container per user, which a launch replaces. All TinyRange desktops share
   * one data folder, which a launch clears.
   */
  private _findConflict(server: JupyterServer): JupyterServer | undefined {
    const containerName = ({ info, containerEntry }: JupyterServer) =>
      info.containerName ??
      getUserScopedContainerName(containerEntry.containerName);
    return this._servers.find(
      ({ server: other, used }) =>
        used &&
        other !== server &&
        !other.stopped &&
        other.info.engine === server.info.engine &&
        (server.info.engine === EngineType.TinyRange ||
          containerName(other) === containerName(server))
    )?.server;
  }

  private _createServer(
    opts: JupyterServer.IOptions,
    progressView?: ProgressView
  ): JupyterServerFactory.IFactoryItem {
    let item: JupyterServerFactory.IFactoryItem = {
      factoryId: this._nextId++,
      server: new JupyterServer(opts, progressView),
      closing: null,
      used: false
    };
    return item;
  }

  private async _findUnusedServer(
    opts?: JupyterServer.IOptions
  ): Promise<JupyterServerFactory.IFactoryItem | undefined> {
    const workingDir =
      opts?.workingDirectory || userSettings.resolvedWorkingDirectory;

    let result = ArrayExt.findFirstValue(
      this._servers,
      (server: JupyterServerFactory.IFactoryItem, idx: number) => {
        return (
          !server.used && server.server.info.workingDirectory === workingDir
        );
      }
    );

    return result;
  }

  private async _geUnusedServerCount(
    opts?: JupyterServer.IOptions
  ): Promise<number> {
    let count = 0;

    const workingDir =
      opts?.workingDirectory || userSettings.resolvedWorkingDirectory;

    this._servers.forEach(server => {
      if (!server.used && server.server.info.workingDirectory === workingDir) {
        count++;
      }
    });

    return count;
  }

  private _removeServer(factoryId: number): void {
    let idx = this._getServerIdx(factoryId);
    if (idx < 0) {
      return;
    }
    ArrayExt.removeAt(this._servers, idx);
  }

  private _getServerIdx(factoryId: number): number {
    return ArrayExt.findFirstIndex(
      this._servers,
      (s: JupyterServerFactory.IFactoryItem, idx: number) => {
        if (s.factoryId === factoryId) {
          return true;
        }
        return false;
      }
    );
  }

  private _servers: JupyterServerFactory.IFactoryItem[] = [];
  private _nextId: number = 1;
  private _disposePromise: Promise<void>;
}

export namespace JupyterServerFactory {
  /**
   * The object created by the JupyterServerFactory.
   */
  export interface IFactoryItem {
    /**
     * The factory ID. Used to keep track of the server.
     */
    readonly factoryId: number;

    /**
     * Whether the server is currently used.
     */
    used: boolean;

    /**
     * A promise that is created when the server is closing
     * and resolved on close.
     */
    closing: Promise<void>;

    /**
     * The actual Jupyter server object.
     */
    server: JupyterServer;
  }
}
