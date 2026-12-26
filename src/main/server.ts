import { CrumbleCracker } from './crumblecracker';
import { CRUMBLECRACKER_CACHE_DIR } from './crumblecrackercache';
import { ChildProcess, execFile, execFileSync, spawn } from 'child_process';
import { dialog } from 'electron';
import { ArrayExt } from '@lumino/algorithm';
import log from 'electron-log';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { request as httpRequest } from 'http';
import { request as httpsRequest } from 'https';
import { EventTypeMain } from './eventtypes';
import { showNotice } from './noticedialog/noticedialog';
import { IDisposable } from './tokens';
import {
  createDirectory,
  describeRefusedDirectory,
  dropParentSteps,
  expandHome,
  findAdditionalDirectory,
  getFreePort,
  getUserDataDir,
  holdsHome,
  redactUrlForLog
} from './utils';

export const SERVER_TOKEN_PREFIX = 'jlab:srvr:';
import {
  EngineType,
  isValidCvmfsMode,
  isValidEngineType,
  KeyValueMap,
  SettingType,
  userSettings,
  WorkspaceSettings
} from './config/settings';
import { createHash, randomBytes } from 'crypto';
import { ProgressView } from './progressview/progressview';
import { imageProgress } from './progressview/startup';
import {
  ImageDownloadError,
  LineBuffer,
  PULL_STALL_TIMEOUT,
  PullProgress,
  stalledDownload
} from './pullprogress';
import {
  ContainerConfigParser,
  PlatformType,
  VariableContext
} from './config/containerConfigParser';
import { getDefaultStorageDirectory } from './config/storageMount';
import {
  defaultContainerId,
  isDefaultContainer,
  requireContainerEntry
} from './config/catalogInstance';

export { getDefaultStorageDirectory } from './config/storageMount';

const SERVER_LAUNCH_TIMEOUT = 40 * 60000;
const LAST_OUTPUT_TIMEOUT = 2000; // milliseconds to wait for output after exit
const JUPYTER_STARTUP_TIMEOUT = 10 * 60000; // 10 min for Jupyter to start after container is up
const SERVER_RESTART_LIMIT = 1; // max server restarts

const PULL_STARTED_MARKER = '[neurodesk-app] Image download started';
const PULL_FINISHED_MARKER = '[neurodesk-app] Image download finished';

export { ImageDownloadError } from './pullprogress';

/**
 * Where every engine command runs, the launch script too. A relative entry in
 * the PATH of the user would else lead to another engine.
 */
const ENGINE_DIR = os.tmpdir();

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
  /** Name already scoped to the host user, when resolved by createLaunchScript. */
  containerName?: string;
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

