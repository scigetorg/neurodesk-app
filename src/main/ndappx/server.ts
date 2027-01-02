/* eslint-disable camelcase -- field names follow the NeurodeskAppX HTTP API */
import log from 'electron-log';
import * as path from 'path';
import { escapeXML } from 'ejs';
import { ISignal, Signal } from '@lumino/signaling';
import { getBaseContainerConfigPath, getNdappxBinaryPath } from '../appPaths';
import {
  defaultContainerId,
  getContainerCatalog,
  isDefaultContainer,
  requireContainerEntry
} from '../config/catalogInstance';
import { IContainerCatalogEntry } from '../config/containerCatalogSchema';
import { ContainerConfigParser } from '../config/containerConfigParser';
import { canonicalDirectory, IContainerMount } from '../config/containerMounts';
import {
  CvmfsMode,
  EngineType,
  SettingType,
  userSettings,
  WorkspaceSettings
} from '../config/settings';
import { getDefaultStorageDirectory } from '../config/storageMount';
import { findStorageDirectory, showNotices } from '../config/storagePath';
import { EventTypeMain } from '../eventtypes';
import { ILaunchDiagnostics, LaunchCancelledError } from '../launchErrors';
import { ProgressView } from '../progressview/progressview';
import type { IServer, JupyterServer } from '../server';
import {
  createDirectory,
  describeRefusedDirectory,
  findAdditionalDirectory,
  getFreePort,
  getUserDataDir
} from '../utils';
import { formatOperationProgress } from './progress';
import { buildVMRequest, NDAPPX_HOME_ID } from './request';
import { INdappxSessionOptions, NdappxSession } from './session';
import { IInfo, IJupyterConnection, IOperation, IVM } from './types';

const GLASS_TITLE = 'Neurodesk';
const SHUTDOWN_TIMEOUT_SECONDS = 30;

/**
 * NeurodeskAppX ships for Apple Silicon macOS, Linux x64/ARM64 and Windows x64.
 *
 * The currently pinned release (v0.10.1) predates `jupyter_first`, and native
 * Glass crashes on Windows RDP / OpenGL 1.1 display adapters. Until a
 * `jupyter_first`-capable release is published and pinned in `package.json`,
 * Windows support is hidden in Settings unless `NEURODESK_NDAPPX_PATH` points
 * to a newer local build.
 */
export function isNdappxSupported(
  platform: string = process.platform,
  arch: string = process.arch,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return (
    (platform === 'darwin' && arch === 'arm64') ||
    (platform === 'linux' && (arch === 'x64' || arch === 'arm64')) ||
    (platform === 'win32' &&
      arch === 'x64' &&
      Boolean(env.NEURODESK_NDAPPX_PATH))
  );
}

/**
 * Choose whether this session runs in Jupyter-first mode ('lab', rendered
 * inside Electron like Docker/Podman) or native Glass window mode ('native').
 *
 * When `capabilities.jupyter_first` is true, Jupyter-first is preferred by
 * default because native Glass requires OpenGL 2.0+ and crashes on RDP /
 * software-rendered Windows hosts. On Windows without an explicit
 * `NEURODESK_NDAPPX_MODE=native` override, a binary lacking `jupyter_first`
 * fails fast before pulling the VM image.
 */
export function selectNdappxDisplayMode(
  capabilities: IInfo['capabilities'],
  modeOverride: string | undefined = process.env.NEURODESK_NDAPPX_MODE,
  platform: string = process.platform
): 'lab' | 'native' {
  const normalized = modeOverride?.trim().toLowerCase();
  if (normalized === 'jupyter' || normalized === 'lab') {
    if (!capabilities.jupyter_first) {
      throw new Error(
        'This NeurodeskAppX build does not support Jupyter-first mode.'
      );
    }
    return 'lab';
  }
  if (normalized === 'native' || normalized === 'glass') {
    if (!capabilities.native_glass) {
      throw new Error(
        'This NeurodeskAppX build does not support native Glass mode.'
      );
    }
    return 'native';
  }
  if (capabilities.jupyter_first) {
    return 'lab';
  }
  if (platform === 'win32' || platform === 'windows') {
    throw new Error(
      'NeurodeskAppX on Windows requires a build with Jupyter-first support. ' +
        'Set NEURODESK_NDAPPX_MODE=native to try the native desktop window, or select Docker or Podman in Settings.'
    );
  }
  if (capabilities.native_glass) {
    return 'native';
  }
  throw new Error(
    'This NeurodeskAppX build supports neither Jupyter-first nor native Glass mode.'
  );
}

