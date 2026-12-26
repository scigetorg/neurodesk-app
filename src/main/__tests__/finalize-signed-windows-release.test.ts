import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';
import * as yaml from 'js-yaml';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const {
  finalizeSignedWindowsRelease
} = require('../../../scripts/finalize-signed-windows-release');

describe('finalize-signed-windows-release script', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sciget-signpath-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('regenerates blockmap and updates latest.yml without modifying the signed installer', async () => {
    const signedExePath = path.join(tmpDir, 'ScigetApp-Setup.exe');
    const blockmapOutputPath = path.join(
      tmpDir,
      'ScigetApp-Setup.exe.blockmap'
    );
    const manifestInputPath = path.join(tmpDir, 'latest.yml');
    const manifestOutputPath = path.join(tmpDir, 'latest.release.yml');

    // Deterministic synthetic binary larger than one Rabin chunk (>32 KB).
    const payload = crypto.randomBytes(96 * 1024);
    fs.writeFileSync(signedExePath, payload);
    const expectedSha512 = crypto
      .createHash('sha512')
      .update(payload)
      .digest('base64');

    fs.writeFileSync(
      manifestInputPath,
      [
        'version: 2.2.4',
        'files:',
        '  - url: ScigetApp-Setup.exe',
        '    sha512: staleUnsignedHash==',
        '    size: 1234',
        'path: ScigetApp-Setup.exe',
        'sha512: staleUnsignedHash==',
        "releaseDate: '2026-12-26T00:00:00.000Z'",
        ''
      ].join('\n'),
      'utf8'
    );

    const result = await finalizeSignedWindowsRelease({
      signedExePath,
      blockmapOutputPath,
      manifestInputPath,
      manifestOutputPath,
      releaseFileName: 'ScigetApp-Setup-Windows.exe'
    });

    // Signed executable bytes must remain untouched so Authenticode stays valid.
    expect(fs.readFileSync(signedExePath).equals(payload)).toBe(true);

    // Returned metadata matches exact SHA-512 and byte size.
    expect(result.sha512).toBe(expectedSha512);
    expect(result.size).toBe(payload.length);

    // Blockmap is valid gzipped blockmap v2 JSON covering the entire binary.
    const rawBlockmap = zlib
      .gunzipSync(fs.readFileSync(blockmapOutputPath))
      .toString('utf8');
    const parsedBlockmap = JSON.parse(rawBlockmap);
    expect(parsedBlockmap.version).toBe('2');
    expect(parsedBlockmap.files).toHaveLength(1);
    expect(parsedBlockmap.files[0].offset).toBe(0);
    const totalChunkBytes = parsedBlockmap.files[0].sizes.reduce(
      (sum: number, n: number) => sum + n,
      0
    );
    expect(totalChunkBytes).toBe(payload.length);
    expect(parsedBlockmap.files[0].checksums).toHaveLength(
      parsedBlockmap.files[0].sizes.length
    );

    // Rewritten manifest references final release filename and updated hash/size.
    const manifest = yaml.load(
      fs.readFileSync(manifestOutputPath, 'utf8')
    ) as any;
    expect(manifest.version).toBe('2.2.4');
    expect(manifest.path).toBe('ScigetApp-Setup-Windows.exe');
    expect(manifest.sha512).toBe(expectedSha512);
    expect(manifest.files).toEqual([
      {
        url: 'ScigetApp-Setup-Windows.exe',
        sha512: expectedSha512,
        size: payload.length
      }
    ]);
    expect(manifest.releaseDate).toBe('2026-12-26T00:00:00.000Z');
  });

  it('rejects missing or empty signed installers', async () => {
    const manifestInputPath = path.join(tmpDir, 'latest.yml');
    fs.writeFileSync(manifestInputPath, 'version: 2.2.4\n', 'utf8');

    await expect(
      finalizeSignedWindowsRelease({
        signedExePath: path.join(tmpDir, 'missing.exe'),
        manifestInputPath
      })
    ).rejects.toThrow(/Signed installer not found/);

    const emptyExe = path.join(tmpDir, 'empty.exe');
    fs.writeFileSync(emptyExe, '');
    await expect(
      finalizeSignedWindowsRelease({
        signedExePath: emptyExe,
        manifestInputPath
      })
    ).rejects.toThrow(/empty or not a file/);
  });
});
