import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SessionConfig } from '../config/sessionconfig';

describe('SessionConfig', () => {
  describe('createLocal', () => {
    it('creates with default values', () => {
      const config = SessionConfig.createLocal();
      expect(config.containerConfigName).toBe('');
      expect(config.imageVersion).toBe('');
      expect(config.isRemote).toBe(false);
    });

    it('stores containerConfigName', () => {
      const config = SessionConfig.createLocal(
        undefined,
        undefined,
        'neuroimaging'
      );
      expect(config.containerConfigName).toBe('neuroimaging');
    });

    it('stores imageVersion', () => {
      const config = SessionConfig.createLocal(
        undefined,
        undefined,
        'neuroimaging',
        '2026-07-11'
      );
      expect(config.imageVersion).toBe('2026-07-11');
    });

    it('defaults imageVersion to empty string when not provided', () => {
      const config = SessionConfig.createLocal(
        undefined,
        undefined,
        'neuroimaging'
      );
      expect(config.imageVersion).toBe('');
    });
  });

  it('finds a relative working directory from where the command ran', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'session-args-'));
    const file = path.join(directory, 'nb', 'same.ipynb');
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(file, '{}');
    try {
      const config = SessionConfig.createFromArgs({
        _: ['same.ipynb'],
        $0: '',
        cwd: directory,
        workingDir: 'nb'
      });
      expect(config?.workingDirectory).toBe(path.dirname(file));
      expect(config?.filesToOpen).toEqual([file]);
    } finally {
      fs.rmSync(directory, { recursive: true });
    }
  });

  // Other systems do not allow such names.
  (process.platform === 'linux' ? it : it.skip)(
    'opens no other file for a name that is not valid UTF-8',
    () => {
      const directory = fs.realpathSync(
        fs.mkdtempSync(path.join(os.tmpdir(), 'session-name-'))
      );
      const at = (name: string) => path.join(directory, name);
      const invalid = Buffer.concat([
        Buffer.from(at('')),
        Buffer.from([0x2f, 0xff]),
        Buffer.from('.ipynb')
      ]);
      fs.writeFileSync(invalid, 'chosen');
      fs.writeFileSync(at('\ufffd.ipynb'), 'other');
      fs.symlinkSync(invalid, at('via.ipynb'));
      try {
        for (const name of ['via.ipynb', '\ufffd.ipynb']) {
          const config = SessionConfig.createFromArgs({
            _: [name],
            $0: '',
            cwd: directory
          } as any);
          expect(config?.filesToOpen).toEqual([]);
          expect(config?.missing).toEqual([at(name)]);
        }
      } finally {
        fs.rmSync(directory, { recursive: true });
      }
    }
  );

  describe('serialize / deserialize imageVersion', () => {
    it('serializes imageVersion when set', () => {
      const config = SessionConfig.createLocal(
        undefined,
        undefined,
        'neuroimaging',
        '2026-06-04'
      );
      const json = config.serialize();
      expect(json.imageVersion).toBe('2026-06-04');
    });

    it('omits imageVersion from serialized output when empty', () => {
      const config = SessionConfig.createLocal(
        undefined,
        undefined,
        'neuroimaging'
      );
      const json = config.serialize();
      expect(json.imageVersion).toBeUndefined();
    });

    it('deserializes imageVersion', () => {
      const config = new SessionConfig();
      config.deserialize({ imageVersion: '2025-12-01' });
      expect(config.imageVersion).toBe('2025-12-01');
    });

    it('preserves imageVersion through serialize/deserialize round-trip', () => {
      const original = SessionConfig.createLocal(
        undefined,
        undefined,
        'neuroimaging',
        '2026-07-11'
      );
      const json = original.serialize();

      const restored = new SessionConfig();
      restored.deserialize(json);
      expect(restored.imageVersion).toBe('2026-07-11');
    });

    it('handles missing imageVersion in deserialized data', () => {
      const config = new SessionConfig();
      config.deserialize({ x: 100, y: 200 });
      expect(config.imageVersion).toBe('');
    });
  });
});