/**
 * Validate and normalize the private Jupyter connection returned by
 * `POST /v1/vms` in Jupyter-first mode. Never includes the token in errors.
 */
export function buildJupyterLabUrl(
  connection: IJupyterConnection | undefined,
  expectedPort: number
): URL {
  if (!connection || !connection.url || !connection.token) {
    throw new Error(
      'NeurodeskAppX started the VM without returning Jupyter connection details'
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(connection.url);
  } catch {
    throw new Error('NeurodeskAppX returned an invalid Jupyter URL');
  }
  if (parsed.protocol !== 'http:' || parsed.hostname !== '127.0.0.1') {
    throw new Error(
      `NeurodeskAppX Jupyter URL must use IPv4 loopback, got ${parsed.protocol}//${parsed.hostname}`
    );
  }
  if (parsed.port && Number(parsed.port) !== expectedPort) {
    throw new Error(
      `NeurodeskAppX Jupyter URL port ${parsed.port} did not match requested port ${expectedPort}`
    );
  }
  if (!parsed.port) {
    parsed.port = String(expectedPort);
  }
  if (!parsed.pathname || parsed.pathname === '/') {
    parsed.pathname = '/lab';
  }
  parsed.searchParams.set('token', connection.token);
  return parsed;
}

/**
 * Resolve the VM image reference for a catalog entry. Entries without an
 * `ndappx` block are rejected before pulling, except the default Neurodesk
 * entry which falls back to NeurodeskAppX's default VM image when the live
 * remote catalog does not yet carry an `ndappx` field.
 */
export function resolveNdappxImageReference(
  entry: IContainerCatalogEntry,
  containerConfigName: string,
  parser: ContainerConfigParser,
  defaultImage?: string
): string {
  const configured = parser.getNdappxImageName();
  if (configured) {
    return configured;
  }
  if (isDefaultContainer(containerConfigName) && defaultImage) {
    return defaultImage;
  }
  throw new Error(
    `"${entry.title}" is not yet supported by NeurodeskAppX because it does not declare a VM image. Please select Docker or Podman in Settings.`
  );
}

/** State of a running NeurodeskAppX session, as shown in the session window. */
export interface INativeSessionStatus {
  /**
   * open: the desktop window is showing (native mode).
   * closed: the window was closed; the VM keeps running (native mode).
   * opening: a reopen request is in progress (native mode).
   * ended: the VM or the NeurodeskAppX process is gone (both lab and native).
   */
  state: 'open' | 'closed' | 'opening' | 'ended';
  message?: string;
}

export interface INdappxServerTestHooks {
  createSession?: (options: INdappxSessionOptions) => NdappxSession;
  platform?: string;
  arch?: string;
  env?: NodeJS.ProcessEnv;
  modeOverride?: string;
}

/**
 * Server for the NeurodeskAppX engine. It pulls the VM image, boots it via
 * the headless HTTP API, and either renders JupyterLab in the session window
 * (`displayMode: 'lab'` when `capabilities.jupyter_first` is true) or opens
 * the native Glass desktop window (`displayMode: 'native'`).
 */
export class NdappxServer implements IServer {
  constructor(
    options: JupyterServer.IOptions,
    progressView?: ProgressView,
    hooks?: INdappxServerTestHooks
  ) {
    this._options = options;
    this._progressView = progressView;
    this._hooks = hooks;
    const workingDir =
      options.workingDirectory || userSettings.resolvedWorkingDirectory;
    const wsSettings = new WorkspaceSettings(workingDir);
    const containerConfigName =
      options.containerConfigName || defaultContainerId();
    this._containerEntry = getContainerCatalog().getEntry(containerConfigName);
    this._info = {
      type: 'local',
      displayMode: 'native',
      engine: EngineType.NeurodeskAppX,
      url: null,
      port: null,
      token: null,
      workingDirectory: workingDir,
      containerConfigName,
      imageVersion: options.imageVersion,
      serverArgs: wsSettings.getValue(SettingType.serverArgs),
      overrideDefaultServerArgs: wsSettings.getValue(
        SettingType.overrideDefaultServerArgs
      ),
      serverEnvVars: {
        ...wsSettings.getValue(SettingType.serverEnvVars)
      },
      cvmfsMode: wsSettings.getValue(SettingType.cvmfsMode)
    };
  }

  get info(): JupyterServer.IInfo {
    return this._info;
  }

  get imageReference(): string | null {
    return this._imageReference;
  }

  get launchDiagnostics(): ILaunchDiagnostics {
    return { ...this._launchDiagnostics };
  }

  get containerEntry(): IContainerCatalogEntry {
    this._containerEntry ??= requireContainerEntry(
      this._info.containerConfigName
    );
    return this._containerEntry;
  }

  get launching(): boolean {
    return this._launching;
  }

  get stopping(): boolean {
    return this._stopping;
  }

  get stopped(): boolean {
    return this._stopped;
  }

  get status(): INativeSessionStatus {
    return this._status;
  }

  get statusChanged(): ISignal<this, INativeSessionStatus> {
    return this._statusChanged;
  }

  get started(): Promise<boolean> {
    return new Promise<boolean>((resolve, reject) => {
      const check = () => {
        if (this._startServer) {
          this._startServer.then(() => resolve(true)).catch(reject);
        } else {
          setTimeout(check, 100);
        }
      };
      check();
    });
  }

  start(port?: number): Promise<JupyterServer.IInfo> {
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
    this._launchDiagnostics = {
      stage: 'prepare',
      timedOut: false,
      imagePulled: false,
      engineMissing: false,
      launcherExitedEarly: false
    };
    this._startServer = this._start(port)
      .catch(async error => {
        const cancelled = this._stopping;
        if (!cancelled) {
          log.error('NeurodeskAppX session failed to start:', error);
        }
        await this.stop().catch(stopErr => {
          log.error('Failed to clean up NeurodeskAppX after error:', stopErr);
        });
        if (cancelled) {
          throw new LaunchCancelledError('The launch was cancelled');
        }
        throw error;
      })
      .finally(() => {
        this._launching = false;
      });
    return this._startServer;
  }

  stop(): Promise<void> {
    if (!this._stopServer) {
      this._stopping = true;
      this._stopServer = (async () => {
        try {
          if (this._session) {
            await this._session.shutdown(SHUTDOWN_TIMEOUT_SECONDS);
            log.info('NeurodeskAppX session shut down');
          }
        } finally {
          this._stopped = true;
        }
      })();
    }
    return this._stopServer;
  }

  /** Reopen the desktop window after the user closed it (native Glass mode). */
  async reopenDesktop(): Promise<void> {
    if (
      !this._session ||
      this._info.displayMode !== 'native' ||
      this._status.state !== 'closed'
    ) {
      return;
    }
    this._setStatus({ state: 'opening' });
    try {
      await this._session.openGlass({ title: GLASS_TITLE });
      this._setStatus({ state: 'open' });
    } catch (error) {
      log.error('Failed to reopen the NeurodeskAppX desktop:', error);
      this._setStatus({ state: 'closed', message: (error as Error).message });
    }
  }

  private _checkCancelled(): void {
    if (this._stopping) {
      throw new LaunchCancelledError('The launch was cancelled');
    }
  }

  private _redactToken(text: string): string {
    const token = this._info.token;
    return token ? text.split(token).join('<token>') : text;
  }

  private async _start(port?: number): Promise<JupyterServer.IInfo> {
    const platform = this._hooks?.platform ?? process.platform;
    const arch = this._hooks?.arch ?? process.arch;
    const env = this._hooks?.env ?? process.env;
    if (
      !(
        (platform === 'darwin' && arch === 'arm64') ||
        (platform === 'linux' && (arch === 'x64' || arch === 'arm64')) ||
        (platform === 'win32' && arch === 'x64')
      )
    ) {
      throw new Error(
        `This computer (${platform}/${arch}) is not supported by NeurodeskAppX. Please select Docker or Podman in Settings.`
      );
    }

    const entry = this.containerEntry;
    const parser = new ContainerConfigParser(
      getBaseContainerConfigPath(),
      entry,
      this._options.imageVersion
    );
    if (!parser.isValid) {
      throw new Error(
        `Invalid container config: ${this._info.containerConfigName}`
      );
    }
    this._info.imageVersion = parser.getImageVersion();

    // Validate storage & additional directories before spawning the daemon so
    // bad settings fail fast with the same diagnostics as Docker/Podman.
    const storageMount = parser.getDefaultStorageMount();
    const defaultFolder = getDefaultStorageDirectory(platform, storageMount);
    const customStorage = userSettings.getValue(
      SettingType.neurodesktopStorageDirectory
    );
    const rawStorage = customStorage
      ? findStorageDirectory(
          customStorage,
          defaultFolder,
          this._info.serverEnvVars,
          EngineType.NeurodeskAppX
        )
      : defaultFolder;
    if (!path.isAbsolute(rawStorage)) {
      throw new Error(
        `The storage directory "${customStorage}" can't be used. Enter its full path in the settings.`
      );
    }
    if (!customStorage) {
      createDirectory(rawStorage);
    }
    const storageDirectory = path.resolve(rawStorage);
    const additionalDirectory = this._info.serverArgs
      ? findAdditionalDirectory(this._info.serverArgs)
      : '';
    if (this._info.serverArgs && !additionalDirectory) {
      showNotices([
        `The additional directory "${
          this._info.serverArgs
        }" ${describeRefusedDirectory(
          this._info.serverArgs
        )}, so the desktop starts without it. You can change it in the settings.`
      ]);
    }

    // Fail fast for catalog entries that do not support NeurodeskAppX.
    if (
      !parser.getNdappxImageName() &&
      !isDefaultContainer(this._info.containerConfigName)
    ) {
      resolveNdappxImageReference(
        entry,
        this._info.containerConfigName,
        parser
      );
    }

    const command = getNdappxBinaryPath(platform);
    const cacheDir = path.join(getUserDataDir(), 'ndappx-cache');
    log.info(`NeurodeskAppX launch: command=${command} cacheDir=${cacheDir}`);

    this._launchDiagnostics.stage = 'engine_check';
    this._progress('Starting NeurodeskAppX', '');

    const sessionOptions: INdappxSessionOptions = {
      command,
      args: ['--cache-dir', cacheDir],
      onLog: text => {
        const safe = this._redactToken(text);
        log.info(`[ndappx] ${safe.trimEnd()}`);
        this._progressView?.setChildProcessLog(safe);
      },
      onExit: (code, signal) => {
        if (!this._stopping) {
          this._stopped = true;
          log.error(
            `NeurodeskAppX exited unexpectedly (code=${code}, signal=${signal})`
          );
          this._setStatus({
            state: 'ended',
            message: `NeurodeskAppX exited unexpectedly (code ${code}${
              signal ? `, signal ${signal}` : ''
            }).`
          });
        }
      }
    };
    const session = this._hooks?.createSession
      ? this._hooks.createSession(sessionOptions)
      : new NdappxSession(sessionOptions);
    this._session = session;

    try {
      await session.start();
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        this._launchDiagnostics.engineMissing = true;
      } else {
        this._launchDiagnostics.launcherExitedEarly = true;
      }
      throw error;
    }
    this._checkCancelled();

    this._progress('Checking virtualization', '');
    const { info, virtualization } = await session.checkHost();
    this._checkCancelled();

    const vmPlatform = info.platform?.os === 'windows' ? 'win32' : platform;
    const displayMode = selectNdappxDisplayMode(
      info.capabilities,
      this._hooks?.modeOverride ?? env.NEURODESK_NDAPPX_MODE,
      vmPlatform
    );
    this._info.displayMode = displayMode;
    log.info(
      `NeurodeskAppX ${info.version} on ${info.platform.os}/${info.platform.arch}, backend=${virtualization.backend}, displayMode=${displayMode}`
    );

    const reference = resolveNdappxImageReference(
      entry,
      this._info.containerConfigName,
      parser,
      info.defaults.image
    );
    this._imageReference = reference;

    const onPullProgress = (op: IOperation) => {
      if (op.phase === 'downloading') {
        this._launchDiagnostics.imagePulled = true;
      }
      const { title, detail } = formatOperationProgress(op);
      this._progress(title, detail, true);
    };

    this._launchDiagnostics.stage = 'image_download';
    const image = await session.pull(reference, onPullProgress);
    this._checkCancelled();
    if (!image.cache_hit) {
      this._launchDiagnostics.imagePulled = true;
    }
    log.info(
      `NeurodeskAppX image ready: ${image.reference} ${image.digest} (cache_hit=${image.cache_hit})`
    );

    const hostPort =
      displayMode === 'lab'
        ? port || this._options.port || (await getFreePort())
        : undefined;
    this._checkCancelled();

    const vmRequest = buildVMRequest({
      imageId: image.image_id,
      imageVersion: this._info.imageVersion,
      storageDirectory,
      additionalDirectory,
      cvmfsEnabled: this._info.cvmfsMode !== CvmfsMode.Download,
      defaults: info.defaults,
      platform: vmPlatform,
      homeId: parser.getVolumeMount() || NDAPPX_HOME_ID,
      jupyterHostPort: hostPort
    });
    // env is returned in VM config; log only non-sensitive fields.
    log.info(
      `NeurodeskAppX VM: memory=${vmRequest.memory_mib}MiB cpus=${
        vmRequest.cpus
      } home=${vmRequest.home?.mode} storage=${
        vmRequest.storage.host_path
      } shares=${vmRequest.shares
        .map(s => `${s.host_path}:${s.guest_path}`)
        .join(',')} cvmfs=${vmRequest.cvmfs.enabled}${
        vmRequest.jupyter ? ` jupyterPort=${vmRequest.jupyter.host_port}` : ''
      }`
    );

    const onVmProgress = (op: IOperation) => {
      if (op.phase === 'starting_jupyter') {
        this._launchDiagnostics.stage = 'jupyter_startup';
      }
      const { title, detail } = formatOperationProgress(op);
      this._progress(title, detail);
    };

    this._launchDiagnostics.stage = 'container_start';
    const vmResult = await session.startVm(vmRequest, onVmProgress);
    this._checkCancelled();

    const mounts: IContainerMount[] = [
      {
        hostDirectory: canonicalDirectory(storageDirectory),
        realDirectory: canonicalDirectory(storageDirectory, false),
        jupyterFolder: storageMount
      }
    ];
    if (additionalDirectory) {
      mounts.push({
        hostDirectory: canonicalDirectory(additionalDirectory),
        realDirectory: canonicalDirectory(additionalDirectory, false),
        jupyterFolder: 'data'
      });
    }
    this._info.mounts = mounts;

    if (displayMode === 'lab') {
      const labUrl = buildJupyterLabUrl(vmResult.jupyter, hostPort);
      this._info.port = Number(labUrl.port) || hostPort;
      this._info.token = vmResult.jupyter.token;
      this._info.url = labUrl;
      log.info(
        `NeurodeskAppX JupyterLab ready on 127.0.0.1:${this._info.port}`
      );
    } else {
      await session.openGlass({ title: GLASS_TITLE }, onVmProgress);
      this._checkCancelled();
      this._setStatus({ state: 'open' });
    }

    session.watchVm(vm => this._onVmSnapshot(vm));
    return this._info;
  }

  private _onVmSnapshot(vm: IVM | null): void {
    // Transient poll failures are ignored; process exit is reported by onExit.
    if (!vm || this._stopping) {
      return;
    }
    if (vm.state === 'failed' || vm.state === 'stopped') {
      const message =
        vm.last_error?.message ||
        (vm.state === 'failed'
          ? 'The virtual machine failed.'
          : 'The virtual machine stopped.');
      if (this._info.displayMode === 'lab') {
        log.error(`NeurodeskAppX VM ${vm.state}: ${message}`);
      }
      this._setStatus({ state: 'ended', message });
      // Shut down the idle daemon so another window is not blocked.
      void this.stop().catch(err => {
        log.error('Failed to shut down NeurodeskAppX after VM exit:', err);
      });
      return;
    }
    if (
      this._info.displayMode !== 'native' ||
      this._status.state === 'opening'
    ) {
      return;
    }
    const glass = vm.glass?.state;
    if (glass === 'open' || glass === 'starting') {
      this._setStatus({ state: 'open' });
    } else if (this._status.state !== 'ended') {
      this._setStatus({
        state: 'closed',
        message: glass === 'failed' ? vm.last_error?.message : undefined
      });
    }
  }

  private _setStatus(status: INativeSessionStatus): void {
    if (
      this._status.state === status.state &&
      this._status.message === status.message
    ) {
      return;
    }
    // Once ended, only a new session can change the state.
    if (this._status.state === 'ended') {
      return;
    }
    this._status = status;
    this._statusChanged.emit(status);
  }

  private _progress(title: string, detail: string, cancellable = false): void {
    const rows: string[] = [];
    if (detail) {
      rows.push(`<div class="message-row">${escapeXML(detail)}</div>`);
    }
    if (cancellable) {
      rows.push(
        `<div class="message-row"><a href="javascript:void(0);" onclick="sendMessageToMain('${EventTypeMain.CancelSessionLaunch}')">Cancel</a></div>`
      );
    }
    this._progressView?.setProgress(title, rows.join(''), true);
  }

  private _options: JupyterServer.IOptions;
  private _progressView?: ProgressView;
  private _hooks?: INdappxServerTestHooks;
  private _containerEntry?: IContainerCatalogEntry;
  private _info: JupyterServer.IInfo;
  private _imageReference: string | null = null;
  private _session: NdappxSession | null = null;
  private _startServer: Promise<JupyterServer.IInfo> | null = null;
  private _stopServer: Promise<void> | null = null;
  private _launching = false;
  private _stopping = false;
  private _stopped = false;
  private _launchDiagnostics: ILaunchDiagnostics = {
    stage: 'prepare',
    timedOut: false,
    imagePulled: false,
    engineMissing: false,
    launcherExitedEarly: false
  };
  private _status: INativeSessionStatus = { state: 'opening' };
  private _statusChanged = new Signal<this, INativeSessionStatus>(this);
}
