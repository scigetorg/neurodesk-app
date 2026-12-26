import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const {
  pruneUnsupportedMacTinyRange,
  stripWorldWritableBits
} = require('../../../scripts/after-pack');

describe('after-pack', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'after-pack-'));

  afterAll(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('removes arm64 tinyrange from macOS x64 bundles while keeping arm64 bundles intact', () => {
    for (const [label, arch, expectExists] of [
      ['x64', 1, false],
      ['arm64', 3, true]
    ] as const) {
      const appOutDir = path.join(tempRoot, `mac-${label}`);
      const tinyrangeDir = path.join(
        appOutDir,
        'ScigetApp.app',
        'Contents',
        'Resources',
        'app',
        'tinyrange'
      );
      fs.mkdirSync(tinyrangeDir, { recursive: true });
      fs.writeFileSync(path.join(tinyrangeDir, 'tinyrange'), 'binary');

      pruneUnsupportedMacTinyRange({
        electronPlatformName: 'darwin',
        arch,
        appOutDir,
        packager: { appInfo: { productFilename: 'ScigetApp' } }
      });

      expect(fs.existsSync(tinyrangeDir)).toBe(expectExists);
    }
  });

  (process.platform === 'win32' ? it.skip : it)(
    'strips only world-writable bits on POSIX files',
    () => {
      const dir = path.join(tempRoot, 'linux-perms');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, 'bin');
      fs.writeFileSync(file, 'elf');
      fs.chmodSync(file, 0o777);

      stripWorldWritableBits(dir);

      expect(fs.statSync(file).mode & 0o777).toBe(0o775);
    }
  );
});
