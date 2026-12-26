import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { app, protocol, session, WebContents } from 'electron';
import {
  getAppAssetsDir,
  getDialogTitlebarScriptPath,
  getToolkitMinPath
} from './appPaths';

export const UI_SCHEME = 'sciget-ui';
export const UI_HOST = 'app';

export const UI_CONTENT_SECURITY_POLICY = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'"
].join('; ');

const ALLOWED_ASSETS: Record<
  string,
  { getPath: () => string; contentType: string }
> = {
  'toolkit.min.js': {
    getPath: getToolkitMinPath,
    contentType: 'text/javascript; charset=utf-8'
  },
  'dialogtitlebar.js': {
    getPath: getDialogTitlebarScriptPath,
    contentType: 'text/javascript; charset=utf-8'
  },
  'icon.svg': {
    getPath: () => path.join(getAppAssetsDir(), 'icon.svg'),
    contentType: 'image/svg+xml'
  },
  'progress-logo.svg': {
    getPath: () => path.join(getAppAssetsDir(), 'progress-logo.svg'),
    contentType: 'image/svg+xml'
  },
  'sciget.svg': {
    getPath: () => path.join(getAppAssetsDir(), 'sciget.svg'),
    contentType: 'image/svg+xml'
  }
};

const registeredViews = new Map<string, string>();
let protocolRegistered = false;

/**
 * Register the privileged custom UI scheme synchronously before `app.whenReady()`.
 * Enables Chromium V8 bytecode caching (`codeCache: true`) for bundled UI assets.
 */
export function registerUiSchemePrivileges(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: UI_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        codeCache: true
      }
    }
  ]);
}

export function getUiAssetUrl(assetName: string): string {
  const version = encodeURIComponent(app.getVersion() || '0.0.0');
  return `${UI_SCHEME}://${UI_HOST}/assets/v${version}/${assetName}`;
}

export function registerViewHtml(
  webContents: WebContents,
  html: string
): string {
  const viewId = crypto.randomBytes(16).toString('hex');
  registeredViews.set(viewId, html);
  webContents.once('destroyed', () => {
    registeredViews.delete(viewId);
  });
  return `${UI_SCHEME}://${UI_HOST}/view/${viewId}`;
}

export function unregisterViewHtml(viewId: string): void {
  registeredViews.delete(viewId);
}

export function resolveUiRequest(request: {
  url: string;
  method?: string;
}): {
  status: number;
  headers: Record<string, string>;
  body: Buffer | string | null;
} {
  const method = (request.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') {
    return { status: 405, headers: {}, body: null };
  }

  let parsed: URL;
  try {
    parsed = new URL(request.url);
  } catch {
    return { status: 400, headers: {}, body: null };
  }

  if (parsed.protocol !== `${UI_SCHEME}:` || parsed.hostname !== UI_HOST) {
    return { status: 404, headers: {}, body: null };
  }

  const pathname = parsed.pathname;

  // Dynamic view HTML: /view/<32-hex-chars>
  const viewMatch = /^\/view\/([0-9a-f]{32})$/.exec(pathname);
  if (viewMatch) {
    const html = registeredViews.get(viewMatch[1]);
    if (html === undefined) {
      return { status: 404, headers: {}, body: null };
    }
    return {
      status: 200,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Security-Policy': UI_CONTENT_SECURITY_POLICY
      },
      body: method === 'HEAD' ? null : html
    };
  }

  // Versioned static assets: /assets/v<version>/<allowed-filename>
  const assetMatch = /^\/assets\/v[^/]+\/([a-zA-Z0-9._-]+)$/.exec(pathname);
  if (assetMatch) {
    const entry = ALLOWED_ASSETS[assetMatch[1]];
    if (!entry) {
      return { status: 404, headers: {}, body: null };
    }
    try {
      const filePath = entry.getPath();
      const contents = fs.readFileSync(filePath);
      return {
        status: 200,
        headers: {
          'Content-Type': entry.contentType,
          'Cache-Control': 'public, max-age=31536000, immutable',
          'Content-Security-Policy': UI_CONTENT_SECURITY_POLICY
        },
        body: method === 'HEAD' ? null : contents
      };
    } catch {
      return { status: 404, headers: {}, body: null };
    }
  }

  return { status: 404, headers: {}, body: null };
}

/**
 * Register the `sciget-ui://` handler on the default session only (so remote
 * Jupyter partitions in LabView remain completely isolated).
 */
export function registerUiProtocol(): void {
  if (protocolRegistered) {
    return;
  }
  protocolRegistered = true;

  session.defaultSession.protocol.handle(UI_SCHEME, request => {
    const resolved = resolveUiRequest(request);
    const body =
      resolved.body === null
        ? null
        : typeof resolved.body === 'string'
        ? resolved.body
        : new Uint8Array(
            resolved.body.buffer,
            resolved.body.byteOffset,
            resolved.body.byteLength
          );
    return new Response(body, {
      status: resolved.status,
      headers: resolved.headers
    });
  });
}

export function resetUiProtocolForTests(): void {
  registeredViews.clear();
  protocolRegistered = false;
}
