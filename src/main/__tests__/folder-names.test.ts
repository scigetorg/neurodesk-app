/** Folder names must reach the engine unchanged, and never the shell. */
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ContainerConfigParser } from '../config/containerConfigParser';
import { EngineType } from '../config/settings';
import { generateLaunchScript } from '../server';

const onUnix = process.platform === 'win32' ? describe.skip : describe;

onUnix('a folder name in the launch script', () => {
  let folder: string;

  beforeEach(() => {
    folder = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), 'names-'))
    );
  });

  afterEach(() => fs.rmSync(folder, { recursive: true, force: true }));

  it('passes shell metacharacters literally to TinyRange, including its build directory', () => {
    const engine = EngineType.TinyRange;
    const name = 'it\'s $HOME $(touch made) `id` "x" \\ $& {port}';
    const storage = path.join(folder, name, 'storage');
    const extra = path.join(folder, name, 'extra');
    for (const dir of [storage, extra]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const log = path.join(folder, 'arguments');
    const tool = path.join(folder, engine);
    fs.writeFileSync(
      tool,
      `#!/bin/bash\nprintf '%s\\n' "$@" >> "$ENGINE_CALLS"\n`,
      { mode: 0o755 }
    );
    const script = generateLaunchScript({
      parser: new ContainerConfigParser(
        path.join(__dirname, '../config/baseContainerConfig.yml'),
        path.join(__dirname, '../../../container_installer/neurodesk.yml'),
        '2024-01-01'
      ),
      engineType: engine,
      port: 8888,
      platform: process.platform,
      cvmfsMode: 'false',
      osVersion: '',
      tinyrangePath: tool,
      storageDirectory: storage,
      additionalDirectory: extra
    });
    const file = path.join(folder, 'launch.sh');
    fs.writeFileSync(file, script);
    const result = spawnSync('/bin/bash', [file], {
      cwd: folder,
      env: { ...process.env, ENGINE_CALLS: log },
      timeout: 20000
    });
    expect(result.status).toBe(0);
    const args = fs.readFileSync(log, 'utf8').split('\n');
    expect(args[args.indexOf('--buildDir') + 1]).toBe(`${storage}/build`);
    expect(args).toContain(`${storage}:/neurodesktop-storage`);
    expect(args).toContain(`${extra}:/data`);
    expect(fs.existsSync(path.join(folder, 'made'))).toBe(false);
  });
});

describe('a batch file', () => {
  it.each([EngineType.Docker, EngineType.Podman, EngineType.TinyRange])(
    'quotes storage and additional folders with spaces on Windows (%s)',
    engine => {
      const script = generateLaunchScript({
        parser: new ContainerConfigParser(
          path.join(__dirname, '../config/baseContainerConfig.yml'),
          path.join(__dirname, '../../../container_installer/neurodesk.yml'),
          '2024-01-01'
        ),
        engineType: engine,
        port: 8888,
        platform: 'win32',
        cvmfsMode: 'false',
        osVersion: '',
        tinyrangePath: 'C:\\Program Files\\tinyrange.exe',
        storageDirectory: 'C:\\Users\\My Name\\neurodesktop-storage',
        additionalDirectory: 'C:\\Users\\My Name\\my data'
      });
      if (engine === EngineType.TinyRange) {
        expect(script).toContain(
          '--buildDir "C://Users//My Name//neurodesktop-storage/build"'
        );
        expect(script).toContain(
          '--mount-rw "C://Users//My Name//neurodesktop-storage":/neurodesktop-storage'
        );
        expect(script).toContain('--mount-rw "C:/Users/My Name/my data":/data');
      } else {
        expect(script).toContain(
          '-v "C://Users//My Name//neurodesktop-storage":/neurodesktop-storage'
        );
        expect(script).toContain('--volume "C:/Users/My Name/my data":/data');
      }
    }
  );
});
