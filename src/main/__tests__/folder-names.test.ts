/** Folder names must reach the engine unchanged, and never the shell. */
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ContainerConfigParser } from '../config/containerConfigParser';
import { EngineType } from '../config/settings';
import { generateLaunchScript, toBatchFile } from '../server';

const onUnix = process.platform === 'win32' ? describe.skip : describe;

onUnix('a folder name in the launch script', () => {
  let folder: string;

  beforeEach(() => {
    folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'names-')));
  });

  afterEach(() => fs.rmSync(folder, { recursive: true, force: true }));

  const names = [
    'plain',
    'a b',
    "it's $HOME",
    '$(touch made)',
    '`id` "x" \\ $&'
  ];

  it.each(
    [
      EngineType.Docker,
      EngineType.Podman,
      EngineType.TinyRange
    ].flatMap(engine => names.map(name => [engine, name] as const))
  )('is kept by %s: %s', (engine, name) => {
    const storage = path.join(folder, name, 'storage');
    const extra = path.join(folder, name, 'extra');
    for (const dir of [storage, extra]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const log = path.join(folder, 'arguments');
    const tool = path.join(folder, engine);
    fs.writeFileSync(
      tool,
      `#!/bin/bash\n[ "$1" = image ] && echo exists\nprintf '%s\\n' "$@" >> '${log}'\n`,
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
    spawnSync('/bin/bash', [file], {
      cwd: folder,
      env: { ...process.env, PATH: `${folder}:${process.env.PATH}` },
      timeout: 20000
    });
    const args = fs.readFileSync(log, 'utf8').split('\n');
    expect(args).toContain(`${storage}:/neurodesktop-storage`);
    expect(args).toContain(`${extra}:/data`);
    expect(fs.existsSync(path.join(folder, 'made'))).toBe(false);
  });
});

describe('a batch file', () => {
  it('holds only ASCII and gets other text from variables', () => {
    const { script, env } = toBatchFile('docker -v "C://Users//Jürgen//日本"');
    expect(script).toBe(
      'docker -v "C://Users//J%SCIGET_TEXT_0%rgen//%SCIGET_TEXT_1%"'
    );
    expect(env).toEqual({ SCIGET_TEXT_0: 'ü', SCIGET_TEXT_1: '日本' });
  });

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
