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

/** The local server rejected the access token and redirected to a login page. */
export class ServerAuthError extends Error {}

export type LaunchStage =
  | 'prepare'
  | 'engine_check'
  | 'image_download'
  | 'container_start'
  | 'jupyter_startup';

export type LaunchFailureReason =
  | 'engine_not_installed'
  | 'engine_not_running'
  | 'engine_permission_denied'
  | 'virtualization_unavailable'
  | 'desktop_already_running'
  | 'storage_directory_invalid'
  | 'unsupported_platform'
  | 'tinyrange_needs_card'
  | 'port_in_use'
  | 'disk_full'
  | 'network_unavailable'
  | 'tls_certificate'
  | 'registry_rate_limited'
  | 'registry_denied'
  | 'image_not_found'
  | 'image_arch_unsupported'
  | 'download_stalled'
  | 'mount_denied'
  | 'container_privileges_denied'
  | 'container_name_conflict'
  | 'container_start_timeout'
  | 'jupyter_auth_rejected'
  | 'jupyter_startup_timeout'
  | 'container_exited_during_startup'
  | 'engine_unavailable'
  | 'image_download_failed'
  | 'container_start_failed'
  | 'jupyter_startup_failed'
  | 'unknown';

export interface ILaunchDiagnostics {
  stage: LaunchStage;
  exitCode?: number;
  signal?: string;
  timedOut: boolean;
  imagePulled: boolean;
  engineMissing: boolean;
  launcherExitedEarly: boolean;
}

export interface ILaunchFailureClassification {
  stage: LaunchStage;
  failureReason: LaunchFailureReason;
  errorType: string;
  shouldCaptureException: boolean;
}

const EXPECTED_USER_ENVIRONMENT_REASONS = new Set<LaunchFailureReason>([
  'engine_not_installed',
  'engine_not_running',
  'engine_permission_denied',
  'virtualization_unavailable',
  'desktop_already_running',
  'storage_directory_invalid',
  'unsupported_platform',
  'tinyrange_needs_card',
  'port_in_use',
  'disk_full',
  'network_unavailable',
  'tls_certificate',
  'registry_rate_limited',
  'download_stalled'
]);

const KNOWN_ERROR_TYPES = new Set([
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'URIError',
  'ImageDownloadError',
  'DesktopRunningError',
  'LaunchCancelledError',
  'ServerAuthError',
  'VirtualizationError',
  'OperationError',
  'NdappxError'
]);

export function safeErrorType(error: unknown): string {
  if (error instanceof Error && typeof error.name === 'string') {
    if (KNOWN_ERROR_TYPES.has(error.name)) {
      return error.name;
    }
    if (error instanceof ImageDownloadError) {
      return 'ImageDownloadError';
    }
    if (error instanceof DesktopRunningError) {
      return 'DesktopRunningError';
    }
    if (error instanceof LaunchCancelledError) {
      return 'LaunchCancelledError';
    }
    if (error instanceof ServerAuthError) {
      return 'ServerAuthError';
    }
    return 'Error';
  }
  return 'UnknownError';
}

function getRawErrorText(error: unknown): string {
  if (error instanceof Error) {
    return error.message || '';
  }
  if (typeof error === 'string') {
    return error;
  }
  return '';
}

function fallbackReasonForStage(stage: LaunchStage): LaunchFailureReason {
  switch (stage) {
    case 'prepare':
      return 'unknown';
    case 'engine_check':
      return 'engine_unavailable';
    case 'image_download':
      return 'image_download_failed';
    case 'container_start':
      return 'container_start_failed';
    case 'jupyter_startup':
      return 'jupyter_startup_failed';
    default:
      return 'unknown';
  }
}

/**
 * Classify a local session launch failure into a closed-enum stage and reason.
 * Raw error text is inspected locally and never forwarded in the classification.
 */
