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
    (_engine, line) => {
      const progress = new PullProgress();
      expect(follow(progress, line('1.1'))).toBe(true);
      expect(follow(progress, line('1.1'))).toBe(false);
      expect(follow(progress, line('2.5'))).toBe(true);
      expect(progress.receivedBytes / 1e6).toBeCloseTo(2.5, 0);
      expect(progress.canDetectStall).toBe(true);
    }
  );

  it('cannot call it a stall when large layers show only 0.1 GiB steps', () => {
    const progress = new PullProgress();
    follow(progress, 'Copying blob 7e67d267d56e [=>--] 1.1GiB / 2.0GiB\n');
    expect(progress.canDetectStall).toBe(false);
  });

  // Docker leaves out trailing zeros: 1.229GB, 1.23GB, 1.231GB.
  it.each(['1.23GB', '1.2GB', '2GB', '100MB', '12MB'])(
    'can detect a stall at %s, which Docker prints without trailing zeros',
    size => {
      const progress = new PullProgress();
      follow(progress, `c606c8e8b92d: Downloading [=>  ]  ${size}/5.2GB\n`);
      expect(progress.canDetectStall).toBe(true);
    }
  );

  it('cannot call it a stall when Docker shows only 10 MB steps', () => {
    const progress = new PullProgress();
    follow(progress, 'c606c8e8b92d: Downloading [=>  ]  12.34GB/20GB\n');
    expect(progress.canDetectStall).toBe(false);
  });

  it('reads a line that arrives in two chunks', () => {
    const lines: string[] = [];
    const buffer = new LineBuffer(line => lines.push(line));
    ['c606: Downloa', 'ding 1MB\r', 'no line ending'].forEach(chunk =>
      buffer.push(chunk)
    );
    expect(lines).toEqual(['c606: Downloading 1MB\r']);
    buffer.flush();
    expect(lines[1]).toBe('no line ending\n');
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
    expect(follow(progress, line)).toBe(true);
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

  it('keeps other output for the log', () => {
    const progress = new PullProgress();
    const { log } = progress.update(
      'c606c8e8b92d: Downloading [=>]  1MB/15MB\r\nError: no such host\r\n'
    );
    expect(log).toBe('Error: no such host\n');
  });
});