// The scripts quote every path, so "&" and ";" in a folder name are safe.
const UNSAFE_UNIX_PATH_CHARS = /["'`$\\|<>\r\n\0]/;
const UNSAFE_WIN_PATH_CHARS = /["%!|^<>`$\r\n\0]/;

/**
 * Reject host directory paths containing shell/batch metacharacters before
 * interpolating them into generated launch scripts.
 */
export function validateHostPath(
  dirPath: string | undefined,
  platform: string,
  label: string
): void {
  if (!dirPath) {
    return;
  }
  const pattern =
    platform === 'win32' ? UNSAFE_WIN_PATH_CHARS : UNSAFE_UNIX_PATH_CHARS;
  const sign = pattern.exec(dirPath)?.[0];
  if (sign) {
    throw new Error(
      `The ${label} "${dirPath}" can't be used, because it contains unsupported shell characters (${
        /[\r\n\0]/.test(sign) ? 'a line break' : sign
      }). Open the settings and enter the full path of a folder without them.`
    );
  }
}

/**
 * Redact the session token from a generated launch script before logging it.
 */
export function redactLaunchScriptForLog(
  script: string,
  token: string
): string {
  if (!token) {
    return script;
  }
  return script.split(token).join('<redacted>');
}

/**
 * Detect whether Docker on Linux is running in rootless mode, where NB_UID
 * maps to a host subuid just like rootless Podman.
 */
export function detectRootlessDocker(
  platform: string = process.platform,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (platform !== 'linux') {
    return false;
  }
  try {
    const out = execFileSync('docker', ['info', '-f', '{{.SecurityOptions}}'], {
      encoding: 'utf-8',
      cwd: ENGINE_DIR,
      env,
      timeout: 5000
    });
    return out.toLowerCase().includes('rootless');
  } catch {
    return false;
  }
}

/**
 * Mode applied to the Linux storage directory for the active container engine.
 * Rootful Docker maps NB_UID/NB_GID directly to the host UID so owner-only
 * 0o700 suffices; rootless Docker and rootless Podman
 * require 0o777 so the mapped subuid/guest can write to the bind mount.
 */
export function storageDirectoryModeForEngine(
  engineType: EngineType,
  isRootlessDocker = false
): number {
  return engineType === EngineType.Docker && !isRootlessDocker ? 0o700 : 0o777;
}

const SHARED_HOST_INSPECT_FORMAT =
  '{{.Name}}{{range .NetworkSettings.Networks}} {{.MacAddress}}{{end}}';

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

/**
 * Detect whether another host user's container already holds the legacy MAC.
 * Rootless Docker/Podman give each user their own daemon and network, so
 * other users' containers are invisible there and cannot collide anyway.
 * Any failure or timeout falls back to single-user, which keeps the
 * pre-existing launch flags.
 */
export function detectSharedHost(
  engineType: EngineType,
  ownContainerName: string,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  if (engineType !== EngineType.Docker && engineType !== EngineType.Podman) {
    return false;
  }
  try {
    const idsOutput = execFileSync(engineType, ['ps', '-q'], {
      encoding: 'utf-8',
      cwd: ENGINE_DIR,
      env,
      timeout: 5000
    });
    const ids = idsOutput
      .split(/\r?\n/)
      .map(id => id.trim())
      .filter(Boolean);
    if (ids.length === 0) {
      return false;
    }
    const inspectOutput = execFileSync(
      engineType,
      ['inspect', '-f', SHARED_HOST_INSPECT_FORMAT, ...ids],
      {
        encoding: 'utf-8',
        cwd: ENGINE_DIR,
        env,
        timeout: 5000
      }
    );
    return parseSharedHostProbe(inspectOutput, ownContainerName);
  } catch (error) {
    log.warn(`Shared-host detection failed, assuming single user: ${error}`);
    return false;
  }
}

/** Resolve the user-scoped name and remove any existing container with it. */
export function resolveContainerName(
  engineType: EngineType,
  name: string,
  userId?: string | number,
  env: NodeJS.ProcessEnv = process.env
): string {
  const containerName = getUserScopedContainerName(name, userId);
  if (engineType !== EngineType.Docker && engineType !== EngineType.Podman) {
    return containerName;
  }

  // Always remove any existing container with the name without invoking a shell
  const isLinux = process.platform === 'linux';
  const cmd = isLinux ? 'timeout' : engineType;
  const args = isLinux
    ? ['30', engineType, 'rm', '-f', containerName]
    : ['rm', '-f', containerName];
  try {
    execFileSync(cmd, args, {
      encoding: 'utf-8',
      cwd: ENGINE_DIR,
      env,
      timeout: 35000,
      stdio: 'ignore'
    });
  } catch {
    // Container doesn't exist, rm failed, or timed out — proceed
    log.debug(
      `Skipped removing existing container ${containerName} (it may not exist): ${engineType} rm -f ${containerName}`
    );
  }
  return containerName;
}

export function formatContainerError(
  prefix: string,
  stderrChunks: string[],
  stdoutChunks: string[] = []
): string {
  const details = [stderrChunks.join('').trim(), stdoutChunks.join('').trim()]
    .filter(Boolean)
    .join('\n');
  return details ? `${prefix}:\n${details}` : prefix;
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
  if (![EngineType.Docker, EngineType.Podman].includes(params.engineType)) {
    throw new Error(
      'Native backends use the CrumbleCracker API, not launch scripts'
    );
  }
  const {
    parser,
    engineType,
    platform,
    port,
    token,
    cvmfsMode,
    osVersion,
    containerName: resolvedContainerName,
    sharedHost = false,
    macAddress: requestedMacAddress,
    storageDirectory,
    additionalDirectory = '',
    isNfsAdditionalDirectory = false,
    overrideDefaultServerArgs = false
  } = params;

  const isWin = platform === 'win32';
  const isLinux = platform === 'linux';
  if (!isValidCvmfsMode(cvmfsMode)) {
    throw new Error(`Invalid CVMFS mode: ${String(cvmfsMode)}`);
  }
  validateHostPath(storageDirectory, platform, 'storage directory');
  validateHostPath(additionalDirectory, platform, 'additional directory');
  const platformType: PlatformType = isWin ? 'windows' : 'unix';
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
  const additionalDir = isWin
    ? additionalDirectory.replace(/\\/g, '/')
    : additionalDirectory;

  // Docker and Podman publish onto the configured container port.
  const serverPort = parser.getContainerPort();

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
    containerName,
    storageDir,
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
  // (e.g. when --user=root processes create files before the entrypoint chowns),
  // or by uid 1000 when created from a non-root image such as scidesktop.
  // Run explicitly as --user=root so chown succeeds even on non-root images.
  // This prevents "Permission denied" errors like: mkdir: cannot create directory '/home/jovyan/.cache/run-one'
  // or Permission denied: '/home/jovyan/.local'.
  // This runs in a separate container (no FUSE/CVMFS active), so chown -R is safe.
  const fixPermissionsCmd = isWin
    ? `${engineType} run --rm --user=root --entrypoint chown -v ${volumeMount}:/home/jovyan ${imageName} -R 1000:100 /home/jovyan >NUL 2>NUL`
    : `${engineType} run --rm --user=root --entrypoint chown -v ${volumeMount}:/home/jovyan ${imageName} -R "$(id -u):100" /home/jovyan 2>/dev/null || true`;

  const removeCmd = isWin
    ? `${engineType} container exists ${containerName} >NUL 2>&1 && ${engineType} rm -f ${containerName} >NUL 2>&1`
    : `${engineType} container exists ${containerName} &> /dev/null && ${
        isLinux ? 'timeout 30 ' : ''
      }${engineType} rm -f ${containerName} &> /dev/null`;
  const stopCmd = isPodman
    ? removeCmd
    : isWin
    ? `${engineType} rm -f ${containerName} >NUL 2>&1`
    : `${
        isLinux ? 'timeout 30 ' : ''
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
  const hostGatewayResolveWin = `
        SET HOST_GATEWAY_IP=host-gateway
        ${
          isPodman
            ? `REM Windows: Podman runs in a VM, host-gateway does not reliably resolve to the Windows host
        REM Use PowerShell Get-NetRoute (locale-independent) to find the IPv4 default gateway
        FOR /F "delims=" %%i IN ('powershell -NoProfile -Command "try{(Get-NetRoute -DestinationPrefix 0.0.0.0/0 -ErrorAction Stop)[0].NextHop}catch{}"') DO SET HOST_GATEWAY_IP=%%i`
            : ''
        }`;

  const hostGatewayResolveUnix = `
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
            ? `echo "[neurodesk-app] Additional dir mount info: $(mount | grep '${additionalDir
                .split('/')
                .slice(0, 3)
                .join('/')}' 2>/dev/null || echo 'no mount found')"`
            : ''
        }
        ${
          additionalDir
            ? `echo "[neurodesk-app] Additional dir accessible: $(ls -ld '${additionalDir}' 2>&1)"`
            : ''
        }
        ${
          isNfsAdditionalDirectory && additionalDir
            ? `
        if ! timeout 5 ls -ld '${additionalDir}' &>/dev/null; then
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
          CONTAINER_ID=$(${isLinux ? 'timeout 300 ' : ''}${launchCmd})
          LAUNCH_EXIT=$?
        else
          ${stopCmd}
          ${volumeCreate}
          ${pullUnix}
          ${fixPermissionsCmd}
          CONTAINER_ID=$(${isLinux ? 'timeout 300 ' : ''}${launchCmd})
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

  return script;
}

/**
 * Detect the host OS version used to gate conditional run flags.
 * Parses /etc/os-release directly without spawning a shell, falling back to
 * `lsb_release -ds` via execFileSync.
 * Returns '' when it cannot be determined (non-Linux, or unknown).
 */
export function parseOsReleaseVersion(osReleaseContent: string): string {
  const match = /^VERSION_ID="?(\d+)\.(\d+)/m.exec(osReleaseContent);
  if (!match) {
    return '';
  }
  return `${match[1]}${match[2]}`.slice(0, 4);
}

function getHostOsVersion(): string {
  if (os.platform() !== 'linux') {
    return '';
  }
  try {
    const parsed = parseOsReleaseVersion(
      fs.readFileSync('/etc/os-release', 'utf8')
    );
    if (parsed) {
      return parsed;
    }
  } catch {
    // Fall through to lsb_release
  }
  try {
    const desc = execFileSync('lsb_release', ['-ds'], {
      encoding: 'utf-8',
      timeout: 5000
    }).trim();
    const versionMatch = /(\d+)\.(\d+)/.exec(desc);
    return versionMatch
      ? `${versionMatch[1]}${versionMatch[2]}`.slice(0, 4)
      : '';
  } catch (error) {
    log.warn(`Could not determine host OS version: ${error}`);
    return '';
  }
}

/**
 * Create the default storage directory if needed, with the mode that the
 * engine needs. A folder that exists keeps its permissions, and a folder that
 * the user chose is not touched at all.
 */
export function prepareStorageDirectory(options: {
  platform: string;
  engineType: EngineType;
  rootlessDocker: boolean;
  storageDirectory: string;
}): void {
  const { platform, engineType, rootlessDocker, storageDirectory } = options;
  createDirectory(
    storageDirectory,
    platform === 'linux'
      ? storageDirectoryModeForEngine(engineType, rootlessDocker)
      : undefined
  );
}

/** The storage folder that the user chose. Its path must be clear. */
function findStorageDirectory(setting: string): string {
  const folder = expandHome(setting);
  const clear = folder && dropParentSteps(folder);
  if (folder && !clear) {
    throw new Error(
      `The storage directory "${setting}" can't be used. Enter its full path without ".." in the settings.`
    );
  }
  return clear;
}

