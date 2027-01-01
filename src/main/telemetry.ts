import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import { app, net } from 'electron';
import log from 'electron-log';
import { getTelemetryConfigPath } from './appPaths';
import {
  dropParentSteps,
  findAdditionalDirectory,
  findDirectory,
  getUserHomeDir,
  writtenForms
} from './utils';
import {
  EngineType,
  SettingType,
  TelemetryConsent,
  userSettings
} from './config/settings';
import { getNeurodesktopStoragePath } from './config/storagePath';
import {
  classifyLaunchFailure,
  ILaunchDiagnostics,
  LaunchFailureReason,
  LaunchStage,
  safeErrorType
} from './launchErrors';
import {
  ITelemetryBreadcrumb,
  ITelemetrySharedContext,
  TELEMETRY_SCHEMA_VERSION,
  validateEventProperties
} from './telemetryEvents';
import {
  IScrubOptions,
  safeHostname,
  safeOsRelease,
  safeUsername,
  sanitizeProperties as sanitizePropertiesPure,
  scrubExceptionList,
  scrubString,
  toSafeError
} from './telemetryScrub';

export { scrubString };

export interface ICrashReport {
  [key: string]: any;
}

export interface ILocalSessionStartupDetails {
  miniAppId?: string;
  cvmfsMode?: string;
  durationMs?: number;
  diagnostics?: Partial<ILaunchDiagnostics>;
  error?: unknown;
}

export interface ICaptureExceptionOptions {
  sourceEvent?: string;
  stage?: string;
  failureReason?: string;
  origin?: string;
  miniAppId?: string;
  engineType?: string;
  cvmfsMode?: string;
  handled?: boolean;
  level?: 'fatal' | 'error' | 'warning' | 'info';
  fingerprint?: string;
}

const MAX_BREADCRUMBS = 20;
const MAX_EXCEPTIONS_PER_RUN = 30;
const MAX_EXCEPTIONS_PER_FINGERPRINT = 3;
const MAX_EVENTS_PER_NAME = 200;

const APP_RUN_ID =
  typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : crypto.randomBytes(16).toString('hex');
const PROCESS_STARTED_AT = Date.now();

let posthogClient: any = null;
let distinctId = '';
let clientGeneration = 0;
let appStartedEmitted = false;
let processHandlersInstalled = false;
let inTelemetryCall = false;

let totalExceptionsSent = 0;
const exceptionCountsByFingerprint = new Map<string, number>();
const eventCountsByName = new Map<string, number>();
const capturedErrors = new WeakSet<object>();
const breadcrumbs: ITelemetryBreadcrumb[] = [];
const webContentsViewTypes = new WeakMap<
  object,
  'lab' | 'welcome' | 'dialog' | 'other'
>();

let cachedScrubKey = '';
let cachedScrubList: string[] = [];

function getPostHogConfig(): {
  apiKey: string;
  host: string;
  apiKeySource: string;
  hostSource: string;
} {
  let packagedConfig: { apiKey?: string; host?: string } = {};
  try {
    packagedConfig = JSON.parse(
      fs.readFileSync(getTelemetryConfigPath(), 'utf8')
    );
  } catch {
    // The packaged configuration is absent during development and unit tests.
  }

  return {
    apiKey: process.env.POSTHOG_API_KEY || packagedConfig.apiKey || '',
    host: process.env.POSTHOG_HOST || packagedConfig.host || '',
    apiKeySource: process.env.POSTHOG_API_KEY
      ? 'environment'
      : packagedConfig.apiKey
      ? 'package'
      : 'missing',
    hostSource: process.env.POSTHOG_HOST
      ? 'environment'
      : packagedConfig.host
      ? 'package'
      : 'missing'
  };
}

function getHostOrigin(host: string): string {
  if (!host) {
    return 'missing';
  }
  try {
    return new URL(host).origin;
  } catch {
    return 'invalid';
  }
}

function getRequestEndpoint(url: string): string {
  try {
    const pathname = new URL(url).pathname;
    if (pathname.endsWith('/batch/')) {
      return 'batch';
    }
    if (pathname.endsWith('/i/v1/analytics/events')) {
      return 'capture-v1';
    }
    return 'other';
  } catch {
    return 'invalid';
  }
}

