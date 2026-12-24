/** How long a download may receive nothing before it is stopped. */
export const PULL_STALL_TIMEOUT = 10 * 60000; // milliseconds

/** The image could not be downloaded, so nothing was started. */
export class ImageDownloadError extends Error {}

export function stalledDownload(): ImageDownloadError {
  return new ImageDownloadError(
    `No data was received for ${
      PULL_STALL_TIMEOUT / 60000
    } minutes. Check your internet connection and try again.`
  );
}

const UNIT_EXPONENT: { [prefix: string]: number } = {
  '': 0,
  k: 1,
  m: 2,
  g: 3,
  t: 4
};

const SIZE = '([\\d.]+)\\s*([kmgt]?i?b)';
const TRANSFER = new RegExp(`${SIZE}\\s*/\\s*${SIZE}`, 'i');

const DOCKER_LINE = /^([a-f0-9]{12}): (.+)$/;
const PODMAN_LINE = /^Copying (?:blob|config) (?:sha256:)?([a-f0-9]{10,12})\S*\s*(.*)$/;

// Docker prints four significant digits without trailing zeros, so "2GB" is as
// precise as "1.999GB".
const DOCKER_DIGITS = 4;

const RECEIVED_STATUS = /^(Download complete|Pull complete|Already exists|Verifying Checksum|Extracting|done|skipped)/i;

// Terminal progress redraws in place, so cursor movement separates updates.
// eslint-disable-next-line no-control-regex
const CURSOR_SEQUENCE = /\x1b\[[0-9;?]*[A-Z]/g;

// Podman shows large layers as "1.1GiB", which changes every 107 MB. A slow
// but healthy download can keep the same text for longer than the stall limit.
const COARSEST_USEFUL_STEP = 2 ** 20;

interface ILayer {
  status: string;
  /** Smallest byte change that the engine's output can show. */
  stepBytes: number;
  receivedBytes: number;
  received: boolean;
}

function toBytes(value: string, unit: string): number {
  const prefix = unit.toLowerCase().replace(/i?b$/, '');
  const base = /i/i.test(unit) ? 1024 : 1000;
  return Number(value) * base ** UNIT_EXPONENT[prefix];
}

/** Passes on whole lines, so that no message is split between two chunks. */
export class LineBuffer {
  constructor(private _onLines: (lines: string) => void) {}

  push(chunk: string): void {
    const text = this._rest + chunk;
    const end = Math.max(text.lastIndexOf('\n'), text.lastIndexOf('\r')) + 1;
    this._rest = text.slice(end);
    if (end > 0) {
      this._onLines(text.slice(0, end));
    }
  }

  /** Passes on a last line that has no line ending. */
  flush(): void {
    if (this._rest) {
      this.push('\n');
    }
  }

  private _rest = '';
}

/**
 * Follows an image download from the output of `docker pull` or `podman pull`.
 * Without a terminal, Docker and Podman only report whole
 * layers, so a silent hour can still be a healthy download.
 */
export class PullProgress {
  /**
   * @param output complete lines, as `LineBuffer` passes them on.
   * @return whether the download advanced, and the output that is not layer
   * progress and so belongs in the log.
   */
  update(output: string): { advanced: boolean; log: string } {
    const lines = output.replace(CURSOR_SEQUENCE, '\n').split(/[\r\n]+/);

    let advanced = false;
    const log: string[] = [];
    for (const line of lines.map(l => l.trim()).filter(Boolean)) {
      const layer = this._parseLayer(line);
      if (!layer) {
        log.push(line);
      } else if (this._layers.get(layer.id)?.status !== layer.status) {
        advanced = true;
        this._layers.set(layer.id, layer);
      }
    }
    return { advanced, log: log.length ? log.join('\n') + '\n' : '' };
  }

  get totalLayers(): number {
    return this._layers.size;
  }

  get receivedLayers(): number {
    return [...this._layers.values()].filter(l => l.received).length;
  }

  get receivedBytes(): number {
    return [...this._layers.values()].reduce((n, l) => n + l.receivedBytes, 0);
  }

  /**
   * True while the engine reports bytes precisely and still has some to
   * receive. Only then does unchanged progress mean a stalled download.
   */
  get canDetectStall(): boolean {
    const layers = [...this._layers.values()];
    const pending = layers.filter(l => !l.received);
    return (
      // "0B/500MB" counts as well: then the engine does report bytes.
      layers.some(l => l.stepBytes > 0 || l.receivedBytes > 0) &&
      pending.length > 0 &&
      pending.every(l => l.stepBytes <= COARSEST_USEFUL_STEP)
    );
  }

  private _parseLayer(line: string): (ILayer & { id: string }) | undefined {
    const match = DOCKER_LINE.exec(line) || PODMAN_LINE.exec(line);
    if (!match) {
      return undefined;
    }
    const [, id, text] = match;
    const previousBytes = this._layers.get(id)?.receivedBytes ?? 0;

    if (RECEIVED_STATUS.test(text)) {
      return {
        id,
        status: text,
        stepBytes: 0,
        receivedBytes: previousBytes,
        received: true
      };
    }

    const transfer = TRANSFER.exec(text)?.slice(1);
    if (!transfer) {
      return {
        id,
        status: text,
        stepBytes: 0,
        receivedBytes: previousBytes,
        received: false
      };
    }
    const [value, unit, totalValue, totalUnit] = transfer;
    const receivedBytes = toBytes(value, unit);
    const [whole, fraction = ''] = value.split('.');
    const decimals = DOCKER_LINE.test(line)
      ? DOCKER_DIGITS - whole.length
      : fraction.length;
    return {
      id,
      status: transfer.join(' '),
      stepBytes: toBytes('1', unit) / 10 ** decimals,
      receivedBytes,
      received: receivedBytes >= toBytes(totalValue, totalUnit)
    };
  }

  private _layers = new Map<string, ILayer>();
}