/** Whether the launch script can hand a folder with this name to the engine. */
function canMount(folder: string): boolean {
  if (process.platform !== 'win32' && folder.includes(':')) {
    return false;
  }
  try {
    validateHostPath(folder, process.platform, 'additional directory');
    return true;
  } catch {
    return false;
  }
}

/** Say why the desktop starts without the folder that the setting names. */
function describeMissingFolder(setting: string, found: string): string {
  return `The additional directory "${setting}" ${
    found
      ? `can't be used, because the path "${found}" contains a special character`
      : describeRefusedDirectory(setting)
  }, so the desktop starts without it. You can change it in the settings.`;
}

function isOpenToEveryone(folder: string): boolean {
  try {
    return (fs.statSync(folder).mode & 0o7) === 0o7;
  } catch {
    return true;
  }
}

function describeClosedFolder(folder: string, engineType: EngineType): string {
  const problem = `The desktop may not be able to open or save files in "${folder}", because ${engineType} runs it as another user.`;
  if (holdsHome(folder)) {
    return `${problem} Your home folder should stay private, so please choose another storage directory in the settings, or leave it empty for the default one.`;
  }
  return `${problem} The app does not change the permissions of this folder. To allow it, you can run: chmod o+rwx -- ${quoteForShell(
    folder
  )} - other users of this computer may then get access to the folder too.`;
}

function quoteForShell(text: string): string {
  return `'${text.replace(/'/g, "'\\''")}'`;
}