export function getNetworkErrorCode(error: unknown): string | undefined {
  let current = error;
  for (let depth = 0; depth < 3; depth++) {
    if (!current || typeof current !== 'object') {
      return undefined;
    }
    const nested = current as {
      code?: unknown;
      cause?: unknown;
      error?: unknown;
      errors?: unknown;
      message?: unknown;
    };
    if (typeof nested.code === 'string' && /^[A-Z0-9_]+$/.test(nested.code)) {
      return nested.code;
    }
    if (typeof nested.message === 'string') {
      const chromiumCode = /\bnet::(ERR_[A-Z0-9_]+)\b/.exec(nested.message);
      if (chromiumCode) {
        return chromiumCode[1];
      }
    }
    current =
      nested.cause ||
      nested.error ||
      (Array.isArray(nested.errors) ? nested.errors[0] : undefined);
  }
  return undefined;
}

function isConsentGranted(): boolean {
  try {
    return (
      userSettings.getValue(SettingType.telemetryConsent) ===
      TelemetryConsent.On
    );
  } catch {
    return false;
  }
}

function createPostHogFetch(generation: number) {
  return async function loggedPostHogFetch(
    url: string,
    options: Parameters<typeof fetch>[1]
  ): Promise<Response> {
    // Enforce consent at the transport boundary so queued events are never
    // transmitted after opt-out.
    if (!isConsentGranted() || generation !== clientGeneration) {
      return ({
        status: 204,
        ok: true,
        text: async () => '',
        json: async () => ({})
      } as unknown) as Response;
    }

    if (typeof app.isReady === 'function' && !app.isReady()) {
      if (typeof app.whenReady === 'function') {
        await app.whenReady();
      }
      if (!isConsentGranted() || generation !== clientGeneration) {
        return ({
          status: 204,
          ok: true,
          text: async () => '',
          json: async () => ({})
        } as unknown) as Response;
      }
    }

    const request = {
      hostOrigin: getHostOrigin(url),
      endpoint: getRequestEndpoint(url),
      compressed:
        new Headers(options?.headers).get('Content-Encoding') === 'gzip'
    };
    const startedAt = Date.now();
    log.info('Telemetry request started', request);
    try {
      const response = await net.fetch(url, options);
      log.info('Telemetry request completed', {
        ...request,
        status: response.status,
        durationMs: Date.now() - startedAt
      });
      return response;
    } catch (error) {
      log.warn('Telemetry request failed', {
        ...request,
        name: error instanceof Error ? error.name : 'UnknownError',
        code: getNetworkErrorCode(error),
        durationMs: Date.now() - startedAt
      });
      throw error;
    }
  };
}

/**
 * Generate a pseudonymous machine ID (hash of hostname + OS + arch).
 */
function generateDistinctId(): string {
  const raw = `${os.hostname()}-${os.platform()}-${os.arch()}`;
  return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16);
}

function getConfiguredEnvValues(): string[] {
  try {
    const vars = userSettings.getValue(SettingType.serverEnvVars);
    if (vars && typeof vars === 'object') {
      return Object.values(vars).filter(
        (v): v is string => typeof v === 'string' && v.length >= 4
      );
    }
  } catch {
    // ignore
  }
  return [];
}

function getCachedScrubList(): string[] {
  try {
    const homeDir = getUserHomeDir() || '';
    const storageSetting = String(
      userSettings.getValue(SettingType.neurodesktopStorageDirectory) || ''
    );
    const workingDir = String(
      userSettings.getValue(SettingType.defaultWorkingDirectory) || ''
    );
    const serverArgs = String(
      userSettings.getValue(SettingType.serverArgs) || ''
    );
    const key = `${homeDir}|${storageSetting}|${workingDir}|${serverArgs}`;
    if (key === cachedScrubKey && cachedScrubList.length > 0) {
      return cachedScrubList;
    }
    cachedScrubList = buildScrubList();
    cachedScrubKey = key;
    return cachedScrubList;
  } catch {
    return [];
  }
}

function getScrubOptions(): IScrubOptions {
  return {
    sensitiveStrings: getCachedScrubList(),
    envValues: getConfiguredEnvValues(),
    platform: process.platform,
    username: safeUsername(),
    hostname: safeHostname()
  };
}

/**
 * Collect shared context attached to every telemetry event and exception.
 */
