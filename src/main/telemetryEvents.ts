export const TELEMETRY_SCHEMA_VERSION = 2;

export const ALLOWED_PLATFORMS = new Set(['win32', 'darwin', 'linux', 'other']);
export const ALLOWED_ARCHS = new Set(['x64', 'arm64', 'ia32', 'other']);
export const ALLOWED_ENGINES = new Set([
  'docker',
  'podman',
  'tinyrange',
  'ndappx',
  'unknown'
]);
export const ALLOWED_CVMFS_MODES = new Set(['true', 'false', 'unknown']);
export const ALLOWED_STARTUP_MODES = new Set([
  'welcome-page',
  'new-local-session',
  'restore-sessions',
  'unknown'
]);

export const ALLOWED_LAUNCH_TYPES = new Set(['local', 'remote']);
export const ALLOWED_SESSION_TYPES = new Set(['local', 'remote']);
export const ALLOWED_VIEW_TYPES = new Set([
  'lab',
  'welcome',
  'dialog',
  'other'
]);
export const ALLOWED_BLOCKED_REASONS = new Set([
  'tinyrange_needs_card',
  'path_missing',
  'path_not_mounted'
]);
export const ALLOWED_VIEW_FAILURE_KINDS = new Set([
  'load',
  'http',
  'invalid_url',
  'ui_ready_timeout'
]);
export const ALLOWED_UPDATE_STAGES = new Set([
  'check',
  'download',
  'install',
  'teardown'
]);
export const ALLOWED_UPDATE_TRIGGERS = new Set([
  'background',
  'interactive',
  'automatic',
  'unknown'
]);
export const ALLOWED_TEARDOWN_SCOPES = new Set([
  'server',
  'session',
  'window',
  'application'
]);

export const ALLOWED_EVENTS = new Set([
  'app_started',
  'app_startup_failed',
  'mini_app_selected',
  'local_session_started',
  'local_session_cancelled',
  'local_session_blocked',
  'local_launcher_exited',
  'local_server_restarted',
  'remote_session_started',
  'session_view_loaded',
  'session_view_failed',
  'app_process_gone',
  'app_update_failed',
  'session_teardown_failed',
  'app_shutdown_timeout',
  '$exception'
]);

export interface ITelemetrySharedContext {
  telemetrySchemaVersion: number;
  appVersion: string;
  electronVersion: string;
  platform: string;
  operatingSystem: string;
  arch: string;
  osRelease: string;
  engineType: string;
  cvmfsMode: string;
  isPackaged: boolean;
  appRunId: string;
}

export interface ITelemetryBreadcrumb {
  stage: string;
  outcome: 'ok' | 'failed' | 'cancelled' | 'info';
  reason?: string;
  elapsedMs: number;
}

type PropertyValidator = (value: unknown) => unknown;

const asBool: PropertyValidator = v => (typeof v === 'boolean' ? v : undefined);

const asClampedInt = (min: number, max: number): PropertyValidator => v => {
  if (typeof v !== 'number' || !Number.isFinite(v)) {
    return undefined;
  }
  return Math.max(min, Math.min(max, Math.round(v)));
};

const asEnum = (
  allowed: Set<string>,
  fallback?: string
): PropertyValidator => v => {
  if (typeof v === 'string' && allowed.has(v)) {
    return v;
  }
  return fallback;
};

const asSlug = (maxLen = 64): PropertyValidator => v => {
  if (typeof v === 'string' && /^[a-zA-Z0-9_.:-]{1,64}$/.test(v)) {
    return v.slice(0, maxLen);
  }
  return undefined;
};

const asMiniAppId: PropertyValidator = v => {
  if (typeof v === 'string' && /^[a-z0-9-]{1,64}$/.test(v)) {
    return v;
  }
  return undefined;
};

const asVersion: PropertyValidator = v => {
  if (typeof v === 'string' && /^[0-9A-Za-z._-]{1,32}$/.test(v)) {
    return v;
  }
  return 'unknown';
};

const SHARED_VALIDATORS: Record<string, PropertyValidator> = {
  telemetrySchemaVersion: asClampedInt(1, 100),
  appVersion: asVersion,
  electronVersion: asVersion,
  platform: asEnum(ALLOWED_PLATFORMS, 'other'),
  operatingSystem: asEnum(ALLOWED_PLATFORMS, 'other'),
  arch: asEnum(ALLOWED_ARCHS, 'other'),
  osRelease: asVersion,
  engineType: asEnum(ALLOWED_ENGINES, 'unknown'),
  cvmfsMode: asEnum(ALLOWED_CVMFS_MODES, 'unknown'),
  isPackaged: asBool,
  appRunId: asSlug(64)
};

