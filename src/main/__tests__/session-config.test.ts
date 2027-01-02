import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { parseArgs } from '../cliargs';
import { SessionConfig } from '../config/sessionconfig';

describe('files passed on the command line', () => {
  it('separates options from file names, including everything after --', () => {
    const args = parseArgs([
      '1.0',
      '--working-dir=first',
      '--log-level',
      'debug',
      '0x10',
      '--workingDir',
      '--deep',
      '-',
      '--',
      '--working-dir=last',
      '"abc"'
    ]);
    expect(args).toMatchObject({
      _: ['1.0', '0x10', '-', '--working-dir=last', '"abc"'],
      workingDir: '--deep',
      logLevel: 'debug'
    });
  });

  it('keeps option-like arguments from overwriting the selected files', () => {
    expect(
      parseArgs(['--_=x', '-_=x', '--no-_', '--_.x=x', 'a.ipynb'])._
    ).toEqual(['a.ipynb']);
  });

  it('keeps a missing working directory argument separate from an omitted one', () => {
    expect(parseArgs(['a.ipynb', '--working-dir'])).toMatchObject({
      _: ['a.ipynb'],
      workingDir: ''
    });
  });
});

// These paths are legal on Unix, where resolving ".." before following a
// symlink can silently choose a different notebook.
(process.platform === 'win32' ? describe.skip : describe)(
  'resolving file selections',
  () => {
    let cwd: string;
    const at = (name: string) => path.join(cwd, name);
    const choose = (...args: string[]) =>
      SessionConfig.createFromArgs({ ...parseArgs(args), cwd })!;

    beforeAll(() => {
      cwd = fs.realpathSync.native(
        fs.mkdtempSync(path.join(os.tmpdir(), 'session-args-'))
      );
      for (const folder of [
        '.',
        'target',
        'target/deep',
        'deep/sub',
        'deep\\sub',
        '"abc"',
        'abc',
        '-'
      ]) {
        fs.mkdirSync(at(folder), { recursive: true });
        fs.writeFileSync(at(`${folder}/a.ipynb`), '{}');
      }
      fs.symlinkSync(at('target/deep'), at('via'));
      fs.symlinkSync(at('missing'), at('broken'));
      fs.writeFileSync(at('only-here.ipynb'), '{}');
      fs.writeFileSync(at('x y#%41.ipynb'), '{}');
      fs.writeFileSync(at('a.\tipynb'), '{}');
    });

    afterAll(() => fs.rmSync(cwd, { recursive: true }));

    it('preserves file URL escapes and follows links before parent steps', () => {
      const address = pathToFileURL(at('via')).href.replace(
        'file://',
        'FILE://LOCALHOST'
      );
      const chosen = choose(
        `${address}/../a.ipynb`,
        pathToFileURL(at('x y#%41.ipynb')).href
      );
      expect(chosen.workingDirectory).toBe(at('target'));
      expect(chosen.filesToOpen).toEqual([
        at('target/a.ipynb'),
        at('x y#%41.ipynb')
      ]);
    });

    it.each([
      ['via', '../a.ipynb', 'target/deep', 'target/a.ipynb'],
      ['via/..', 'a.ipynb', 'target', 'target/a.ipynb'],
      ['"abc"', 'a.ipynb', '"abc"', '"abc"/a.ipynb'],
      ['-', 'a.ipynb', '-', '-/a.ipynb']
    ])(
      'uses the literal selection --working-dir %s %s',
      (folder, name, resolved, expected) => {
        const config = choose('--working-dir', folder, name);
        expect(config.workingDirectory).toBe(at(resolved));
        expect(config.filesToOpen).toEqual([at(expected)]);
      }
    );

    it('reports ambiguous file URLs verbatim, even when normalization would find a file', () => {
      const base = pathToFileURL(cwd).href;
      const invalid = [
        base.replace('file://', 'file://local%68ost') + '/via/../a.ipynb',
        `${base}/deep%2Fsub/../a.ipynb`,
        `${base}/deep\\sub/../a.ipynb`,
        `${base}/a.ipynb?b`,
        `${base}/a.\tipynb`
      ];
      const config = choose(...invalid);
      expect(config.filesToOpen).toEqual([]);
      expect(config.missing).toEqual(invalid);
    });

    it('does not backtrack to another file when the selected path cannot be followed', () => {
      const paths = [
        'broken/../a.ipynb',
        'via/../only-here.ipynb',
        'gone/a.ipynb'
      ];
      const config = choose('a.ipynb', ...paths);
      expect(config.filesToOpen).toEqual([at('a.ipynb')]);
      expect(config.missing).toEqual(paths.map(name => `${cwd}/${name}`));
    });

    it.each(['gone/..', 'a.ipynb', ''])(
      'refuses to fall back to cwd for an invalid --working-dir=%s',
      folder => {
        const config = choose(`--working-dir=${folder}`, 'a.ipynb');
        expect(config.filesToOpen).toEqual([]);
        expect(config.missing).toEqual([
          folder ? `${cwd}/${folder}` : '--working-dir'
        ]);
      }
    );
  }
);