export function collectSharedContext(overrides?: {
  engineType?: string;
  cvmfsMode?: string;
}): ITelemetrySharedContext {
  let engineType = overrides?.engineType;
  let cvmfsMode = overrides?.cvmfsMode;
  if (!engineType) {
    try {
      engineType = String(
        userSettings.getValue(SettingType.engineType) || 'unknown'
      );
    } catch {
      engineType = 'unknown';
    }
  }
  if (!cvmfsMode) {
    try {
      cvmfsMode = String(
        userSettings.getValue(SettingType.cvmfsMode) ?? 'unknown'
      );
    } catch {
      cvmfsMode = 'unknown';
    }
  }

  let appVersion = 'unknown';
  try {
    appVersion = app.getVersion() || 'unknown';
  } catch {
    appVersion = 'unknown';
  }

  const platform =
    process.platform === 'win32' ||
    process.platform === 'darwin' ||
    process.platform === 'linux'
      ? process.platform
      : 'other';

  const arch =
    process.arch === 'x64' ||
    process.arch === 'arm64' ||
    process.arch === 'ia32'
      ? process.arch
      : 'other';

  return {
    telemetrySchemaVersion: TELEMETRY_SCHEMA_VERSION,
    appVersion,
    electronVersion: process.versions.electron || 'unknown',
    platform,
    operatingSystem: platform,
    arch,
    osRelease: safeOsRelease(),
    engineType,
    cvmfsMode,
    isPackaged: Boolean(app.isPackaged),
    appRunId: APP_RUN_ID
  };
}

/**
 * Single fail-closed privacy & schema gate applied to every outgoing event.
 * Exported for testing.
 */
export function beforeSendTelemetryEvent(event: any): any | null {
  try {
    if (
      !event ||
      typeof event !== 'object' ||
      typeof event.event !== 'string'
    ) {
      return null;
    }
    if (!isConsentGranted()) {
      return null;
    }

    const rawProps =
      event.properties && typeof event.properties === 'object'
        ? (event.properties as Record<string, any>)
        : {};

    const cleanProps = validateEventProperties(event.event, rawProps);
    if (!cleanProps) {
      return null;
    }

    if (event.event === '$exception') {
      const scrubOpts = getScrubOptions();
      const forceUnhandled = rawProps._telemetryHandled === false;
      const scrubbedList = scrubExceptionList(
        rawProps['$exception_list'],
        scrubOpts.sensitiveStrings || [],
        scrubOpts,
        forceUnhandled
      );
      if (scrubbedList.length === 0) {
        return null;
      }
      cleanProps['$exception_list'] = scrubbedList;
    }

    return {
      ...event,
      distinctId: event.distinctId || distinctId,
      properties: cleanProps
    };
  } catch {
    // Fail closed if scrubbing or validation ever throws.
    return null;
  }
}

export function recordBreadcrumb(
  stage: string,
  outcome: 'ok' | 'failed' | 'cancelled' | 'info',
  reason?: string
): void {
  if (!isConsentGranted()) {
    return;
  }
  try {
    const entry: ITelemetryBreadcrumb = {
      stage,
      outcome,
      elapsedMs: Math.max(0, Date.now() - PROCESS_STARTED_AT)
    };
    if (reason) {
      entry.reason = reason;
    }
    breadcrumbs.push(entry);
    if (breadcrumbs.length > MAX_BREADCRUMBS) {
      breadcrumbs.splice(0, breadcrumbs.length - MAX_BREADCRUMBS);
    }
  } catch {
    // ignore
  }
}

export function getBreadcrumbs(): ITelemetryBreadcrumb[] {
  return breadcrumbs.slice();
}

export function registerWebContentsViewType(
  webContents: object | undefined | null,
  viewType: 'lab' | 'welcome' | 'dialog' | 'other'
): void {
  if (webContents && typeof webContents === 'object') {
    webContentsViewTypes.set(webContents, viewType);
  }
}

export function getWebContentsViewType(
  webContents: object | undefined | null
): 'lab' | 'welcome' | 'dialog' | 'other' {
  if (webContents && typeof webContents === 'object') {
    return webContentsViewTypes.get(webContents) || 'other';
  }
  return 'other';
}

function isPostHogError(reason: unknown): boolean {
  if (!reason || typeof reason !== 'object') {
    return false;
  }
  const name = (reason as { name?: unknown }).name;
  return typeof name === 'string' && name.startsWith('PostHog');
}

/**
 * Install process-level exception monitors once per process.
 * Uses `uncaughtExceptionMonitor` so Electron's built-in uncaught-exception
 * dialog and exit behavior are completely unchanged.
 */
