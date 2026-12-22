import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import log from 'electron-log';
import { setupCliSymlinks } from '../utils';

describe('setupCliSymlinks', () => {
  let tmpRoot: string;

  beforeEach(() => {
    jest.clearAllMocks();
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sciget-cli-test-'));
  });

  afterEach(() => {
    fs.chmodSync(tmpRoot, 0o755);
    for (const entry of fs.readdirSync(tmpRoot)) {
      const full = path.join(tmpRoot, entry);
      try {
        fs.chmodSync(full, 0o755);
      } catch {
        // ignore broken symlinks
      }
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('does nothing on non-darwin platforms', () => {
    const targetPath = path.join(tmpRoot, 'scigetapp');
    const binDir = path.join(tmpRoot, 'bin');
    fs.writeFileSync(targetPath, '#!/bin/sh\n');
    fs.mkdirSync(binDir);

    setupCliSymlinks({
      platform: 'linux',
      targetPath,
      symlinkPath: path.join(binDir, 'scigetapp'),
      legacyPath: path.join(binDir, 'neurodeskapp')
    });

    expect(fs.existsSync(path.join(binDir, 'scigetapp'))).toBe(false);
    expect(log.error).not.toHaveBeenCalled();
  });

  it('creates scigetapp and legacy neurodeskapp symlinks when binDir is writable', () => {
    const targetPath = path.join(tmpRoot, 'scigetapp');
    const binDir = path.join(tmpRoot, 'bin');
    fs.writeFileSync(targetPath, '#!/bin/sh\n', { mode: 0o644 });
    fs.mkdirSync(binDir);

    const symlinkPath = path.join(binDir, 'scigetapp');
    const legacyPath = path.join(binDir, 'neurodeskapp');

    setupCliSymlinks({
      platform: 'darwin',
      targetPath,
      symlinkPath,
      legacyPath
    });

    expect(fs.readlinkSync(symlinkPath)).toBe(targetPath);
    expect(fs.readlinkSync(legacyPath)).toBe(symlinkPath);
    expect(fs.statSync(targetPath).mode & 0o777).toBe(0o755);
    expect(log.error).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('replaces a dangling legacy symlink instead of failing with EEXIST', () => {
    const targetPath = path.join(tmpRoot, 'scigetapp');
    const binDir = path.join(tmpRoot, 'bin');
    fs.writeFileSync(targetPath, '#!/bin/sh\n');
    fs.mkdirSync(binDir);

    const symlinkPath = path.join(binDir, 'scigetapp');
    const legacyPath = path.join(binDir, 'neurodeskapp');
    fs.symlinkSync('/Applications/NeurodeskApp.app/missing', legacyPath);

    setupCliSymlinks({
      platform: 'darwin',
      targetPath,
      symlinkPath,
      legacyPath
    });

    expect(fs.readlinkSync(symlinkPath)).toBe(targetPath);
    expect(fs.readlinkSync(legacyPath)).toBe(symlinkPath);
    expect(log.error).not.toHaveBeenCalled();
  });

  it('warns without logging an error stack when binDir does not exist or is not writable', () => {
    const targetPath = path.join(tmpRoot, 'scigetapp');
    fs.writeFileSync(targetPath, '#!/bin/sh\n', { mode: 0o644 });

    const missingBinDir = path.join(tmpRoot, 'missing-bin');
    setupCliSymlinks({
      platform: 'darwin',
      targetPath,
      symlinkPath: path.join(missingBinDir, 'scigetapp'),
      legacyPath: path.join(missingBinDir, 'neurodeskapp')
    });

    // Still sets executable permissions on targetPath
    expect(fs.statSync(targetPath).mode & 0o777).toBe(0o755);
    expect(log.error).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect((log.warn as jest.Mock).mock.calls[0][0]).toContain(
      'Skipping CLI symlink setup'
    );
  });

  it('does not warn when read-only binDir already contains valid symlinks', () => {
    const targetPath = path.join(tmpRoot, 'scigetapp');
    const binDir = path.join(tmpRoot, 'bin');
    fs.writeFileSync(targetPath, '#!/bin/sh\n');
    fs.mkdirSync(binDir);

    const symlinkPath = path.join(binDir, 'scigetapp');
    const legacyPath = path.join(binDir, 'neurodeskapp');
    fs.symlinkSync(targetPath, symlinkPath);
    fs.symlinkSync(symlinkPath, legacyPath);
    fs.chmodSync(binDir, 0o555);

    setupCliSymlinks({
      platform: 'darwin',
      targetPath,
      symlinkPath,
      legacyPath
    });

    expect(log.error).not.toHaveBeenCalled();
    expect(log.warn).not.toHaveBeenCalled();
  });
});
