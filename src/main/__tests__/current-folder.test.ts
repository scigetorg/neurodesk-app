/** Windows must not start a program only because it is in the current folder. */
import { execFileSync, execSync, spawnSync } from 'child_process';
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

(process.platform === 'win32' ? it : it.skip)(
  'the command line launcher starts the app next to it',
  () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'launcher-'));
    try {
      const app = path.join(root, 'app folder!');
      const cwd = path.join(root, 'current');
      for (const folder of [app, cwd]) {
        fs.mkdirSync(folder);
        fs.copyFileSync(process.execPath, path.join(folder, 'ScigetApp.exe'));
      }
      const launcher = path.join(app, 'scigetapp.cmd');
      const content = fs
        .readFileSync(
          path.join(__dirname, '../../../dist-resources/win/scigetapp.cmd'),
          'utf8'
        )
        .replace(/\r\n/g, '\n');
      const env: NodeJS.ProcessEnv = {};
      for (const [name, value] of Object.entries(process.env)) {
        env[name.toLowerCase() === 'path' ? 'Path' : name] = value;
      }
      env.Path = `${app};${env.Path}`;
      const script = path.join(root, 'show.js');
      fs.writeFileSync(
        script,
        'console.log(JSON.stringify([process.execPath, ...process.argv.slice(2)])); process.exitCode = 3'
      );
      const calls = [
        // The user may have turned on delayed expansion, which drops a "!".
        ['/v:on', 'scigetapp.cmd'],
        ['/v:on', '"scigetapp.cmd"'],
        ['/v:off', `"${launcher}"`]
      ];
      for (const lineEnd of ['\n', '\r\n']) {
        fs.writeFileSync(launcher, content.replace(/\n/g, lineEnd));
        for (const [option, name] of calls) {
          const line = `"${name} "${script}" "a b" "c & d""`;
          const result = spawnSync(
            'cmd.exe',
            ['/d', option, '/s', '/c', line],
            {
              cwd,
              env,
              encoding: 'utf8',
              windowsVerbatimArguments: true
            }
          );
          const [exe, ...args] = JSON.parse(result.stdout);
          expect(path.basename(path.dirname(exe))).toBe('app folder!');
          expect(args).toEqual(['a b', 'c & d']);
          expect(result.status).toBe(3);
        }
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true, maxRetries: 10 });
    }
  },
  60000
);