/* eslint-disable camelcase */
const EVENT_VALIDATORS: Record<string, Record<string, PropertyValidator>> = {
  app_started: {
    startupMode: asEnum(ALLOWED_STARTUP_MODES, 'unknown')
  },
  app_startup_failed: {
    stage: asSlug(48),
    failureReason: asSlug(64),
    errorType: asSlug(64),
    errorCode: asSlug(48)
  },
  mini_app_selected: {
    miniAppId: asMiniAppId,
    launchType: asEnum(ALLOWED_LAUNCH_TYPES)
  },
  local_session_started: {
    failedSessionStartup: asBool,
    miniAppId: asMiniAppId,
    durationMs: asClampedInt(0, 86400000),
    imagePulled: asBool,
    failureStage: asSlug(48),
    failureReason: asSlug(64),
    errorType: asSlug(64),
    errorCode: asSlug(48),
    exitCode: asClampedInt(-255, 65535),
    signal: asSlug(24),
    timedOut: asBool,
    launcherExitedEarly: asBool
  },
  local_session_cancelled: {
    stage: asSlug(48),
    durationMs: asClampedInt(0, 86400000),
    launcherExitedEarly: asBool
  },
  local_session_blocked: {
    reason: asEnum(ALLOWED_BLOCKED_REASONS)
  },
  local_launcher_exited: {
    exitCode: asClampedInt(-255, 65535),
    signal: asSlug(24),
    uptimeMs: asClampedInt(0, 604800000),
    restartCount: asClampedInt(0, 100),
    willRestart: asBool
  },
  local_server_restarted: {
    restartCount: asClampedInt(0, 100),
    success: asBool,
    durationMs: asClampedInt(0, 86400000),
    failureReason: asSlug(64)
  },
  remote_session_started: {
    persistSessionData: asBool
  },
  session_view_loaded: {
    sessionType: asEnum(ALLOWED_SESSION_TYPES),
    durationMs: asClampedInt(0, 86400000)
  },
  session_view_failed: {
    sessionType: asEnum(ALLOWED_SESSION_TYPES),
    kind: asEnum(ALLOWED_VIEW_FAILURE_KINDS),
    errorCode: asClampedInt(-10000, 10000),
    errorName: asSlug(64),
    httpStatus: asClampedInt(100, 599)
  },
  app_process_gone: {
    processType: asSlug(48),
    viewType: asEnum(ALLOWED_VIEW_TYPES, 'other'),
    reason: asSlug(48),
    exitCode: asClampedInt(-2147483648, 2147483647)
  },
  app_update_failed: {
    stage: asEnum(ALLOWED_UPDATE_STAGES),
    trigger: asEnum(ALLOWED_UPDATE_TRIGGERS, 'unknown'),
    failureReason: asSlug(64),
    errorCode: asSlug(48),
    httpStatus: asClampedInt(100, 599),
    canAutoUpdate: asBool
  },
  session_teardown_failed: {
    scope: asEnum(ALLOWED_TEARDOWN_SCOPES),
    failureReason: asSlug(64),
    durationMs: asClampedInt(0, 86400000)
  },
  app_shutdown_timeout: {},
  $exception: {
    sourceEvent: asSlug(64),
    stage: asSlug(48),
    failureReason: asSlug(64),
    origin: asSlug(48),
    miniAppId: asMiniAppId
  }
};
/* eslint-enable camelcase */

export function sanitizeBreadcrumbs(raw: unknown): ITelemetryBreadcrumb[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const clean: ITelemetryBreadcrumb[] = [];
  for (const entry of raw.slice(-20)) {
    if (!entry || typeof entry !== 'object') {
      continue;
    }
    const item = entry as Record<string, unknown>;
    const stage = asSlug(48)(item.stage);
    const outcome =
      item.outcome === 'ok' ||
      item.outcome === 'failed' ||
      item.outcome === 'cancelled' ||
      item.outcome === 'info'
        ? item.outcome
        : undefined;
    const elapsedMs = asClampedInt(0, 604800000)(item.elapsedMs);
    if (typeof stage === 'string' && outcome && typeof elapsedMs === 'number') {
      const crumb: ITelemetryBreadcrumb = { stage, outcome, elapsedMs };
      const reason = asSlug(64)(item.reason);
      if (typeof reason === 'string') {
        crumb.reason = reason;
      }
      clean.push(crumb);
    }
  }
  return clean;
}

/**
 * Rebuild an event's properties object using only allowlisted keys and
 * validated values. Never allows unvalidated free text on non-exception events.
 */
export function validateEventProperties(
  eventName: string,
  rawProps: Record<string, any>
): Record<string, any> | null {
  if (!ALLOWED_EVENTS.has(eventName)) {
    return null;
  }

  const eventValidators = EVENT_VALIDATORS[eventName] || {};
  const clean: Record<string, any> = {
    $process_person_profile: false
  };

  for (const [key, validate] of Object.entries(SHARED_VALIDATORS)) {
    if (key in rawProps) {
      const validated = validate(rawProps[key]);
      if (validated !== undefined) {
        clean[key] = validated;
      }
    }
  }

  for (const [key, validate] of Object.entries(eventValidators)) {
    if (key in rawProps) {
      const validated = validate(rawProps[key]);
      if (validated !== undefined) {
        clean[key] = validated;
      }
    }
  }

  // Preserve safe PostHog internal metadata for $exception events.
  if (eventName === '$exception') {
    if (
      typeof rawProps['$exception_level'] === 'string' &&
      ['fatal', 'error', 'warning', 'info'].includes(
        rawProps['$exception_level']
      )
    ) {
      clean['$exception_level'] = rawProps['$exception_level'];
    }
    if (
      typeof rawProps['$exception_fingerprint'] === 'string' &&
      /^[a-zA-Z0-9_.:-]{1,128}$/.test(rawProps['$exception_fingerprint'])
    ) {
      clean['$exception_fingerprint'] = rawProps['$exception_fingerprint'];
    }
    if (Array.isArray(rawProps.breadcrumbs)) {
      const crumbs = sanitizeBreadcrumbs(rawProps.breadcrumbs);
      if (crumbs.length > 0) {
        clean.breadcrumbs = crumbs;
      }
    }
  }

  return clean;
}
