import * as os from 'os';
import { SERVER_TOKEN_PREFIX } from './tokens';

const MAX_SCRUB_TEXT_LENGTH = 8192;

const SAFE_POSIX_PREFIXES = [
  '/usr/',
  '/bin/',
  '/sbin/',
  '/etc/',
  '/dev/',
  '/var/run/',
  '/run/',
  '/opt/homebrew/',
  '/home/jovyan',
  '/proc/',
  '/sys/',
  '/lib/'
];

const SAFE_WIN_PREFIXES = [
  'c:\\windows\\',
  'c:/windows/',
  'c:\\program files\\',
  'c:/program files/',
  'c:\\program files (x86)\\',
  'c:/program files (x86)/',
  '\\\\.\\pipe\\'
];

const SAFE_URL_HOSTS = new Set([
  '127.0.0.1',
  'localhost',
  'registry-1.docker.io',
  'docker.io',
  'index.docker.io',
  'auth.docker.io',
  'ghcr.io',
  'quay.io',
  'vnmd.github.io',
  'github.com',
  'api.github.com',
  'raw.githubusercontent.com',
  'objects.githubusercontent.com'
]);

export interface IScrubOptions {
  sensitiveStrings?: string[];
  envValues?: string[];
  platform?: string;
  username?: string;
  hostname?: string;
}

export function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function replaceLiteral(
  input: string,
  target: string,
  replacement: string,
  caseInsensitive: boolean
): string {
  if (!target) {
    return input;
  }
  if (!caseInsensitive) {
    return input.split(target).join(replacement);
  }
  return input.replace(new RegExp(escapeRegExp(target), 'gi'), replacement);
}

function isSafePosixPath(candidate: string): boolean {
  const lower = candidate.toLowerCase();
  return SAFE_POSIX_PREFIXES.some(
    prefix => lower === prefix.replace(/\/$/, '') || lower.startsWith(prefix)
  );
}

function isSafeWinPath(candidate: string): boolean {
  const lower = candidate.toLowerCase();
  return SAFE_WIN_PREFIXES.some(prefix => lower.startsWith(prefix));
}

function scrubUrl(match: string): string {
  try {
    const parsed = new URL(match);
    if (parsed.protocol === 'file:') {
      return '<path>';
    }
    const host = parsed.hostname.toLowerCase();
    if (SAFE_URL_HOSTS.has(host)) {
      // Preserve public registry or loopback origin/path, strip query/fragment/creds.
      return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
    }
    return '<url>';
  } catch {
    return '<url>';
  }
}

/**
 * Scrub a single string of sensitive data: known directories, absolute file
 * paths, remote URLs, tokens, env values, emails, IPs, and host identifiers.
 */
