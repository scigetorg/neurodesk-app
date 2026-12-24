import { spawn } from 'child_process';
import { ContainerConfigParser } from '../config/containerConfigParser';
import { EngineType } from '../config/settings';
import * as fs from 'fs';
import { generateLaunchScript, JupyterServer } from '../server';
import * as os from 'os';
import * as path from 'path';

const isWin = process.platform === 'win32';

// Runs inside a copy of Node named "docker", which works on every platform.
const ENGINE = `
const fs = require('fs');
const args = process.argv.slice(1).map((a, i) => i ? a : require('path').basename(a));
const record = line => fs.appendFileSync(process.env.ENGINE_CALLS, line + '\\n');
const mode = process.env.ENGINE_MODE;
if (args[0] === 'pull') {
  record('pull started ' + process.pid);
  console.log('c606c8e8b92d: Pulling fs layer');
  if (process.stdout.isTTY) console.log('c606c8e8b92d: Downloading [=>  ]  1MB/2MB');
  if (mode === 'fail') {
    console.error('Error: no such host');
    process.exit(1);
  }
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, mode === 'hang' ? 60000 : 2500);
  record('pull finished');
} else if (args[0] === 'version' && mode === 'stopped') {
  console.error('Cannot connect to the Docker daemon');
  process.exit(1);
} else if (args[0] === 'run' && args.includes('-d')) {
  record('container started');
  console.log('test-container');
} else if (args[0] === 'image') {
  process.exit(1);
}
process.exit(0);
`;

describe('stopping a failed launch', () => {
  // Elsewhere the script itself ends the download when it is stopped.
  (isWin ? it : it.skip)('also ends what the script started', async () => {
    const pause = 'setInterval(() => {}, 1000)';
    const script = spawn(process.execPath, [
      '-e',
      `const child = require('child_process').spawn(process.execPath, ['-e', '${pause}'], { stdio: 'ignore' });
         console.log(child.pid); ${pause}`
    ]);
    const pid = await new Promise<number>(resolve =>
      script.stdout.once('data', data => resolve(Number(data)))
    );
    const isRunning = () => {
      try {
        return process.kill(pid, 0);
      } catch {
        return false;
      }
    };
    expect(isRunning()).toBe(true);

    const server = Object.create(JupyterServer.prototype);
    server._info = { engine: EngineType.Docker };
    server._nbServer = script;
    server._serverStartFailed();
    for (let i = 0; i < 50 && isRunning(); i++) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    expect(isRunning()).toBe(false);
  });
});

describe('launch script when the image is not on the machine', () => {
  let directory: string;
  let callsFile: string;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'image-download-'));
    callsFile = path.join(directory, 'calls');
    fs.writeFileSync(callsFile, '');
    fs.writeFileSync(path.join(directory, 'engine.js'), ENGINE);
    if (isWin) {
      fs.copyFileSync(process.execPath, path.join(directory, 'docker.exe'));
    } else {
      fs.symlinkSync(process.execPath, path.join(directory, 'docker'));
      // Every time limit in the script expires after one second.
      fs.writeFileSync(
        path.join(directory, 'timeout'),
        '#!/bin/bash\nshift\n"$@" & p=$!\n(sleep 1; kill $p) &>/dev/null &\nwait $p\n',
        { mode: 0o755 }
      );
    }
  });

  afterEach(() => {
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
  });

  const calls = () => fs.readFileSync(callsFile, 'utf8');

  function run(mode: string) {
    const script = path.join(directory, isWin ? 'launch.bat' : 'launch.sh');
    fs.writeFileSync(
      script,
      generateLaunchScript({
        parser: new ContainerConfigParser(
          path.join(__dirname, '../config/baseContainerConfig.yml'),
          path.join(__dirname, '../../../container_installer/neurodesk.yml'),
          '2026-09-23'
        ),
        platform: process.platform,
        engineType: EngineType.Docker,
        cvmfsMode: 'false',
        storageDirectory: directory,
        osVersion: '2404',
        tinyrangePath: '',
        port: 18888,
        token: 'test-token'
      }),
      { mode: 0o755 }
    );
    const pathKey =
      Object.keys(process.env).find(key => /^path$/i.test(key)) || 'PATH';
    const child = spawn(script, [], {
      shell: isWin ? 'cmd.exe' : '/bin/bash',
      env: {
        ...process.env,
        [pathKey]: directory + path.delimiter + process.env[pathKey],
        NODE_OPTIONS: `--require "${path
          .join(directory, 'engine.js')
          .replace(/\\/g, '/')}"`,
        ENGINE_CALLS: callsFile,
        ENGINE_MODE: mode
      }
    });
    let output = '';
    child.stdout.on('data', data => (output += data));
    child.stderr.on('data', data => (output += data));
    const exited = new Promise<{ code: number | null; output: string }>(
      resolve => child.on('close', code => resolve({ code, output }))
    );
    return { child, exited };
  }

  it('waits for the whole download, then starts the container', async () => {
    const { output } = await run('slow').exited;
    expect(calls()).toMatch(/pull finished\n[^]*container started/);
    expect(output).toMatch(
      /^\[neurodesk-app\] Image download started\s*$[^]*c606c8e8b92d[^]*^\[neurodesk-app\] Image download finished\s*$/m
    );
    if (!isWin) {
      expect(output).toContain('1MB/2MB');
    }
  }, 30000);

  it('stops with the reason when the download fails', async () => {
    const { code, output } = await run('fail').exited;
    expect(code).not.toBe(0);
    expect(output).toContain('no such host');
    expect(calls()).not.toContain('container started');
  }, 30000);

  it('does not call it a failed download when the engine is stopped', async () => {
    const { code, output } = await run('stopped').exited;
    expect(code).not.toBe(0);
    expect(output).toContain('Cannot connect to the Docker daemon');
    expect(output).not.toMatch(/^\[neurodesk-app\] Image download started/m);
    expect(calls()).toBe('');
  }, 30000);

  (isWin ? it.skip : it)(
    'ends the download when the script is stopped',
    async () => {
      const { child, exited } = run('hang');
      while (!calls().includes('pull started')) {
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      const pid = Number(/pull started (\d+)/.exec(calls())![1]);
      child.kill();
      await exited;
      await new Promise(resolve => setTimeout(resolve, 1000));
      expect(() => process.kill(pid, 0)).toThrow();
      expect(calls()).not.toContain('container started');
    },
    30000
  );
});
