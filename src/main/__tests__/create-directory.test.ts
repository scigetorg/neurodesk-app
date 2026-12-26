import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createDirectory } from '../utils';

describe('a new folder', () => {
  let parent: string;

  beforeEach(() => {
    parent = fs.mkdtempSync(path.join(os.tmpdir(), 'create-directory-'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(parent, { recursive: true });
  });

  it('needs nothing from a parent that exists, such as a drive', () => {
    // Windows refuses to create a drive, also with "recursive".
    const realFs = jest.requireActual('fs');
    const mkdir = realFs.mkdirSync;
    jest
      .spyOn(realFs, 'mkdirSync')
      .mockImplementation((folder: any, options: any) => {
        if (path.resolve(folder) === path.resolve(parent)) {
          throw Object.assign(new Error('EPERM'), { code: 'EPERM' });
        }
        return mkdir(folder, options);
      });
    createDirectory(path.join(parent, 'new'));
    expect(fs.readdirSync(parent)).toEqual(['new']);
  });

  it('is made with the folders above it', () => {
    createDirectory(path.join(parent, 'one', 'two'));
    expect(fs.existsSync(path.join(parent, 'one', 'two'))).toBe(true);
  });

  (process.platform === 'win32' ? it : it.skip)(
    'can be directly on a drive, like the default storage folder',
    () => {
      const folder = `${path.parse(parent).root}sciget-test-${process.pid}`;
      createDirectory(folder);
      try {
        expect(fs.statSync(folder).isDirectory()).toBe(true);
        createDirectory(folder);
      } finally {
        fs.rmdirSync(folder);
      }
    }
  );
});