export function installProcessExceptionHandlers(): void {
  if (processHandlersInstalled) {
    return;
  }
  processHandlersInstalled = true;

  process.on(
    'uncaughtExceptionMonitor',
    (error: Error, origin: NodeJS.UncaughtExceptionOrigin) => {
      try {
        captureException(error, {
          sourceEvent: 'uncaught_exception',
          stage: 'main_process',
          origin: origin || 'uncaughtException',
          handled: false,
          level: 'fatal'
        });
        void flushTelemetry(1500);
      } catch {
        // Never throw from uncaughtExceptionMonitor.
      }
    }
  );

  process.on('unhandledRejection', (reason: unknown) => {
    try {
      if (isPostHogError(reason)) {
        return;
      }
      log.error('Unhandled promise rejection:', reason);
      captureException(reason, {
        sourceEvent: 'unhandled_rejection',
        stage: 'main_process',
        origin: 'unhandledRejection',
        handled: false,
        level: 'error'
      });
    } catch {
      // Never throw from unhandledRejection handler.
    }
  });
}

/**
 * Initialize PostHog telemetry if the user has opted in.
 * Must be called early in app startup.
 */
export function initTelemetry(): void {
  if (!isConsentGranted()) {
    log.info('Telemetry disabled: consent not granted');
    return;
  }

  const { apiKey, host, apiKeySource, hostSource } = getPostHogConfig();
  log.info('Telemetry configuration', {
    apiKey: apiKey ? 'configured' : 'missing',
    apiKeySource,
    host: host ? 'configured' : 'missing',
    hostSource,
    hostOrigin: getHostOrigin(host)
  });

  if (!apiKey || !host) {
    log.warn('Telemetry disabled: PostHog configuration is incomplete');
    if (process.env.NODE_ENV === 'development') {
      if (!apiKey) {
        console.error(
          'POSTHOG_API_KEY variable required by PostHog is missing or un-configured, this causes events to be silently missed. This error stops appearing once POSTHOG_API_KEY is configured'
        );
      }
      if (!host) {
        console.error(
          'POSTHOG_HOST variable required by PostHog is missing or un-configured, this causes events to be silently missed. This error stops appearing once POSTHOG_HOST is configured'
        );
      }
    }
    return;
  }

  if (posthogClient) {
    return;
  }

  distinctId = generateDistinctId();
  clientGeneration += 1;
  const generation = clientGeneration;

  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { PostHog } = require('posthog-node');
  posthogClient = new PostHog(apiKey, {
    host,
    enableExceptionAutocapture: false,
    disableGeoip: true,
    maxQueueSize: 200,
    // eslint-disable-next-line camelcase
    before_send: beforeSendTelemetryEvent,
    fetch: createPostHogFetch(generation)
  });
  posthogClient.on('capture', (message: { event?: string }) => {
    log.info('Telemetry event queued', { event: message.event });
  });
  posthogClient.on('flush', (messages: unknown[]) => {
    log.info('Telemetry batch delivered', { count: messages.length });
  });
  posthogClient.on('error', (error: { name?: string; status?: number }) => {
    log.warn('Telemetry delivery failed', {
      name: error.name,
      status: error.status,
      code: getNetworkErrorCode(error)
    });
  });
  log.info('Telemetry initialized');
}

/**
 * Synchronize runtime telemetry state after consent changes.
 * When turned off, immediately blocks any further transport (including already
 * queued events), clears breadcrumbs, disables and retires the client.
 */
export function applyTelemetryConsent(): void {
  if (isConsentGranted()) {
    initTelemetry();
    captureAppStarted();
    return;
  }

  clientGeneration += 1;
  breadcrumbs.length = 0;

  const client = posthogClient;
  posthogClient = null;
  if (!client) {
    return;
  }

  try {
    if (typeof client.disable === 'function') {
      void Promise.resolve(client.disable()).catch(() => undefined);
    }
    if (typeof client.shutdown === 'function') {
      void Promise.resolve(client.shutdown(500)).catch(() => undefined);
    }
  } catch {
    // Ignore errors retiring client on opt-out.
  }
}

function captureEvent(
  event: string,
  properties: Record<string, any>,
  contextOverrides?: { engineType?: string; cvmfsMode?: string }
): void {
  if (!posthogClient || !isConsentGranted() || inTelemetryCall) {
    return;
  }
  const sent = eventCountsByName.get(event) || 0;
  if (sent >= MAX_EVENTS_PER_NAME) {
    return;
  }

  inTelemetryCall = true;
  try {
    const shared = collectSharedContext(contextOverrides);
    posthogClient.capture({
      distinctId,
      event,
      properties: {
        ...shared,
        ...properties
      }
    });
    eventCountsByName.set(event, sent + 1);
  } catch {
    // Telemetry must never interrupt application flow.
  } finally {
    inTelemetryCall = false;
  }
}