export function scrubString(
  input: string | undefined,
  sensitiveStrings: string[] = [],
  options: IScrubOptions = {}
): string | undefined {
  if (!input) {
    return input;
  }

  // Slicing before scrubbing can leave part of a path or credential that
  // no longer matches the configured value. Keep the work bounded by
  // omitting only this field's text when it is too long to inspect.
  if (input.length > MAX_SCRUB_TEXT_LENGTH) {
    return '<redacted>';
  }
  let result = input;

  const platform = options.platform ?? process.platform;
  const caseInsensitive = platform === 'win32' || platform === 'darwin';

  // 1. Replace known sensitive directory strings first (longest first).
  const orderedSensitive = [...sensitiveStrings]
    .filter(s => typeof s === 'string' && s.length > 1)
    .sort((a, b) => b.length - a.length);
  for (const sensitive of orderedSensitive) {
    result = replaceLiteral(result, sensitive, '~', caseInsensitive);
  }

  // 2. Replace explicit configured environment variable values.
  if (options.envValues && options.envValues.length > 0) {
    const orderedEnv = [...options.envValues]
      .filter(v => typeof v === 'string' && v.length >= 4)
      .sort((a, b) => b.length - a.length);
    for (const val of orderedEnv) {
      result = result.split(val).join('<redacted>');
    }
  }

  // 3. Scrub file:// and http(s):// URLs first so query tokens don't split URL matches.
  result = result.replace(/\b(?:https?|file):\/\/[^\s'"<>)]+/gi, scrubUrl);

  // 4. Strip server tokens (jlab:srvr:...) including URL-encoded form.
  result = result.replace(
    new RegExp(escapeRegExp(SERVER_TOKEN_PREFIX) + '[a-zA-Z0-9_%-]+', 'g'),
    '<token>'
  );
  result = result.replace(
    new RegExp(
      escapeRegExp(encodeURIComponent(SERVER_TOKEN_PREFIX)) + '[a-zA-Z0-9_%-]+',
      'gi'
    ),
    '<token>'
  );

  // 5. Strip ServerApp.token='...' and token=... params.
  result = result.replace(
    /--ServerApp\.token=(?:'[^']*'|"[^"]*"|\S+)/g,
    "--ServerApp.token='<token>'"
  );
  result = result.replace(/([?&;]token=)[^&\s'"#)]+/gi, '$1<token>');

  // 6. Strip Bearer / Basic authorization headers.
  result = result.replace(
    /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
    '$1 <redacted>'
  );

  // 7. Strip env var values in Docker/Podman/TinyRange -e KEY=VALUE flags.
  result = result.replace(
    /-e\s+(\w+)=("[^"]*"|'[^']*'|\S+)/g,
    '-e $1=<redacted>'
  );

  // 8. Scrub emails.
  result = result.replace(
    /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
    '<email>'
  );

  // 9. Scrub Windows UNC paths (\\server\share\...) except \\.\pipe\.
  result = result.replace(
    /\\\\[A-Za-z0-9._-]+\\(?:(?:[^\\/\r\n'"<>|;:,?*]+[\\/])*[^\r\n'"<>|;:,?*\s]+)/g,
    match => (isSafeWinPath(match) ? match : '<path>')
  );

  // 10. Scrub Windows drive paths (C:\... or C:/...).
  result = result.replace(
    /\b[A-Za-z]:[\\/](?:(?:[^\\/\r\n'"<>|;:,?*]+[\\/])*[^\r\n'"<>|;:,?*\s]+)/g,
    match => (isSafeWinPath(match) ? match : '<path>')
  );

  // 11. Scrub remaining POSIX user-specific paths (/Users/..., /home/..., /mnt/..., /Volumes/..., /tmp/...).
  // Keep /usr, /bin, /etc, /dev, /var/run, /opt/homebrew, /home/jovyan, etc.
  result = result.replace(
    /(^|[\s"'(=:,])(\/(?:Users|home|Volumes|mnt|media|private|tmp|var\/folders|root)(?:\/[^\s'"<>),:;]+)*)/g,
    (full, prefix: string, pathPart: string) =>
      isSafePosixPath(pathPart) ? full : `${prefix}<path>`
  );

  // 12. Scrub non-loopback IPv4 addresses.
  result = result.replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, ip =>
    ip === '127.0.0.1' || ip === '0.0.0.0' ? ip : '<ip>'
  );

  // 13. Scrub OS username & hostname if long enough to avoid false positives.
  const username = options.username;
  if (username && username.length >= 3) {
    result = replaceLiteral(result, username, '<user>', caseInsensitive);
  }
  const hostname = options.hostname;
  if (
    hostname &&
    hostname.length >= 4 &&
    hostname.toLowerCase() !== 'localhost'
  ) {
    result = replaceLiteral(result, hostname, '<host>', caseInsensitive);
  }

  return result;
}

/**
 * Sanitize a flat properties object before it leaves the machine.
 */
export function sanitizeProperties<T extends Record<string, any>>(
  properties: T,
  scrubList?: string[],
  options: IScrubOptions = {}
): T {
  const sensitiveStrings = scrubList ?? options.sensitiveStrings ?? [];
  const result: Record<string, any> = {};

  for (const key of Object.keys(properties)) {
    const val = properties[key];
    if (typeof val === 'string') {
      result[key] = scrubString(val, sensitiveStrings, options);
    } else {
      result[key] = val;
    }
  }

  return result as T;
}

function normalizeFrameFilename(rawFilename: unknown): string {
  if (typeof rawFilename !== 'string' || !rawFilename) {
    return '<unknown>';
  }
  const normalized = rawFilename.replace(/\\/g, '/');
  if (normalized.startsWith('node:') || normalized.startsWith('internal/')) {
    return normalized;
  }
  const asarIdx = normalized.toLowerCase().indexOf('app.asar/');
  if (asarIdx >= 0) {
    return 'app:///' + normalized.slice(asarIdx + 'app.asar/'.length);
  }
  const buildOutIdx = normalized.indexOf('/build/out/');
  if (buildOutIdx >= 0) {
    return 'app:///' + normalized.slice(buildOutIdx + '/build/out/'.length);
  }
  const srcMainIdx = normalized.indexOf('/src/main/');
  if (srcMainIdx >= 0) {
    return (
      'app:///src/main/' + normalized.slice(srcMainIdx + '/src/main/'.length)
    );
  }
  return '<external>';
}

function sanitizeFunctionName(
  rawFn: unknown,
  sensitiveStrings: string[],
  options: IScrubOptions
): string | undefined {
  if (typeof rawFn !== 'string' || !rawFn) {
    return undefined;
  }
  const scrubbed =
    scrubString(rawFn, sensitiveStrings, options) || '<anonymous>';
  return scrubbed.length > 120 ? scrubbed.slice(0, 120) : scrubbed;
}

/**
 * Rebuild `$exception_list` in-place with scrubbed values, normalized app-relative
 * filenames, no `module` field (which can embed OS usernames), and no source context.
 */
export function scrubExceptionList(
  rawList: unknown,
  sensitiveStrings: string[],
  options: IScrubOptions = {},
  forceUnhandled = false
): any[] {
  if (!Array.isArray(rawList)) {
    return [];
  }

  return rawList.slice(0, 5).map(item => {
    if (!item || typeof item !== 'object') {
      return {
        type: 'Error',
        value: 'Unknown error',
        mechanism: { type: 'generic', handled: !forceUnhandled }
      };
    }

    const entry = item as Record<string, any>;
    const rawMechanism =
      entry.mechanism && typeof entry.mechanism === 'object'
        ? (entry.mechanism as Record<string, any>)
        : {};
    const handled = forceUnhandled
      ? false
      : typeof rawMechanism.handled === 'boolean'
      ? rawMechanism.handled
      : true;

    const cleanItem: Record<string, any> = {
      type:
        typeof entry.type === 'string' && entry.type.length > 0
          ? scrubString(entry.type, sensitiveStrings, options)?.slice(0, 64) ||
            'Error'
          : 'Error',
      value:
        typeof entry.value === 'string'
          ? scrubString(entry.value, sensitiveStrings, options)?.slice(
              0,
              500
            ) || ''
          : '',
      mechanism: {
        type:
          typeof rawMechanism.type === 'string' &&
          /^[a-zA-Z0-9_.:-]{1,64}$/.test(rawMechanism.type)
            ? rawMechanism.type
            : 'generic',
        handled,
        synthetic: Boolean(rawMechanism.synthetic)
      }
    };

    const rawFrames = entry.stacktrace?.frames;
    if (Array.isArray(rawFrames)) {
      const frames = rawFrames.slice(-30).map((frame: any) => {
        if (!frame || typeof frame !== 'object') {
          // eslint-disable-next-line camelcase
          return { filename: '<unknown>', in_app: false };
        }
        const filename = normalizeFrameFilename(frame.filename);
        const inApp = filename.startsWith('app:///');
        const cleanFrame: Record<string, any> = {
          filename,
          // eslint-disable-next-line camelcase
          in_app: inApp,
          platform: 'node'
        };
        const fnName = sanitizeFunctionName(
          frame.function,
          sensitiveStrings,
          options
        );
        if (fnName) {
          cleanFrame.function = fnName;
        }
        if (typeof frame.lineno === 'number' && Number.isFinite(frame.lineno)) {
          cleanFrame.lineno = Math.max(
            0,
            Math.min(1000000, Math.trunc(frame.lineno))
          );
        }
        if (typeof frame.colno === 'number' && Number.isFinite(frame.colno)) {
          cleanFrame.colno = Math.max(
            0,
            Math.min(100000, Math.trunc(frame.colno))
          );
        }
        // Intentionally omit module, abs_path, pre_context, context_line, post_context.
        return cleanFrame;
      });

      cleanItem.stacktrace = {
        type: 'raw',
        frames
      };
    }

    return cleanItem;
  });
}

/**
 * Safely convert any thrown value (including non-Errors, cyclic objects,
 * null/undefined, or objects with throwing getters) into an Error.
 */
export function toSafeError(thrown: unknown): Error {
  if (thrown instanceof Error) {
    return thrown;
  }
  if (typeof thrown === 'string') {
    return new Error(thrown);
  }
  if (thrown === null || thrown === undefined) {
    return new Error(`Thrown ${String(thrown)}`);
  }
  if (typeof thrown === 'object') {
    try {
      const record = thrown as Record<string, unknown>;
      const msg =
        typeof record.message === 'string' && record.message.length > 0
          ? record.message
          : `Non-Error object thrown (keys: ${Object.keys(record)
              .slice(0, 8)
              .join(', ')})`;
      const err = new Error(msg);
      if (
        typeof record.name === 'string' &&
        /^[A-Za-z0-9_]{1,64}$/.test(record.name)
      ) {
        err.name = record.name;
      }
      if (
        typeof record.code === 'string' &&
        /^[A-Z0-9_]{1,64}$/.test(record.code)
      ) {
        (err as any).code = record.code;
      }
      return err;
    } catch {
      return new Error('Unserializable non-Error object thrown');
    }
  }
  return new Error(`Non-Error value thrown (${typeof thrown})`);
}

/**
 * Return only the numeric OS release prefix (e.g. "24.3.0" or "10.0.22631"),
 * stripping custom kernel build suffixes or hostnames.
 */
export function safeOsRelease(release: string = os.release()): string {
  const match = /^(\d+(?:\.\d+){0,2})/.exec(release || '');
  return match ? match[1] : 'unknown';
}

export function safeUsername(): string | undefined {
  try {
    return os.userInfo().username;
  } catch {
    return process.env.USER || process.env.USERNAME || undefined;
  }
}

export function safeHostname(): string | undefined {
  try {
    return os.hostname();
  } catch {
    return undefined;
  }
}
