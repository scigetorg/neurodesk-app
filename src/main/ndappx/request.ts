/* eslint-disable camelcase -- field names follow the NeurodeskAppX HTTP API */
import { IInfo, IVMRequest } from './types';

export const NDAPPX_VM_NAME = 'neurodesk';
export const NDAPPX_HOME_ID = 'neurodesk';

export interface IVMRequestParams {
  imageId: string;
  /** Image version picked in the welcome view (e.g. 2026-07-11). */
  imageVersion: string;
  storageDirectory: string;
  /** Host directory mounted at /data, already resolved; '' for none. */
  additionalDirectory: string;
  /**
   * Stream tools from CVMFS (CvmfsMode.Stream). False matches
   * CvmfsMode.Download, which disables CVMFS in the guest.
   */
  cvmfsEnabled: boolean;
  defaults: IInfo['defaults'];
  /** Host platform (defaults to process.platform). */
  platform?: string;
  /** Explicit home mode override; otherwise derived from platform and defaults. */
  homeMode?: 'persistent' | 'ephemeral';
  /** Persistent home volume identifier (defaults to NDAPPX_HOME_ID). */
  homeId?: string;
  /** When set, start authenticated JupyterLab on 127.0.0.1:<port> without Glass. */
  jupyterHostPort?: number;
  /** 0/undefined means use the API default. */
  memoryMib?: number;
  cpus?: number;
}

/**
 * Determine the home mount mode. Windows WHP does not yet support persistent
 * image mounts even when /v1/info reports home_mode: "persistent", so default
 * to ephemeral on Windows until upstream adds Windows persistent mounts.
 */
export function resolveHomeMode(
  defaults: Pick<IInfo['defaults'], 'home_mode'>,
  platform: string = process.platform,
  override?: 'persistent' | 'ephemeral'
): 'persistent' | 'ephemeral' {
  if (override) {
    return override;
  }
  if (platform === 'win32' || platform === 'windows') {
    return 'ephemeral';
  }
  return defaults.home_mode || 'persistent';
}

/**
 * Sanitize a persistent home ID to match the NeurodeskAppX OpenAPI pattern
 * `^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$`.
 */
export function sanitizeHomeId(raw?: string): string {
  if (!raw) {
    return NDAPPX_HOME_ID;
  }
  const cleaned = raw
    .replace(/[^A-Za-z0-9_-]/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .slice(0, 64);
  return cleaned || NDAPPX_HOME_ID;
}

/**
 * Build the POST /v1/vms body from app settings. Pure: no fs or Electron.
 */
export function buildVMRequest(params: IVMRequestParams): IVMRequest {
  const env: { [key: string]: string } = {
    NEURODESKTOP_VERSION: params.imageVersion
  };

  // Streaming uses host-managed CVMFS, which the API recommends; it supplies
  // CVMFS_DISABLE itself, so it must not be set here.
  const cvmfsEnabled = params.cvmfsEnabled;
  if (!cvmfsEnabled) {
    env.CVMFS_DISABLE = 'true';
  }

  const homeMode = resolveHomeMode(
    params.defaults,
    params.platform,
    params.homeMode
  );
  const home: IVMRequest['home'] =
    homeMode === 'ephemeral'
      ? { mode: 'ephemeral' }
      : { mode: 'persistent', id: sanitizeHomeId(params.homeId) };

  const req: IVMRequest = {
    image_id: params.imageId,
    name: NDAPPX_VM_NAME,
    memory_mib: params.memoryMib || params.defaults.memory_mib,
    cpus: params.cpus || params.defaults.cpus,
    user: params.defaults.user,
    home,
    storage: { host_path: params.storageDirectory, create: true },
    shares: [],
    network: { enabled: true, allow_internet: true },
    cvmfs: cvmfsEnabled
      ? { enabled: true, mirror: 'auto' }
      : { enabled: false },
    env
  };

  if (params.jupyterHostPort !== undefined) {
    req.jupyter = { host_port: params.jupyterHostPort };
  }

  if (params.additionalDirectory) {
    req.shares.push({
      host_path: params.additionalDirectory,
      guest_path: '/data',
      read_only: false
    });
  }

  return req;
}