/**
 * Capture an exception through PostHog's native Error Tracking pipeline.
 * All exception values and stack frames are scrubbed in `before_send`.
 */
export function captureException(
  error: unknown,
  options: ICaptureExceptionOptions = {}
): void {
  if (!posthogClient || !isConsentGranted() || inTelemetryCall) {
    return;
  }
  if (totalExceptionsSent >= MAX_EXCEPTIONS_PER_RUN) {
    return;
  }
  if (error && typeof error === 'object') {
    if (capturedErrors.has(error)) {
      return;
    }
    capturedErrors.add(error);
  }

  const safeErr = toSafeError(error);
  const fingerprint =
    options.fingerprint ||
    `${options.sourceEvent || 'exception'}:${options.stage || 'unknown'}:${
      options.failureReason || safeErrorType(safeErr)
    }`;

  const fpCount = exceptionCountsByFingerprint.get(fingerprint) || 0;
  if (fpCount >= MAX_EXCEPTIONS_PER_FINGERPRINT) {
    return;
  }

  inTelemetryCall = true;
  try {
    const shared = collectSharedContext({
      engineType: options.engineType,
      cvmfsMode: options.cvmfsMode
    });
    const extraProps: Record<string, any> = {
      ...shared,
      sourceEvent: options.sourceEvent,
      stage: options.stage,
      failureReason: options.failureReason,
      origin: options.origin,
      miniAppId: options.miniAppId,
      breadcrumbs: getBreadcrumbs(),
      $exception_level: options.level || 'error',
      $exception_fingerprint: fingerprint,
      _telemetryHandled: options.handled !== false
    };

    if (typeof posthogClient.captureException === 'function') {
      posthogClient.captureException(safeErr, distinctId, extraProps);
    } else {
      posthogClient.capture({
        distinctId,
        event: '$exception',
        properties: {
          ...extraProps,
          $exception_list: [
            {
              type: safeErr.name || 'Error',
              value: safeErr.message || '',
              mechanism: {
                type: 'generic',
                handled: options.handled !== false
              }
            }
          ]
        }
      });
    }

    totalExceptionsSent += 1;
    exceptionCountsByFingerprint.set(fingerprint, fpCount + 1);
  } catch {
    // Telemetry must never interrupt application flow.
  } finally {
    inTelemetryCall = false;
  }
}

/** Record application launch once per opted-in primary process. */
export function captureAppStarted(): void {
  if (appStartedEmitted || !posthogClient || !isConsentGranted()) {
    return;
  }
  appStartedEmitted = true;
  let startupMode = 'unknown';
  try {
    startupMode = String(
      userSettings.getValue(SettingType.startupMode) || 'unknown'
    );
  } catch {
    startupMode = 'unknown';
  }
  recordBreadcrumb('app_started', 'ok');
  captureEvent('app_started', { startupMode });
}

/** Record a fatal error during application initialization. */
export function captureAppStartupFailed(stage: string, error: unknown): void {
  recordBreadcrumb(stage, 'failed', 'initialization_failed');
  captureEvent('app_startup_failed', {
    stage,
    failureReason: 'initialization_failed',
    errorType: safeErrorType(error),
    errorCode: getNetworkErrorCode(error)
  });
  captureException(error, {
    sourceEvent: 'app_startup_failed',
    stage,
    failureReason: 'initialization_failed',
    handled: false,
    level: 'fatal'
  });
}

/** Record a mini app chosen from the welcome screen without sending a URL or image tag. */
export function captureMiniAppSelection(
  miniAppId: string | undefined,
  launchType: 'local' | 'remote'
): void {
  if (
    !posthogClient ||
    !isConsentGranted() ||
    !miniAppId ||
    !/^[a-z0-9-]{1,64}$/.test(miniAppId)
  ) {
    return;
  }
  recordBreadcrumb('mini_app_selected', 'info', launchType);
  captureEvent('mini_app_selected', { miniAppId, launchType });
}

