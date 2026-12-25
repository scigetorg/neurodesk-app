import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { toJupyterPath } from '../config/containerMounts';

describe('toJupyterPath', () => {
  const root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), 'mounts-'))
  );
  const at = (...parts: string[]) => path.join(root, ...parts);
  const mounts = [
    { hostDirectory: at('storage'), jupyterFolder: 'neurodesktop-storage' },
    { hostDirectory: at('data'), jupyterFolder: 'data' }
  ];

  beforeAll(() => {
    for (const folder of ['storage/..sub', 'data/deep', 'data-2', 'other']) {
      fs.mkdirSync(at(folder), { recursive: true });
      fs.writeFileSync(at(folder, 'a.ipynb'), '{}');
    }
    fs.symlinkSync(at('other'), at('storage/out'));
    fs.symlinkSync(at('data/deep'), at('in'));
  });

  afterAll(() => fs.rmSync(root, { recursive: true }));

  it.each([
    ['storage/..sub/a.ipynb', 'neurodesktop-storage/..sub/a.ipynb'],
    ['data/deep/a.ipynb', 'data/deep/a.ipynb'],
    ['data', 'data'],
    // Links count by where they lead.
    ['in/a.ipynb', 'data/deep/a.ipynb'],
    ['storage/out/a.ipynb', undefined],
    ['other/a.ipynb', undefined],
    ['data-2/a.ipynb', undefined],
    ['data/missing.ipynb', undefined]
  ])('maps %s to %s', (file, expected) => {
    expect(toJupyterPath(at(file), mounts)).toBe(expected);
  });

  it('skips a mount that does not exist yet', () => {
    const missing = { hostDirectory: at('missing'), jupyterFolder: 'missing' };
    expect(toJupyterPath(at('data/deep'), [missing, ...mounts])).toBe(
      'data/deep'
    );
  });

  it.each([
    ['c:\\data\\sub folder\\a.ipynb', 'data/sub folder/a.ipynb'],
    // Folders can differ by case only.
    ['C:\\Data\\sub folder\\a.ipynb', undefined],
    ['D:\\data\\a.ipynb', undefined],
    ['C:\\a.ipynb', undefined]
  ])('maps the Windows path %s to %s', (file, expected) => {
    expect(
      toJupyterPath(
        file,
        [{ hostDirectory: 'C:/data', jupyterFolder: 'data' }],
        path.win32,
        value => path.win32.normalize(value)
      )
    ).toBe(expected);
  });
});
