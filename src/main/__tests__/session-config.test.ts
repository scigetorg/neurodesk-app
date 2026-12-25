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

  it('does not guess the folder of a Windows path such as D:name', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'session-drive-'));
    fs.writeFileSync(path.join(directory, 'D:same.ipynb'), '{}');
    fs.mkdirSync(path.join(directory, 'd:folder'));
    const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const choose = (args: any) =>
      SessionConfig.createFromArgs({ $0: '', _: [], cwd: directory, ...args });
    try {
      for (const config of [
        choose({ _: ['D:same.ipynb'] }),
        choose({ _: ['D:same.ipynb'], workingDir: directory })
      ]) {
        expect(config?.filesToOpen).toEqual([]);
        expect(config?.missing).toEqual(['D:same.ipynb']);
      }
      expect(choose({ workingDir: 'd:folder' })?.missing).toEqual(['d:folder']);
    } finally {
      Object.defineProperty(process, 'platform', original);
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
      fs.writeFileSync(at('other.ipynb'), 'other');
      fs.mkdirSync(at('folder'));
      fs.symlinkSync(invalid, at('via.ipynb'));
      fs.symlinkSync(at('folder'), at('\ufffd'));
      const choose = (args: any) =>
        SessionConfig.createFromArgs({
          $0: '',
          _: [],
          cwd: directory,
          ...args
        });
      try {
        // The name leads to another file, directly or through a link.
        for (const add of [fs.writeFileSync, fs.symlinkSync] as any[]) {
          const [from, to] = [at('other.ipynb'), at('\ufffd.ipynb')];
          fs.rmSync(to, { force: true });
          add === fs.symlinkSync ? add(from, to) : add(to, 'other');
          for (const name of ['via.ipynb', '\ufffd.ipynb']) {
            const config = choose({ _: [name] });
            expect(config?.filesToOpen).toEqual([]);
            expect(config?.missing).toEqual([at(name)]);
          }
        }
        expect(choose({ workingDir: '\ufffd' })?.missing).toEqual([
          at('\ufffd')
        ]);
        // An address that is not valid is no relative path.
        const address = `file://${at('%FF.ipynb')}`;
        fs.mkdirSync(path.dirname(`${directory}/${address}`), {
          recursive: true
        });
        fs.writeFileSync(`${directory}/${address}`, 'other');
        const cwd = process.cwd();
        process.chdir(directory);
        try {
          expect(choose({ _: [address] })?.filesToOpen).toEqual([]);
          expect(choose({ _: [address] })?.missing).toEqual([address]);
        } finally {
          process.chdir(cwd);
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