/** Record the outcome of a local session startup with structured failure diagnostics. */
export function captureLocalSessionStartup(
  engineType: string,
  failedSessionStartup: boolean,
  details?: ILocalSessionStartupDetails
): void {
  if (!posthogClient || !isConsentGranted()) {
    return;
  }

  const props: Record<string, any> = {
    engineType,
    operatingSystem: process.platform,
    failedSessionStartup
  };

  if (details?.miniAppId && /^[a-z0-9-]{1,64}$/.test(details.miniAppId)) {
    props.miniAppId = details.miniAppId;
  }
  if (typeof details?.durationMs === 'number') {
    props.durationMs = details.durationMs;
  }
  if (typeof details?.diagnostics?.imagePulled === 'boolean') {
    props.imagePulled = details.diagnostics.imagePulled;
  }

  if (failedSessionStartup) {
    const classification = classifyLaunchFailure(
      details?.error,
      details?.diagnostics
    );
    props.failureStage = classification.stage;
    props.failureReason = classification.failureReason;
    props.errorType = classification.errorType;

    const errCode = getNetworkErrorCode(details?.error);
    if (errCode) {
      props.errorCode = errCode;
    }
    if (typeof details?.diagnostics?.exitCode === 'number') {
      props.exitCode = details.diagnostics.exitCode;
    }
    if (typeof details?.diagnostics?.signal === 'string') {
      props.signal = details.diagnostics.signal;
    }
    if (typeof details?.diagnostics?.timedOut === 'boolean') {
      props.timedOut = details.diagnostics.timedOut;
    }
    if (typeof details?.diagnostics?.launcherExitedEarly === 'boolean') {
      props.launcherExitedEarly = details.diagnostics.launcherExitedEarly;
    }

    recordBreadcrumb(
      classification.stage,
      'failed',
      classification.failureReason
    );
    captureEvent('local_session_started', props, {
      engineType,
      cvmfsMode: details?.cvmfsMode
    });

    if (classification.shouldCaptureException && details?.error) {
      captureException(details.error, {
        sourceEvent: 'local_session_started',
        stage: classification.stage,
        failureReason: classification.failureReason,
        miniAppId: details.miniAppId,
        engineType,
        cvmfsMode: details.cvmfsMode,
        fingerprint: `local_session:${classification.stage}:${classification.failureReason}`
      });
    }
    return;
  }

  recordBreadcrumb('local_session_started', 'ok');
  captureEvent('local_session_started', props, {
    engineType,
    cvmfsMode: details?.cvmfsMode
  });
}

export function captureLocalSessionCancelled(
  stage: LaunchStage,
  durationMs: number,
  launcherExitedEarly: boolean,
  engineType?: string
): void {
  recordBreadcrumb(stage, 'cancelled');
  captureEvent(
    'local_session_cancelled',
    { stage, durationMs, launcherExitedEarly },
    { engineType }
  );
}

export function captureLocalSessionBlocked(
  reason: 'tinyrange_needs_card' | 'path_missing' | 'path_not_mounted'
): void {
  recordBreadcrumb('session_prepare', 'failed', reason);
  captureEvent('local_session_blocked', { reason });
}

export function captureLocalLauncherExited(details: {
  engineType: EngineType | string;
  cvmfsMode?: string;
  exitCode?: number | null;
  signal?: string | null;
  uptimeMs: number;
  restartCount: number;
  willRestart: boolean;
}): void {
  recordBreadcrumb('server_runtime', 'failed', 'launcher_exited');
  captureEvent(
    'local_launcher_exited',
    {
      exitCode:
        typeof details.exitCode === 'number' ? details.exitCode : undefined,
      signal: details.signal || undefined,
      uptimeMs: details.uptimeMs,
      restartCount: details.restartCount,
      willRestart: details.willRestart
    },
    { engineType: details.engineType, cvmfsMode: details.cvmfsMode }
  );
}

export function captureLocalServerRestarted(details: {
  engineType: EngineType | string;
  cvmfsMode?: string;
  restartCount: number;
  success: boolean;
  durationMs: number;
  error?: unknown;
}): void {
  let failureReason: LaunchFailureReason | undefined;
  if (!details.success && details.error) {
    failureReason = classifyLaunchFailure(details.error, {
      stage: 'container_start'
    }).failureReason;
  }
  recordBreadcrumb(
    'server_restart',
    details.success ? 'ok' : 'failed',
    failureReason
  );
  captureEvent(
    'local_server_restarted',
    {
      restartCount: details.restartCount,
      success: details.success,
      durationMs: details.durationMs,
      failureReason
    },
    { engineType: details.engineType, cvmfsMode: details.cvmfsMode }
  );
}

/** Record a remote session opening without its URL or token. */
export function captureRemoteSessionStarted(persistSessionData: boolean): void {
  recordBreadcrumb('remote_session_started', 'ok');
  captureEvent('remote_session_started', { persistSessionData });
}

