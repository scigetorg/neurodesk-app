/** Windows must not start a program only because it is in the current folder. */
import { execFileSync, execSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ignoreProgramsInCurrentFolder } from '../utils';

const VARIABLE = 'NoDefaultCurrentDirectoryInExePath';
const platform = Object.getOwnPropertyDescriptor(process, 'platform');
const saved = process.env[VARIABLE];

beforeEach(() => {
  delete process.env[VARIABLE];
});

afterEach(() => {
  Object.defineProperty(process, 'platform', platform);
  delete process.env[VARIABLE];
  if (saved !== undefined) {
    process.env[VARIABLE] = saved;
  }
});

it.each([
  ['win32', '1'],
  ['linux', undefined],
  ['darwin', undefined]
])('sets the variable only on Windows: %s', (name, value) => {
  Object.defineProperty(process, 'platform', { value: name });
  ignoreProgramsInCurrentFolder();
  expect(process.env[VARIABLE]).toBe(value);
});

(process.platform === 'win32' ? it : it.skip)(
  'finds only programs of the PATH on this Windows',
  () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'current-'));
    try {
      fs.writeFileSync(path.join(cwd, 'only-here.cmd'), '@echo found\r\n');
      // Jest has its own copy of the variables, so they are passed on here.
      const run = (name: string, shell?: string) => {
        const options = { cwd, env: process.env, stdio: 'pipe' } as const;
        return String(
          shell
            ? execFileSync(name, [], { ...options, shell })
            : execSync(name, options)
        ).trim();
      };
      expect(run('only-here')).toBe('found');
      expect(run('only-here', 'cmd.exe')).toBe('found');
      ignoreProgramsInCurrentFolder();
      expect(() => run('only-here')).toThrow();
      expect(() => run('only-here', 'cmd.exe')).toThrow();
      expect(run('whoami')).not.toBe('');
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 10 });
    }
  },
  30000
);