const shownNotices = new Set<string>();

/** Show each notice once, and let the launch go on. */
function showNotices(notices: string[]): void {
  const message = [...new Set(notices)].filter(
    notice => !shownNotices.has(notice)
  );
  if (message.length === 0) {
    return;
  }
  message.forEach(notice => shownNotices.add(notice));
  log.warn(message.join('\n'));
  showNotice('Folders', message);
}

/** The user's variables, in which PATH can use the inherited one: {PATH}. */
function withPath(
  serverEnvVars: KeyValueMap | undefined,
  baseEnv: NodeJS.ProcessEnv
): KeyValueMap {
  const userEnv = { ...serverEnvVars };
  if (baseEnv.PATH && 'PATH' in userEnv) {
    userEnv.PATH = userEnv.PATH.replace('{PATH}', () => baseEnv.PATH);
  }
  return userEnv;
}

/**
 * What the app's own engine commands run with, so that they reach the same
 * engine as the launch script.
 */
function engineEnv(serverEnvVars: KeyValueMap | undefined): NodeJS.ProcessEnv {
  return { ...process.env, ...withPath(serverEnvVars, process.env) };
}

const WSL_TOKEN_ENTRY = 'JUPYTER_TOKEN/u';

function findEnvValueCaseInsensitive(
  env: NodeJS.ProcessEnv | KeyValueMap | undefined,
  targetUpper: string
): string | undefined {
  if (!env) {
    return undefined;
  }
  let found: string | undefined;
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === targetUpper && typeof value === 'string') {
      found = value;
    }
  }
  return found;
}

function deleteEnvKeysCaseInsensitive(
  env: NodeJS.ProcessEnv,
  targetUpper: string
): void {
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === targetUpper) {
      delete env[key];
    }
  }
}

/**
 * Ensure `JUPYTER_TOKEN/u` is listed in Windows `WSLENV` so a WSL wrapper
 * (such as Docker Engine in WSL without Docker Desktop) forwards the session
 * token into WSL without placing it in any script or command line.
 *
 * Preserves all other colon-separated entries, replaces any existing
 * `JUPYTER_TOKEN` entry regardless of casing or flags (e.g. `/w`, `/p`, `/l`,
 * or bare), and never emits a duplicate.
 */
export function withWslEnvToken(existing?: string): string {
  const entries = (existing ?? '').split(':').filter(entry => entry.length > 0);
  const result: string[] = [];
  let inserted = false;
  for (const entry of entries) {
    const slash = entry.indexOf('/');
    const name = slash === -1 ? entry : entry.slice(0, slash);
    if (name.toUpperCase() === 'JUPYTER_TOKEN') {
      if (!inserted) {
        result.push(WSL_TOKEN_ENTRY);
        inserted = true;
      }
      continue;
    }
    result.push(entry);
  }
  if (!inserted) {
    result.push(WSL_TOKEN_ENTRY);
  }
  return result.join(':');
}

/**
 * Environment for the launch script process. The session token travels here
 * (the script passes it on with `-e JUPYTER_TOKEN`) so it never appears in the
 * script or in host `ps` output. It is set last so serverEnvVars cannot
 * override it. On Windows with Docker/Podman, `WSLENV` also includes
 * `JUPYTER_TOKEN/u` so WSL-wrapped engines receive the token.
 */
export function buildLaunchEnv(
  serverEnvVars: KeyValueMap | undefined,
  token: string,
  configDir: string,
  workspacesDir: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
  engineType: EngineType = EngineType.Docker
): NodeJS.ProcessEnv {
  const userEnv = withPath(serverEnvVars, baseEnv);
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    JUPYTER_CONFIG_DIR: baseEnv.JLAB_DESKTOP_CONFIG_DIR || configDir,
    JUPYTERLAB_WORKSPACES_DIR:
      baseEnv.JLAB_DESKTOP_WORKSPACES_DIR || workspacesDir,
    ...userEnv
  };

  if (platform === 'win32') {
    deleteEnvKeysCaseInsensitive(env, 'JUPYTER_TOKEN');
    if (engineType === EngineType.Docker || engineType === EngineType.Podman) {
      const userWslEnv = findEnvValueCaseInsensitive(userEnv, 'WSLENV');
      const existingWslEnv =
        userWslEnv !== undefined
          ? userWslEnv
          : findEnvValueCaseInsensitive(baseEnv, 'WSLENV');
      deleteEnvKeysCaseInsensitive(env, 'WSLENV');
      env.WSLENV = withWslEnvToken(existingWslEnv);
    }
  }

  env.JUPYTER_TOKEN = token;
  return env;
}

/** Names that earlier versions replaced in a storage setting too. */
const PLACEHOLDER = /\{(storageMount|additionalDir|imageRegistry|volume_mount|macAddress|podmanNetworkOpts|containerName)\}/;

/**
 * Resolve the host-side inputs (settings, paths, OS probing), hand them to
 * generateLaunchScript and write the result to a temp file.
 */