export function captureSessionViewLoaded(
  sessionType: 'local' | 'remote',
  durationMs: number
): void {
  recordBreadcrumb('session_view_loaded', 'ok', sessionType);
  captureEvent('session_view_loaded', { sessionType, durationMs });
}

export function captureSessionViewFailed(details: {
  sessionType: 'local' | 'remote';
  kind: 'load' | 'http' | 'invalid_url' | 'ui_ready_timeout';
  errorCode?: number;
  errorName?: string;
  httpStatus?: number;
}): void {
  recordBreadcrumb('session_view_failed', 'failed', details.kind);
  captureEvent('session_view_failed', details);
}

export function captureProcessGone(details: {
  processType: string;
  viewType: 'lab' | 'welcome' | 'dialog' | 'other';
  reason: string;
  exitCode: number;
}): void {
  recordBreadcrumb('process_gone', 'failed', details.reason);
  captureEvent('app_process_gone', details);
}

const reportedUpdateFailures = new Set<string>();

function classifyUpdateFailure(
  error: unknown
): { failureReason: string; errorCode?: string; httpStatus?: number } {
  const errCode = getNetworkErrorCode(error);
  const raw =
    error instanceof Error
      ? error.message || ''
      : typeof error === 'string'
      ? error
      : '';
  const lower = raw.toLowerCase();
  const httpMatch =
    /\bhttp\s+(\d{3})\b/i.exec(raw) || /\bstatus\s+(\d{3})\b/i.exec(raw);
  const httpStatus = httpMatch ? Number(httpMatch[1]) : undefined;

  if (httpStatus && httpStatus >= 400 && httpStatus < 600) {
    return { failureReason: 'http_error', errorCode: errCode, httpStatus };
  }
  if (
    lower.includes('signature') ||
    lower.includes('sha512') ||
    lower.includes('checksum')
  ) {
    return {
      failureReason: 'signature_verification_failed',
      errorCode: errCode
    };
  }
  if (
    errCode ||
    lower.includes('network') ||
    lower.includes('enotfound') ||
    lower.includes('etimedout') ||
    lower.includes('econnreset')
  ) {
    return { failureReason: 'network_error', errorCode: errCode };
  }
  if (
    lower.includes('parse') ||
    lower.includes('yaml') ||
    lower.includes('manifest')
  ) {
    return { failureReason: 'invalid_manifest', errorCode: errCode };
  }
  if (lower.includes('enospc') || lower.includes('no space')) {
    return { failureReason: 'disk_full', errorCode: errCode };
  }
  if (
    lower.includes('eacces') ||
    lower.includes('eperm') ||
    lower.includes('permission')
  ) {
    return { failureReason: 'permission_denied', errorCode: errCode };
  }
  return { failureReason: 'unknown', errorCode: errCode };
}

export function captureUpdateFailed(details: {
  stage: 'check' | 'download' | 'install' | 'teardown';
  trigger: 'background' | 'interactive' | 'automatic';
  canAutoUpdate: boolean;
  error?: unknown;
  failureReason?: string;
}): void {
  const classified = details.failureReason
    ? { failureReason: details.failureReason }
    : classifyUpdateFailure(details.error);
  const dedupKey = `${details.stage}:${classified.failureReason}`;
  if (
    details.trigger === 'background' &&
    reportedUpdateFailures.has(dedupKey)
  ) {
    return;
  }
  reportedUpdateFailures.add(dedupKey);
  recordBreadcrumb(
    `update_${details.stage}`,
    'failed',
    classified.failureReason
  );
  captureEvent('app_update_failed', {
    stage: details.stage,
    trigger: details.trigger,
    failureReason: classified.failureReason,
    errorCode: classified.errorCode,
    httpStatus: classified.httpStatus,
    canAutoUpdate: details.canAutoUpdate
  });
}

export function captureTeardownFailed(
  scope: 'server' | 'session' | 'window' | 'application',
  error: unknown,
  durationMs?: number
): void {
  const raw =
    error instanceof Error
      ? error.message || ''
      : typeof error === 'string'
      ? error
      : '';
  const lower = raw.toLowerCase();
  const failureReason = lower.includes('could not be removed')
    ? 'container_removal_failed'
    : lower.includes('could not be stopped')
    ? 'launcher_stop_failed'
    : lower.includes('session')
    ? 'session_clear_failed'
    : 'dispose_failed';

  recordBreadcrumb(`teardown_${scope}`, 'failed', failureReason);
  captureEvent('session_teardown_failed', {
    scope,
    failureReason,
    durationMs
  });
}

