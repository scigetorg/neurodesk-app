import * as yaml from 'js-yaml';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const {
  rewriteManifestContent
} = require('../../../scripts/rewrite-update-manifest');

describe('rewrite-update-manifest', () => {
  it('rewrites Windows latest.yml URLs and path while preserving hashes and sizes', () => {
    const input = yaml.dump({
      version: '2.3.0',
      files: [
        {
          url: 'ScigetApp-Setup.exe',
          sha512: 'abc123==',
          size: 102400
        }
      ],
      path: 'ScigetApp-Setup.exe',
      sha512: 'abc123==',
      releaseDate: '2026-12-26T00:00:00.000Z'
    });

    const output = rewriteManifestContent(
      input,
      { 'ScigetApp-Setup.exe': 'ScigetApp-Setup-Windows.exe' },
      { keepOnlyMapped: true }
    );
    const parsed = yaml.load(output) as any;

    expect(parsed.version).toBe('2.3.0');
    expect(parsed.path).toBe('ScigetApp-Setup-Windows.exe');
    expect(parsed.sha512).toBe('abc123==');
    expect(parsed.files).toEqual([
      {
        url: 'ScigetApp-Setup-Windows.exe',
        sha512: 'abc123==',
        size: 102400
      }
    ]);
  });

  it('rewrites multi-arch macOS latest-mac.yml and drops unmapped DMG entries', () => {
    const input = yaml.dump({
      version: '2.3.0',
      files: [
        { url: 'ScigetApp-arm64.zip', sha512: 'arm-sha', size: 111 },
        { url: 'ScigetApp-x64.zip', sha512: 'x64-sha', size: 222 },
        { url: 'ScigetApp-arm64.dmg', sha512: 'dmg-sha', size: 333 }
      ],
      path: 'ScigetApp-arm64.dmg',
      sha512: 'dmg-sha'
    });

    const output = rewriteManifestContent(
      input,
      {
        'ScigetApp-arm64.zip': 'ScigetApp-macOS-arm64.zip',
        'ScigetApp-x64.zip': 'ScigetApp-macOS-x64.zip'
      },
      { keepOnlyMapped: true }
    );
    const parsed = yaml.load(output) as any;

    // Older clients use the top-level pair even when the DMG is discarded.
    expect(parsed.path).toBe('ScigetApp-macOS-arm64.zip');
    expect(parsed.sha512).toBe('arm-sha');
    expect(parsed.files).toEqual([
      { url: 'ScigetApp-macOS-arm64.zip', sha512: 'arm-sha', size: 111 },
      { url: 'ScigetApp-macOS-x64.zip', sha512: 'x64-sha', size: 222 }
    ]);
  });

  it('throws when requireAllMappings is set and an expected entry is missing', () => {
    const input = yaml.dump({
      version: '2.3.0',
      files: [{ url: 'ScigetApp-x64.zip', sha512: 'x64-sha', size: 222 }],
      path: 'ScigetApp-x64.zip',
      sha512: 'x64-sha'
    });

    expect(() =>
      rewriteManifestContent(
        input,
        {
          'ScigetApp-arm64.zip': 'ScigetApp-macOS-arm64.zip',
          'ScigetApp-x64.zip': 'ScigetApp-macOS-x64.zip'
        },
        { keepOnlyMapped: true, requireAllMappings: true }
      )
    ).toThrow(/ScigetApp-arm64\.zip/);
  });
});
