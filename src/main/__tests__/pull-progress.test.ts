import { LineBuffer, PullProgress } from '../pullprogress';

/** Feed engine output and report whether the last chunk was an advance. */
function follow(progress: PullProgress, ...chunks: string[]): boolean {
  return chunks.map(chunk => progress.update(chunk).advanced).pop()!;
}

describe('PullProgress', () => {
  // Captured from docker 29, podman 3.4 and tinyrange 0.4.
  const ENGINES = {
    docker: (size: string) =>
      `\x1b[1A\x1b[2K\rc606c8e8b92d: Downloading [===>       ]  ${size}MB/15.73MB\r\x1b[1B`,
    podman: (size: string) =>
      `\x1b[1A\x1b[JCopying blob 7e67d267d56e [==>--------] ${size}MiB / 12.0MiB\r\n`,
    tinyrange: (size: string) =>
      `\rhttps://reg.test/v2/a/t/blobs/sha256:e32ffa7f  51% |███  | (${size}/9.4 MB, 1.5 MB/s) [3s:3s]\r`
  };

  it.each(Object.entries(ENGINES))(
    'tells advancing bytes from a redraw of the same bytes (%s)',
    (engine, line) => {
      const progress = new PullProgress();
      expect(follow(progress, line('1.1'))).toBe(true);
      expect(follow(progress, line('1.1'))).toBe(false);
      expect(follow(progress, line('2.5'))).toBe(true);
      const unit = engine === 'podman' ? 2 ** 20 : 1e6;
      expect(progress.receivedBytes).toBe(2.5 * unit);
      expect(progress.canDetectStall).toBe(true);
    }
  );

  it('counts each blob once and excludes completed blobs from the stall decision', () => {
    const progress = new PullProgress();
    follow(
      progress,
      'Copying blob 7e67d267d56e [=>--] 1.1GiB / 2.0GiB\n',
      'Copying blob 568a08d318fe [=>--] 2.0MiB / 9.0MiB\n'
    );
    // The large blob might still be moving between its 0.1 GiB redraws.
    expect(progress.canDetectStall).toBe(false);
    follow(
      progress,
      'Copying blob 7e67d267d56e done\n',
      'Copying blob 568a08d318fe [=>--] 3.0MiB / 9.0MiB\n'
    );
    expect(progress.totalLayers).toBe(2);
    expect(progress.receivedLayers).toBe(1);
    expect(progress.receivedBytes).toBe(1.1 * 2 ** 30 + 3 * 2 ** 20);
    expect(progress.canDetectStall).toBe(true);
  });

  it('accounts for Docker’s four significant digits, even without trailing zeroes', () => {
    const progress = new PullProgress();
    follow(progress, 'c606c8e8b92d: Downloading [=>] 2GB/20GB\n');
    expect(progress.canDetectStall).toBe(true);
    follow(progress, 'c606c8e8b92d: Downloading [==>] 10GB/20GB\n');
    expect(progress.canDetectStall).toBe(false);
  });

  it('makes the same progress with fragmented output, including a final unterminated error', () => {
    const progress = new PullProgress();
    const log: string[] = [];
    const buffer = new LineBuffer(lines =>
      log.push(progress.update(lines).log)
    );
    for (const chunk of [
      'c606c8e8b92d: Down',
      'loading [=>] 1MB/15MB\r\nError: no ',
      'such host'
    ]) {
      buffer.push(chunk);
    }
    expect(progress.receivedBytes).toBe(1_000_000);
    expect(log.join('')).toBe('');
    buffer.flush();
    expect(log.join('')).toBe('Error: no such host\n');
  });

  it.each([
    'c606c8e8b92d: Downloading [>    ]  0B/500MB',
    'Copying blob 7e67d267d56e [------] 0.0b / 500.0MiB'
  ])('can detect a stall before the first byte: %s', line => {
    const progress = new PullProgress();
    follow(progress, line + '\n');
    expect(progress.canDetectStall).toBe(true);
  });

  it('counts the blobs that Podman lists without a terminal', () => {
    // Captured from podman 3.4, long before any blob was complete.
    const progress = new PullProgress();
    const line =
      'Copying blob sha256:7e491ac8ab84d7386bdafa69ec97ad3503f4e0f958386f3b4174afb4d3ed9158\n';
    follow(progress, line, line);
    expect(progress.totalLayers).toBe(1);
    expect(progress.receivedLayers).toBe(0);
    expect(progress.canDetectStall).toBe(false);
  });

  it('cannot call silence a stall when the engine reports no bytes', () => {
    const progress = new PullProgress();
    follow(
      progress,
      'fa1d4b5efb45: Pulling fs layer\n08fa60d06373: Pulling fs layer\n',
      'fa1d4b5efb45: Download complete\n'
    );
    expect(progress.receivedLayers).toBe(1);
    expect(progress.totalLayers).toBe(2);
    expect(progress.canDetectStall).toBe(false);
  });

  it('cannot stall once every layer is received and only unpacking is left', () => {
    const progress = new PullProgress();
    follow(
      progress,
      'c606c8e8b92d: Downloading [=>]  7.5MB/15.73MB\n',
      'c606c8e8b92d: Extracting 1 s\n'
    );
    expect(progress.canDetectStall).toBe(false);
  });
});