export function captureShutdownTimeout(): void {
  recordBreadcrumb('app_shutdown', 'failed', 'shutdown_timeout');
  captureEvent('app_shutdown_timeout', {});
}

/**
 * Flush pending PostHog events without retiring the client.
 * Useful before update install handoff so install errors can still be reported.
 */
export async function flushTelemetry(timeoutMs = 2000): Promise<void> {
  const client = posthogClient;
  if (!client || !isConsentGranted()) {
    return;
  }
  let timer: NodeJS.Timeout | null = null;
  try {
    if (typeof client.flush === 'function') {
      await Promise.race([
        Promise.resolve(client.flush()).catch(() => undefined),
        new Promise<void>(resolve => {
          timer = setTimeout(resolve, timeoutMs);
          if (typeof timer.unref === 'function') {
            timer.unref();
          }
        })
      ]);
    }
  } catch {
    // Ignore flush failures.
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

/**
 * Flush pending PostHog events and retire the client before the process exits.
 * Safe to call multiple times.
 */
export async function closeTelemetry(timeoutMs = 2000): Promise<void> {
  const client = posthogClient;
  posthogClient = null;
  if (!client) {
    return;
  }
  let timer: NodeJS.Timeout | null = null;
  try {
    await Promise.race([
      Promise.resolve(client.shutdown(timeoutMs)).catch(() => undefined),
      new Promise<void>(resolve => {
        timer = setTimeout(resolve, timeoutMs);
        if (typeof timer.unref === 'function') {
          timer.unref();
        }
      })
    ]);
  } catch {
    // PostHog may reject shutdown with a timeout string; ignore.
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

/**
 * Build the list of sensitive strings to scrub from telemetry data.
 * Exported for testing.
 */
export function buildScrubList(): string[] {
  const scrubList: string[] = [];

  const homeDir = getUserHomeDir();
  if (homeDir) {
    scrubList.push(homeDir);
  }

  const storagePath = getNeurodesktopStoragePath();
  if (storagePath && storagePath !== homeDir) {
    scrubList.push(storagePath);
  }

  const workingDir = userSettings.getValue(
    SettingType.defaultWorkingDirectory
  ) as string;
  if (workingDir && workingDir !== homeDir && workingDir !== storagePath) {
    scrubList.push(workingDir);
  }

  // The launch uses the storage folder without "..".
  const clearPath = dropParentSteps(storagePath);
  // The launch log names the additional directory, and the folders that links
  // lead to.
  for (const folder of [
    findDirectory(storagePath),
    clearPath,
    findDirectory(clearPath),
    userSettings.getValue(SettingType.neurodesktopStorageDirectory),
    userSettings.getValue(SettingType.serverArgs),
    findAdditionalDirectory(userSettings.getValue(SettingType.serverArgs))
  ]) {
    // Without the "/" of the disk, which is in every path.
    if (folder?.length > 1 && !scrubList.includes(folder)) {
      scrubList.push(folder);
    }
  }

  // Replace nested paths before the folder that holds them.
  // Without "/", which is in every path.
  return [...new Set(scrubList.flatMap(writtenForms))]
    .filter(folder => folder.length > 1)
    .sort((a, b) => b.length - a.length);
}

/**
 * Sanitize a flat properties object before it leaves the machine.
 * Exported for testing.
 */
export function sanitizeProperties(
  properties: ICrashReport,
  scrubList?: string[]
): ICrashReport {
  const sensitiveStrings = scrubList ?? buildScrubList();
  return sanitizePropertiesPure(properties, sensitiveStrings, {
    sensitiveStrings,
    envValues: getConfiguredEnvValues(),
    platform: process.platform
  });
}

/**
 * Collect lightweight application context for crash reports.
 * Exported for testing.
 */
export function collectContext(): {
  app: Record<string, string>;
  breadcrumbs: ITelemetryBreadcrumb[];
} {
  const shared = collectSharedContext();
  return {
    app: {
      engineType: shared.engineType,
      cvmfsMode: shared.cvmfsMode,
      platform: shared.platform,
      arch: shared.arch,
      osRelease: shared.osRelease,
      electronVersion: shared.electronVersion,
      appVersion: shared.appVersion
    },
    breadcrumbs: getBreadcrumbs()
  };
}