function createLaunchScript(
  serverInfo: JupyterServer.IInfo,
  engineType: EngineType,
  port: number,
  token: string,
  containerConfigName: string,
  imageVersion?: string
): {
  scriptPath: string;
  scriptEnv: Record<string, string>;
  containerName: string;
  notices: string[];
} {
  const isWin = process.platform === 'win32';

  const baseContainerConfigPath = path.join(
    __dirname,
    'config/baseContainerConfig.yml'
  );
  log.debug(
    `baseContainerConfigPath: ${baseContainerConfigPath}, containerConfigName: ${containerConfigName}`
  );

  const parser = new ContainerConfigParser(
    baseContainerConfigPath,
    requireContainerEntry(containerConfigName),
    imageVersion
  );

  if (!parser.isValid) {
    throw new Error(`Invalid container config: ${containerConfigName}`);
  }

  const customStorageDirectory = userSettings.getValue(
    SettingType.neurodesktopStorageDirectory
  ) as string;
  const storageDirectory = customStorageDirectory
    ? findStorageDirectory(customStorageDirectory)
    : getDefaultStorageDirectory(
        process.platform,
        parser.getDefaultStorageMount()
      );
  const placeholder = PLACEHOLDER.exec(customStorageDirectory)?.[0];
  if (placeholder) {
    throw new Error(
      `The storage directory "${customStorageDirectory}" can't be used because of the text ${placeholder} in it: earlier versions could take it for another folder. Open the settings and enter the full path of a folder without this text, or leave the field empty for the default folder.`
    );
  }
  // Before the old container is removed.
  validateHostPath(storageDirectory, process.platform, 'storage directory');
  const env = engineEnv(serverInfo.serverEnvVars);
  const rootlessDocker =
    engineType === EngineType.Docker &&
    detectRootlessDocker(process.platform, env);
  if (!customStorageDirectory) {
    prepareStorageDirectory({
      platform: process.platform,
      engineType,
      rootlessDocker,
      storageDirectory
    });
  }
  // The "additional working directory" setting is the only host directory
  // mounted into the container (at /data).
  const foundDirectory = findAdditionalDirectory(serverInfo.serverArgs);
  const additionalDirectory = canMount(foundDirectory) ? foundDirectory : '';
  const notices: string[] = [];
  if (serverInfo.serverArgs && !additionalDirectory) {
    notices.push(describeMissingFolder(serverInfo.serverArgs, foundDirectory));
  }
  // Such a desktop runs as another user, so it can write only to folders that
  // are open to everyone.
  if (
    process.platform === 'linux' &&
    storageDirectoryModeForEngine(engineType, rootlessDocker) === 0o777
  ) {
    for (const folder of [storageDirectory, additionalDirectory]) {
      if (folder && !isOpenToEveryone(folder)) {
        notices.push(describeClosedFolder(folder, engineType));
      }
    }
  }

  const additionalDirFsType = additionalDirectory
    ? getLinuxFileSystemType(additionalDirectory)
    : '';
  const isNfsAdditionalDirectory =
    process.platform === 'linux' &&
    ['nfs', 'nfs4'].includes(additionalDirFsType);

  const containerName = resolveContainerName(
    engineType,
    parser.getContainerName(),
    undefined,
    env
  );
  // Runs after resolveContainerName removed this user's own previous
  // container, which may still carry the legacy MAC.
  const sharedHost = detectSharedHost(engineType, containerName, env);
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

  const script = generateLaunchScript({
    parser,
    engineType,
    platform: process.platform,
    port,
    token,
    cvmfsMode: serverInfo.cvmfsMode.toString(),
    osVersion: getHostOsVersion(),
    containerName,
    sharedHost,
    storageDirectory,
    additionalDirectory,
    isNfsAdditionalDirectory,
    overrideDefaultServerArgs: serverInfo.overrideDefaultServerArgs
  });

  const ext = isWin ? 'bat' : 'sh';
  const file = isWin ? toBatchFile(script) : { script, env: {} };
  const scriptPath = createTempFile(`launch.${ext}`, file.script);

  log.info(`Server launch script created for ${engineType}`);

  if (!isWin) {
    fs.chmodSync(scriptPath, 0o700);
  }

  return { scriptPath, scriptEnv: file.env, containerName, notices };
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
      log.debug(
        `Checking if ${redactUrlForLog(url)} exists... ${r.statusCode}`
      );
    });
    req.on('error', function (err) {
      done(false);
    });
    // Per-request timeout: if a single request hangs (e.g. TCP connected
    // but no HTTP response), abort it so polling can continue.
    // The outer waitForDeadline still controls the overall timeout.
    req.setTimeout(10000, () => {
      log.debug(
        `checkIfUrlExists: request to ${redactUrlForLog(url)} timed out`
      );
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
    this._info.imageVersion = this._options.imageVersion;

    const wsSettings = new WorkspaceSettings(workingDir);
    this._info.engine = wsSettings.getValue(SettingType.engineType);
    this._info.cvmfsMode = wsSettings.getValue(SettingType.cvmfsMode);
    this._info.serverArgs = wsSettings.getValue(SettingType.serverArgs);
    this._info.overrideDefaultServerArgs = wsSettings.getValue(
      SettingType.overrideDefaultServerArgs
    );
    this._info.serverEnvVars = {
      ...wsSettings.getValue(SettingType.serverEnvVars)
    };
  }

  private _crumble?: CrumbleCracker;

  public openDesktop(): Promise<void> {
    if (!this._crumble) {
      return Promise.reject(
        new Error('Native desktop requires CrumbleCracker')
      );
    }
    return this._crumble.openDesktop();
  }

  private async _startCrumbleCracker(
    port?: number
  ): Promise<JupyterServer.IInfo> {
    if (this._info.overrideDefaultServerArgs) {
      throw new Error(
        'Custom shell launch arguments are not supported by CrumbleCracker'
      );
    }
    this._info.engine = EngineType.CrumbleCracker;
    const entry = requireContainerEntry(this._info.containerConfigName);
    const appTitle = entry.title;
    this._info.appTitle = appTitle;
    const config = new ContainerConfigParser(
      path.join(__dirname, 'config/baseContainerConfig.yml'),
      entry,
      this._info.imageVersion
    );
    if (!config.isValid) {
      throw new Error(
        `Invalid container config: ${this._info.containerConfigName}`
      );
    }
    const binary =
      process.env.NEURODESK_CC_BINARY ||
      path.join(
        process.resourcesPath,
        'crumblecracker',
        process.platform === 'win32' ? 'NeurodeskAppX.exe' : 'NeurodeskAppX'
      );
    if (!fs.existsSync(binary)) {
      throw new Error(
        'CrumbleCracker binary is missing. Install a bundled app or set NEURODESK_CC_BINARY for development.'
      );
    }
    // A refused folder must end the launch before the backend runs.
    const storage =
      findStorageDirectory(
        userSettings.getValue(SettingType.neurodesktopStorageDirectory)
      ) ||
      getDefaultStorageDirectory(
        process.platform,
        config.getDefaultStorageMount()
      );
    const name =
      'workspace-' +
      createHash('sha256')
        .update(path.resolve(this._info.workingDirectory))
        .digest('hex')
        .slice(0, 24);
    const cache = path.join(getUserDataDir(), CRUMBLECRACKER_CACHE_DIR, name);
    fs.mkdirSync(cache, { recursive: true });
    this._crumble = new CrumbleCracker({ binary, cache });
    this._info.port = port || this._options.port || (await getFreePort());
    if (this._stopping) {
      throw new LaunchCancelledError('The launch was cancelled');
    }
    this._progressView?.setStartupProgress(
      imageProgress('resolving', undefined, appTitle)
    );
    const windowsDefaultImage =
      process.platform === 'win32' &&
      isDefaultContainer(this._info.containerConfigName) &&
      !this._info.imageVersion
        ? config.getWindowsCrumbleCrackerImage()
        : undefined;
    const directory = findAdditionalDirectory(this._info.serverArgs);
    if (this._info.serverArgs && !directory) {
      showNotices([describeMissingFolder(this._info.serverArgs, '')]);
    }
    const result = await this._crumble.start(
      {
        image:
          process.env.NEURODESK_CC_IMAGE ||
          windowsDefaultImage ||
          config.getImageName(),
        name,
        port: this._info.port,
        storageMount: config.getDefaultStorageMount(),
        storage,
        directory,
        cvmfs: process.env.NEURODESK_CC_CVMFS !== '0',
        env: this._info.serverEnvVars,
        appTitle
      },
      status => {
        if (!this._stopping) {
          this._progressView?.setStartupProgress(status);
        }
      }
    );
    if (this._stopping) {
      throw new LaunchCancelledError('The launch was cancelled');
    }
    this._info.token = result.token;
    this._info.url = new URL(result.url);
    this._info.url.searchParams.set('token', result.token);
    return this._info;
  }

  get info(): JupyterServer.IInfo {
    return this._info;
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
    // A legacy 'tinyrange' value is migrated on settings read; route it to
    // the native backend too in case one reaches here some other way.
    if (
      this._info.engine === EngineType.CrumbleCracker ||
      this._info.engine === EngineType.TinyRange
    ) {
      this._startServer = this._startCrumbleCracker(port).catch(async error => {
        if (!this._stopping) {
          throw error;
        }
        // The next launch may only start once this virtual machine is gone.
        await this._crumble?.stop().catch(() => undefined);
        throw new LaunchCancelledError('The launch was cancelled');
      });
      this._trackLaunch();
      return this._startServer;
    }
    let started = false;
    let stderrChunks: string[] = [];
    let stdoutChunks: string[] = [];

    log.info('Starting Jupyter server....');
    this._startServer = new Promise<JupyterServer.IInfo>(
      // eslint-disable-next-line no-async-promise-executor
      async (resolve, reject) => {
        this._cancelStart = () =>
          reject(new LaunchCancelledError('The launch was cancelled'));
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

        log.info(`ServerApp.port=${this._info.port}`);

        let launchScriptPath: string;
        let containerName: string;
        let scriptEnv: Record<string, string>;
        let notices: string[];
        try {
          ({
            scriptPath: launchScriptPath,
            scriptEnv,
            containerName,
            notices
          } = createLaunchScript(
            this._info,
            this._info.engine,
            this._info.port,
            this._info.token,
            this._info.containerConfigName,
            this._info.imageVersion
          ));
        } catch (error) {
          reject(error);
          return;
        }
        this._info.containerName = containerName;
        showNotices(notices);
        this._launchScriptPath = launchScriptPath;

        const jlabWorkspacesDir = path.join(
          this._info.workingDirectory,
          '.jupyter',
          'desktop-workspaces'
        );

        const execOptions = {
          cwd: ENGINE_DIR,
          shell: isWin ? 'cmd.exe' : '/bin/bash',
          env: {
            ...buildLaunchEnv(
              this._info.serverEnvVars,
              this._info.token,
              getUserDataDir(),
              jlabWorkspacesDir,
              process.env,
              process.platform,
              this._info.engine
            ),
            ...scriptEnv
          },
          timeout: 500000000
        };

        // console.debug(
        //   `Server launch parameters:\n  [script]: ${launchScriptPath}\n  [options]: ${JSON.stringify(
        //     execOptions
        //   )}`
        // );

        // Not execFile: it kills the script once its output exceeds a limit,
        // which a long download with live progress would reach.
        this._nbServer = spawn(launchScriptPath, [], execOptions);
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
          this._serverStartFailed();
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
              deadline.ended = true;
              started = true;
              this._cleanupLaunchScript();
              resolve(this._info);
            } else {
              log.error("Server didn't start in time");
              if (this._isPulling) {
                fail(stalledDownload());
                return;
              }
              fail(
                new Error(
                  formatContainerError(
                    `Failed to launch container on port ${this._info.port}`,
                    stderrChunks,
                    stdoutChunks
                  )
                )
              );
            }
          })
          .catch(err => {
            log.error('Server start race failed:', err);
            fail(err);
          });

        // The desktop prints its link with the token. The prefix is no secret,
        // and a link can have it in another form ("jlab%3Asrvr%3A").
        const hideToken = (text: string) => {
          const secret = (this._info.token || '').replace(
            SERVER_TOKEN_PREFIX,
            ''
          );
          return secret ? text.split(secret).join('<token>') : text;
        };

        const onStdout = (output: string) => {
          if (this._stopping) {
            return;
          }
          // console.debug(`stdout: ${data}`);
          const data = this._followPull(hideToken(output), deadline);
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

        const onStderr = (output: string) => {
          if (this._stopping) {
            return;
          }
          // console.debug(`stderr: ${data}`);
          const data = this._followPull(hideToken(output), deadline);
          if (!data) {
            return;
          }
          if (data.includes('The input device is not a TTY.')) {
            log.error('The input device is not a TTY.');
            // Handle the error appropriately here
          } else {
            log.warn(`stderr: ${data}`);
            if (!started) {
              stderrChunks = stderrChunks.concat(data);
            }
            if (this._progressView) {
              this._progressView.setChildProcessLog(data);
            } else {
              log.debug('no progress view');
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
          if (_code === 0 && !started) {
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

            if (!this._stopping && this._restartCount < SERVER_RESTART_LIMIT) {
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
                    formatContainerError(
                      'Container process terminated',
                      stderrChunks
                    )
                  )
            );
          }
        };

        this._nbServer.on('exit', (code, signal) => {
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
   * @return a promise that is resolved when the server has stopped.
   */
  public stop(): Promise<void> {
    this._stopping = true;
    if (this._crumble) {
      return this._crumble.stop();
    }
    // If stop has already been initiated, just return the promise
    if (this._stopServer) {
      return this._stopServer;
    }
    this._cleanupLaunchScript();
    if (this._deadline) {
      this._deadline.ended = true;
    }

    this._stopServer = new Promise<void>((resolve, reject) => {
      if (this._nbServer === undefined) {
        resolve();
        return;
      }

      this._killLauncher();

      if (!isValidEngineType(this._info.engine)) {
        resolve();
        return;
      }

      // Container removal stops Jupyter and avoids racing the HTTP shutdown.
      execFile(
        this._info.engine,
        ['rm', '-f', this._info.containerName],
        {
          cwd: ENGINE_DIR,
          env: engineEnv(this._info.serverEnvVars),
          timeout: 10000
        },
        (error, _stdout, stderr) => {
          if (
            error &&
            (error.killed ||
              error.signal ||
              (error as NodeJS.ErrnoException).code === 'ENOENT' ||
              !/no such container|no container with name or ID/i.test(stderr))
          ) {
            reject(error);
          } else {
            resolve();
          }
        }
      );
    });
    const cancelStart = () => this._cancelStart?.();
    this._stopServer.then(cancelStart, cancelStart);
    return this._stopServer;
  }

  /** Whether stop() was called or the launch failed. */
  get stopped(): boolean {
    return this._stopServer !== null;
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

  private _cleanupLaunchScript(): void {
    if (!this._launchScriptPath) {
      return;
    }
    const scriptPath = this._launchScriptPath;
    this._launchScriptPath = null;
    try {
      fs.unlinkSync(scriptPath);
      fs.rmdirSync(path.dirname(scriptPath));
      log.debug('delete launchScriptPath', scriptPath);
    } catch {
      // Best-effort cleanup; file may already have been removed.
    }
  }

  private _serverStartFailed(): void {
    if (this._stopping) {
      return;
    }
    this._cleanupListeners();
    this._cleanupLaunchScript();
    // Kill the child process (launch script running docker logs -f)
    if (this._nbServer && !this._nbServer.killed) {
      this._killLauncher();
    }
    // Remove the orphaned container asynchronously (don't block)
    if (
      this._info.containerName &&
      (this._info.engine === EngineType.Docker ||
        this._info.engine === EngineType.Podman)
    ) {
      const engine = this._info.engine;
      const container = this._info.containerName;
      const env = engineEnv(this._info.serverEnvVars);
      if (process.platform === 'linux') {
        execFile(
          'timeout',
          ['30', engine, 'rm', '-f', container],
          { cwd: ENGINE_DIR, env },
          () => {
            // Best-effort orphan cleanup
          }
        );
      } else {
        execFile(
          engine,
          ['rm', '-f', container],
          { cwd: ENGINE_DIR, env },
          () => {
            // Best-effort orphan cleanup
          }
        );
      }
    }
    // Server didn't start, resolve stop promise
    this._stopServer = Promise.resolve();
  }

  /** Stop the launch script and everything that it started. */
  private _killLauncher(): void {
    if (process.platform !== 'win32') {
      this._nbServer.kill();
      return;
    }
    // kill() would only end cmd.exe. A script that has ended is left alone, as
    // another program may have its process ID by now.
    const { pid, exitCode, signalCode } = this._nbServer;
    if (pid && (exitCode ?? signalCode ?? null) === null) {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], () => {
        // Best-effort process cleanup
      });
    }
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
  private _launchScriptPath: string | null = null;
  private _stopServer: Promise<void> = null;
  private _startServer: Promise<JupyterServer.IInfo> = null;
  private _options: JupyterServer.IOptions;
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
  private _restartCount: number = 0;
  private _progressView: ProgressView;
  private _pullProgress = new PullProgress();
  private _isPulling: boolean = false;
  private _deadline?: ILaunchDeadline;
  private _cancelStart?: () => void;
  private _launching = false;

  /**
   * Show the image download, and let it run for as long as data arrives.
   *
   * @return the output without the layer progress lines.
   */
  private _followPull(data: string, deadline: ILaunchDeadline): string {
    // Windows also prints the script itself, so only a whole line counts.
    const lines = data.split(/[\r\n]+/).map(line => line.trim());
    if (lines.includes(PULL_STARTED_MARKER)) {
      this._isPulling = true;
      deadline.value = Date.now() + PULL_STALL_TIMEOUT;
      this._showDownload('Downloading image', 'Contacting the image registry');
    }
    if (!this._isPulling) {
      return data;
    }

    const { advanced, log: output } = this._pullProgress.update(data);
    if (advanced) {
      deadline.value = this._pullProgress.canDetectStall
        ? Date.now() + PULL_STALL_TIMEOUT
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
    return output;
  }

  private _showPullProgress() {
    const { receivedBytes, receivedLayers, totalLayers } = this._pullProgress;
    const size = receivedBytes
      ? `, ${(receivedBytes / 1e6).toFixed(0)} MB received`
      : '';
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
    /** Display name from the catalog entry (e.g. "Microscopy"). */
    appTitle?: string;
    imageVersion?: string;
    containerName?: string;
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
    progressView?: ProgressView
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

    log.debug(
      '~ createFreeServer',
      opts?.token ? { ...opts, token: '<redacted>' } : opts
    );
    item = this._createServer(opts);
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
   */
  async createServer(
    opts?: JupyterServer.IOptions,
    progressView?: ProgressView
  ): Promise<JupyterServerFactory.IFactoryItem> {
    let item: JupyterServerFactory.IFactoryItem;
    log.info(
      '~ createServer',
      opts?.token ? { ...opts, token: '<redacted>' } : opts
    );

    const unused = await this._findUnusedServer(opts);
    // Nothing may be awaited between this check and "used" below, or two
    // launches at the same time could both pass.
    if (!opts?.containerConfigName && this._isDefaultContainerInUse()) {
      throw new Error(
        'Neurodesk is already running in another window. Close that session first, then open the file or folder again.'
      );
    }

    item = unused || this._createServer(opts, progressView);
    item.used = true;

    item.server.start().catch(error => {
      log.error('~ Failed to start server', error);
      this._removeServer(item.factoryId);
    });

    log.debug('~ createServer ~ ', item.factoryId);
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
          this._removeServer(factoryId);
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
    return Promise.all(stopPromises);
  }

  /**
   * Whether a CrumbleCracker session is starting, running or stopping. Its
   * backend holds the workspace cache open while it runs.
   */
  hasCrumbleCrackerServer(): boolean {
    return this._servers.some(
      item =>
        item.server.info.engine === EngineType.CrumbleCracker ||
        item.server.info.engine === EngineType.TinyRange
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
   * A desktop has one container per user, so starting it again for a file
   * would remove the container that another window is using.
   */
  private _isDefaultContainerInUse(): boolean {
    return this._servers.some(
      ({ server, used }) =>
        used &&
        !server.stopped &&
        (server.info.engine === EngineType.Docker ||
          server.info.engine === EngineType.Podman) &&
        isDefaultContainer(server.info.containerConfigName)
    );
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

    this._servers.push(item);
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