export function classifyLaunchFailure(
  error: unknown,
  diagnostics?: Partial<ILaunchDiagnostics>
): ILaunchFailureClassification {
  const stage: LaunchStage = diagnostics?.stage || 'prepare';
  const raw = getRawErrorText(error);
  const lower = raw.toLowerCase();
  const errorType = safeErrorType(error);

  let failureReason: LaunchFailureReason | null = null;

  // 1. Explicit typed error classes first
  if (error instanceof ServerAuthError) {
    failureReason = 'jupyter_auth_rejected';
  } else if (error instanceof DesktopRunningError) {
    failureReason = 'desktop_already_running';
  } else if (error instanceof ImageDownloadError) {
    if (
      lower.includes('no data was received') ||
      lower.includes('stalled') ||
      diagnostics?.timedOut
    ) {
      failureReason = 'download_stalled';
    }
  }

  // 2. Explicit diagnostics flags
  if (!failureReason && diagnostics?.engineMissing) {
    failureReason = 'engine_not_installed';
  }

  // 3. Pattern matching against known engine / OS / registry failure signatures
  if (!failureReason) {
    if (
      lower.includes('tinyrange is not supported on intel macs') ||
      lower.includes('not supported by neurodeskappx') ||
      lower.includes('not yet supported by neurodeskappx')
    ) {
      failureReason = 'unsupported_platform';
    } else if (raw.includes(TINYRANGE_NEEDS_CARD)) {
      failureReason = 'tinyrange_needs_card';
    } else if (
      lower.includes('command not found') ||
      lower.includes('is not recognized as an internal or external command') ||
      /\benoent\b/.test(lower)
    ) {
      failureReason = 'engine_not_installed';
    } else if (
      lower.includes('permission denied while trying to connect') ||
      (lower.includes('docker.sock') && lower.includes('permission denied')) ||
      (lower.includes('podman.sock') && lower.includes('permission denied'))
    ) {
      failureReason = 'engine_permission_denied';
    } else if (
      lower.includes('cannot connect to the docker daemon') ||
      lower.includes('is the docker daemon running') ||
      lower.includes('error during connect') ||
      lower.includes('dockerdesktoplinuxengine') ||
      lower.includes('cannot connect to podman') ||
      lower.includes('podman machine') ||
      (lower.includes('connection refused') && stage === 'engine_check')
    ) {
      failureReason = 'engine_not_running';
    } else if (
      lower.includes('hv_unsupported') ||
      lower.includes('hypervisor') ||
      lower.includes('kvm') ||
      lower.includes('wsl 2') ||
      lower.includes('virtualization') ||
      lower.includes('hardware assisted virtualization')
    ) {
      failureReason = 'virtualization_unavailable';
    } else if (
      lower.includes('no space left on device') ||
      /\benospc\b/.test(lower) ||
      lower.includes('not enough space')
    ) {
      failureReason = 'disk_full';
    } else if (
      lower.includes('port is already allocated') ||
      lower.includes('address already in use') ||
      /\beaddrinuse\b/.test(lower)
    ) {
      failureReason = 'port_in_use';
    } else if (
      lower.includes('toomanyrequests') ||
      lower.includes('too many requests') ||
      lower.includes('rate limit')
    ) {
      failureReason = 'registry_rate_limited';
    } else if (
      lower.includes('x509:') ||
      lower.includes('certificate') ||
      lower.includes('self signed') ||
      lower.includes('tls:')
    ) {
      failureReason = 'tls_certificate';
    } else if (
      lower.includes('no matching manifest') ||
      lower.includes('does not match the detected host platform') ||
      lower.includes('exec format error')
    ) {
      failureReason = 'image_arch_unsupported';
    } else if (
      lower.includes('manifest unknown') ||
      lower.includes('not found: manifest') ||
      lower.includes('repository does not exist')
    ) {
      failureReason = 'image_not_found';
    } else if (
      lower.includes('pull access denied') ||
      lower.includes('unauthorized: authentication required') ||
      lower.includes('requested access to the resource is denied')
    ) {
      failureReason = 'registry_denied';
    } else if (
      lower.includes('no such host') ||
      lower.includes('temporary failure in name resolution') ||
      lower.includes('network is unreachable') ||
      lower.includes('dial tcp') ||
      lower.includes('i/o timeout') ||
      lower.includes('tls handshake timeout') ||
      (lower.includes('eof') && stage === 'image_download')
    ) {
      failureReason = 'network_unavailable';
    } else if (
      lower.includes('mounts denied') ||
      lower.includes('drive sharing') ||
      lower.includes('file sharing') ||
      lower.includes('nfs mount may be stale')
    ) {
      failureReason = 'mount_denied';
    } else if (
      lower.includes('storage') &&
      (lower.includes('invalid') ||
        lower.includes('not a folder') ||
        lower.includes('cannot') ||
        lower.includes('character'))
    ) {
      failureReason = 'storage_directory_invalid';
    } else if (
      lower.includes('conflict. the container name') ||
      lower.includes('is already in use by container')
    ) {
      failureReason = 'container_name_conflict';
    } else if (
      lower.includes('operation not permitted') ||
      lower.includes('apparmor') ||
      lower.includes('seccomp') ||
      lower.includes('privileged')
    ) {
      failureReason = 'container_privileges_denied';
    }
  }

  // 4. Exit code / timeout / stage fallbacks
  if (!failureReason) {
    if (diagnostics?.exitCode === 124 && stage === 'container_start') {
      failureReason = 'container_start_timeout';
    } else if (diagnostics?.timedOut) {
      if (stage === 'image_download') {
        failureReason = 'download_stalled';
      } else if (stage === 'container_start') {
        failureReason = 'container_start_timeout';
      } else {
        failureReason = 'jupyter_startup_timeout';
      }
    } else if (
      diagnostics?.launcherExitedEarly &&
      stage === 'jupyter_startup'
    ) {
      failureReason = 'container_exited_during_startup';
    } else if (error instanceof ImageDownloadError) {
      failureReason = 'image_download_failed';
    } else {
      failureReason = fallbackReasonForStage(stage);
    }
  }

  return {
    stage,
    failureReason,
    errorType,
    shouldCaptureException: !EXPECTED_USER_ENVIRONMENT_REASONS.has(
      failureReason
    )
  };
}
