import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const afterPack = require('../../../scripts/after-pack');

describe('after-pack', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'after-pack-'));

  afterAll(() => {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('removes arm64 tinyrange and ndappx from macOS x64 bundles while keeping arm64 bundles intact', async () => {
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
      const ndappxDir = path.join(
        appOutDir,
        'ScigetApp.app',
        'Contents',
        'Resources',
        'app',
        'ndappx'
      );
      fs.mkdirSync(tinyrangeDir, { recursive: true });
      fs.writeFileSync(path.join(tinyrangeDir, 'tinyrange'), 'binary');
      fs.mkdirSync(ndappxDir, { recursive: true });
      fs.writeFileSync(path.join(ndappxDir, 'NeurodeskAppX'), 'binary');

      await afterPack({
        electronPlatformName: 'darwin',
        arch,
        appOutDir,
        packager: { appInfo: { productFilename: 'ScigetApp' } }
      });

      expect(fs.existsSync(tinyrangeDir)).toBe(expectExists);
      expect(fs.existsSync(ndappxDir)).toBe(expectExists);
    }
  });

  (process.platform === 'win32' ? it.skip : it)(
    'hardens Linux package contents without changing special bits or following links outside the bundle',
    async () => {
      const dir = path.join(tempRoot, 'linux');
      const bin = path.join(dir, 'bin');
      const sandbox = path.join(bin, 'chrome-sandbox');
      const external = path.join(tempRoot, 'outside');
      fs.mkdirSync(bin, { recursive: true });
      fs.writeFileSync(sandbox, 'elf');
      fs.writeFileSync(external, 'outside the package');
      fs.symlinkSync(external, path.join(bin, 'linked'));
      fs.chmodSync(bin, 0o777);
      fs.chmodSync(sandbox, 0o4757);
      fs.chmodSync(external, 0o666);

      await afterPack({ electronPlatformName: 'linux', appOutDir: dir });

      expect(fs.statSync(bin).mode & 0o777).toBe(0o775);
      expect(fs.statSync(sandbox).mode & 0o7777).toBe(0o4755);
      expect(fs.statSync(external).mode & 0o777).toBe(0o666);
    }
  );
});
