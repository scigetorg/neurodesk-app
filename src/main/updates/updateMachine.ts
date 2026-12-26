export type UpdateStatus =
  | 'idle'
  | 'checking'
  | 'up-to-date'
  | 'available'
  | 'manual'
  | 'downloading'
  | 'downloaded'
  | 'error'
  | 'disabled';

export interface IUpdateState {
  status: UpdateStatus;
  currentVersion: string;
  availableVersion: string | null;
  downloadedVersion: string | null;
  downloadPercent: number | null;
  releaseNotes: string;
  checkedAt: string | null;
  errorMessage: string | null;
  canAutoUpdate: boolean;
  canRetry: boolean;
}

const HTML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  '#39': "'"
};

function stripHtmlTags(input: string): string {
  let out = '';
  let inTag = false;
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === '<') {
      inTag = true;
    } else if (ch === '>') {
      inTag = false;
    } else if (!inTag) {
      out += ch;
    }
  }
  return out;
}

/**
 * Convert GitHub/electron-updater release notes (string, HTML, or array of
 * release-note objects) into plain text so renderer UI never injects untrusted
 * HTML.
 */
export function normalizeReleaseNotes(raw: unknown): string {
  if (!raw) {
    return '';
  }
  let text = '';
  if (typeof raw === 'string') {
    text = raw;
  } else if (Array.isArray(raw)) {
    text = raw
      .map(entry => {
        if (!entry || typeof entry !== 'object') {
          return '';
        }
        const version =
          typeof (entry as any).version === 'string'
            ? `v${(entry as any).version}\n`
            : '';
        const note =
          typeof (entry as any).note === 'string' ? (entry as any).note : '';
        return `${version}${note}`.trim();
      })
      .filter(Boolean)
      .join('\n\n');
  }
  if (!text) {
    return '';
  }
  const withLineBreaks = text
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6])>/gi, '\n')
    .replace(/<li[^>]*>/gi, '• ');
  const stripped = stripHtmlTags(withLineBreaks);
  return stripped
    .replace(
      /&(amp|lt|gt|quot|#39);/g,
      (_match, entity: string) => HTML_ENTITIES[entity]
    )
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, 4000);
}

export function createInitialUpdateState(
  currentVersion: string,
  canAutoUpdate: boolean
): IUpdateState {
  return {
    status: 'idle',
    currentVersion,
    availableVersion: null,
    downloadedVersion: null,
    downloadPercent: null,
    releaseNotes: '',
    checkedAt: null,
    errorMessage: null,
    canAutoUpdate,
    canRetry: false
  };
}

export function reduceOnCheckStart(
  state: IUpdateState,
  checkedAt: string
): IUpdateState {
  if (state.status === 'downloading') {
    return state;
  }
  const hasDownload = state.downloadedVersion !== null;
  return {
    ...state,
    status: hasDownload ? 'downloaded' : 'checking',
    checkedAt,
    errorMessage: null,
    canRetry: hasDownload
  };
}

export function reduceOnNoUpdate(
  state: IUpdateState,
  checkedAt: string
): IUpdateState {
  if (state.downloadedVersion !== null) {
    return {
      ...state,
      status: 'downloaded',
      availableVersion: state.downloadedVersion,
      downloadPercent: 100,
      checkedAt,
      errorMessage: null,
      canRetry: true
    };
  }
  return {
    ...state,
    status: 'up-to-date',
    availableVersion: null,
    downloadedVersion: null,
    downloadPercent: null,
    releaseNotes: '',
    checkedAt,
    errorMessage: null,
    canRetry: false
  };
}

export function reduceOnUpdateAvailable(
  state: IUpdateState,
  version: string,
  checkedAt: string,
  rawReleaseNotes?: unknown,
  manualOnly: boolean = !state.canAutoUpdate
): IUpdateState {
  if (state.downloadedVersion === version) {
    return {
      ...state,
      status: 'downloaded',
      availableVersion: version,
      downloadPercent: 100,
      checkedAt,
      errorMessage: null,
      canRetry: true
    };
  }
  return {
    ...state,
    status: manualOnly ? 'manual' : 'available',
    availableVersion: version,
    downloadedVersion: null,
    downloadPercent: null,
    releaseNotes: normalizeReleaseNotes(rawReleaseNotes),
    checkedAt,
    errorMessage: null,
    canRetry: false
  };
}

export function reduceOnDownloadStart(state: IUpdateState): IUpdateState {
  return {
    ...state,
    status: 'downloading',
    downloadPercent: 0,
    errorMessage: null,
    canRetry: false
  };
}

export function reduceOnDownloadProgress(
  state: IUpdateState,
  percent: number
): IUpdateState {
  if (state.status === 'downloaded') {
    return state;
  }
  const clamped = Math.max(0, Math.min(100, Math.round(percent)));
  return {
    ...state,
    status: 'downloading',
    downloadPercent: clamped,
    errorMessage: null,
    canRetry: false
  };
}

export function reduceOnDownloadComplete(
  state: IUpdateState,
  version: string
): IUpdateState {
  return {
    ...state,
    status: 'downloaded',
    availableVersion: version,
    downloadedVersion: version,
    downloadPercent: 100,
    errorMessage: null,
    canRetry: true
  };
}

export function reduceOnError(
  state: IUpdateState,
  message: string,
  checkedAt: string
): IUpdateState {
  if (state.downloadedVersion !== null) {
    return {
      ...state,
      status: 'downloaded',
      errorMessage: message,
      checkedAt,
      canRetry: true
    };
  }
  if (state.availableVersion !== null && state.status === 'downloading') {
    return {
      ...state,
      status: 'available',
      downloadPercent: null,
      errorMessage: message,
      checkedAt,
      canRetry: true
    };
  }
  return {
    ...state,
    status: 'error',
    downloadPercent: null,
    errorMessage: message,
    checkedAt,
    canRetry: true
  };
}