describe('SessionConfig', () => {
  it('does not guess the folder of a Windows path such as D:name', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'session-drive-'));
    const isWin = process.platform === 'win32';
    const drive = isWin && /^[a-z]:/i.test(directory) ? directory[0] : 'D';
    const fileArg = `${drive.toUpperCase()}:same.ipynb`;
    const folderArg = `${drive.toLowerCase()}:folder`;
    fs.writeFileSync(
      path.join(directory, isWin ? 'same.ipynb' : fileArg),
      '{}'
    );
    fs.mkdirSync(path.join(directory, isWin ? 'folder' : folderArg));
    const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const choose = (args: any) =>
      SessionConfig.createFromArgs({ $0: '', _: [], cwd: directory, ...args });
    try {
      for (const config of [
        choose({ _: [fileArg] }),
        choose({ _: [fileArg], workingDir: directory })
      ]) {
        expect(config?.filesToOpen).toEqual([]);
        expect(config?.missing).toEqual([fileArg]);
      }
      expect(choose({ workingDir: folderArg })?.missing).toEqual([folderArg]);
    } finally {
      Object.defineProperty(process, 'platform', original);
      fs.rmSync(directory, { recursive: true });
    }
  });

  // Other systems do not allow such names.
  (process.platform === 'linux' ? it : it.skip)(
    'opens no other file for a name that is not valid UTF-8',
    () => {
      const directory = fs.realpathSync.native(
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

  it('restores the selected image version after saving a local session', () => {
    const original = SessionConfig.createLocal(
      '/project',
      [],
      'neuroimaging',
      '2026-07-11'
    );
    expect(original.containerConfigName).toBe('neuroimaging');
    const saved = JSON.parse(JSON.stringify(original.serialize()));
    expect(saved.imageVersion).toBe('2026-07-11');

    const restored = new SessionConfig();
    restored.deserialize(saved);
    expect(restored).toMatchObject({
      workingDirectory: '/project',
      isRemote: false,
      imageVersion: '2026-07-11'
    });
  });

  it('restores only existing notebooks from an older, unpinned session with relative paths', () => {
    const folder = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), 'restore-'))
    );
    try {
      const notebook = path.join(folder, 'analysis.ipynb');
      fs.writeFileSync(notebook, '{}');
      fs.mkdirSync(path.join(folder, 'directory'));
      const session = new SessionConfig();
      session.deserialize({
        workingDirectory: folder,
        filesToOpen: ['gone.ipynb', 'analysis.ipynb', 'directory']
      });

      expect(session.filesToOpen).toEqual([notebook]);
      expect(session.imageVersion).toBe('');
      expect(session.serialize()).not.toHaveProperty('imageVersion');
    } finally {
      fs.rmSync(folder, { recursive: true });
    }
  });
});
