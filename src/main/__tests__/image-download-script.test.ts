/* eslint-env es2017 */
import { execFileSync, spawn } from 'child_process';
import { ContainerConfigParser } from '../config/containerConfigParser';
import { EngineType } from '../config/settings';
import * as fs from 'fs';
import { generateLaunchScript, JupyterServer, toBatchFile } from '../server';
import * as os from 'os';
import * as path from 'path';

const isWin = process.platform === 'win32';
// Longer than the stop assertions, but finite if a regression leaves a child running.
const pause = 'setTimeout(() => process.exit(2), 30000)';

async function waitUntil(condition: () => boolean, description: string) {
  const deadline = Date.now() + 8000;
  while (!condition()) {
    if (Date.now() >= deadline)
      throw new Error(`Timed out waiting for ${description}`);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

function hasExited(pid: number) {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error.code === 'ESRCH';
  }
}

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
} else if (args[0] === 'ps' && mode === 'slow run') {
  console.log('test-container');
} else if (args[0] === 'rm' && mode === 'slow run') {
  record('container removed');
} else if (args[0] === 'run' && args.includes('-d')) {
  record('run started ' + process.pid);
  record('arguments ' + JSON.stringify(args));
  if (mode === 'slow run') {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
  }
  record('container started');
  console.log('test-container');
} else if (args[0] === 'image' && (mode === 'slow run' || mode === 'cached')) {
  console.log('exists');
} else if (args[0] === 'image') {
  process.exit(1);
}
process.exit(0);
`;

describe('stopping a launch', () => {
  it('also ends what the script started', async () => {
    const script = spawn(
      process.execPath,
      [
        '-e',
        `const child = require('child_process').spawn(process.execPath, ['-e', '${pause}'], { stdio: 'ignore' });
         console.log(child.pid); ${pause}`
      ],
      { detached: !isWin }
    );
    const pid = await new Promise<number>(resolve =>
      script.stdout.once('data', data => resolve(Number(data)))
    );
    expect(hasExited(pid)).toBe(false);

    const server = Object.create(JupyterServer.prototype);
    server._info = { engine: EngineType.TinyRange };
    server._nbServer = script;
    await server.stop();
    await waitUntil(() => hasExited(pid), 'the script’s child process to exit');
  }, 15000);
});

describe('stopping when the app is killed', () => {
  it('still removes the container once the script has ended', () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'app-killed-'));
    const removal = path.join(directory, 'removal');
    const engine = path.join(directory, 'engine.js');
    // Not a child of this process, which cannot notice its end while it is
    // blocked below.
    const pid = Number(
      isWin
        ? spawn(process.execPath, ['-e', pause]).pid
        : execFileSync('bash', [
            '-c',
            `set -m; "${process.execPath}" -e "${pause}" >/dev/null 2>&1 & echo $!`
          ])
    );
    // Two containers with the same name. The other one belongs to an app that
    // was started in the meantime.
    fs.writeFileSync(
      engine,
      `const args = process.argv.slice(2).join(' ');
       if (args === 'ps -aq --filter label=this-launch') console.log('mine');
       if (args === 'ps -aq --filter name=test-container') console.log('mine\\nother');
       if (args.startsWith('rm ')) {
         let state = 'after the script';
         try { process.kill(${pid}, 0); state = 'during the script'; } catch {}
         require('fs').writeFileSync(${JSON.stringify(
           removal
         )}, args + ' ' + state);
       }`
    );
    const server = Object.create(JupyterServer.prototype);
    server._info = {
      engine: `node "${engine}"`,
      containerName: 'test-container'
    };
    server._launch = { label: 'this-launch' };
    server._nbServer = { pid };
    server.stop().catch(() => undefined);
    // From here on, the app does nothing any more.
    const block = new Int32Array(new SharedArrayBuffer(4));
    for (let i = 0; i < 100 && !fs.existsSync(removal); i++) {
      Atomics.wait(block, 0, 0, 100);
    }
    Atomics.wait(block, 0, 0, 100);
    try {
      expect(fs.readFileSync(removal, 'utf8')).toBe(
        'rm -f mine after the script'
      );
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  }, 15000);
});

describe('removing the container', () => {
  it.each([
    ['cannot list it', 'ps', 'may still be running. engine is gone'],
    ['cannot remove it', 'rm', 'may still be running. engine is gone'],
    ['has none', 'none', undefined]
  ])(
    'reports when the engine %s',
    async (_what, failing, message) => {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'removal-'));
      const engine = path.join(directory, 'engine.js');
      fs.writeFileSync(
        engine,
        `if (process.argv[2] === '${failing}') {
           console.error('engine is gone');
           process.exit(1);
         }
         if (process.argv[2] === 'rm' && '${failing}' === 'none') {
           require('fs').writeFileSync(require('path').join(__dirname, 'unexpected-rm'), 'called');
         }
         if (process.argv[2] === 'ps' && '${failing}' === 'rm') console.log('mine');`
      );
      const server = Object.create(JupyterServer.prototype);
      server._info = { engine: `node "${engine}"`, containerName: 'test' };
      server._launch = { label: 'this-launch' };
      // A script that has just ended, so that taskkill fails. No system gives
      // out this process ID.
      server._nbServer = { pid: 2 ** 22 + 1 };
      setTimeout(() => (server._nbServer.exitCode = 0), 200);
      try {
        if (message) {
          await expect(server.stop()).rejects.toThrow(message);
        } else {
          await server.stop();
          expect(server.stopped).toBe(true);
          expect(fs.existsSync(path.join(directory, 'unexpected-rm'))).toBe(
            false
          );
        }
      } finally {
        fs.rmSync(directory, { recursive: true });
      }
    },
    15000
  );
});

(isWin ? describe.skip : describe)(
  'stopping after the script has ended',
  () => {
    it.each([
      ['also ends what it left behind', ''],
      ['ends what does not react', "process.on('SIGTERM', () => {});"]
    ])(
      '%s',
      async (_what, setup) => {
        const child = `${setup} process.send(process.pid); ${pause}`;
        const script = spawn(
          process.execPath,
          [
            '-e',
            `const child = require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(
              child
            )}], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
            child.once('message', pid => {
              console.log(pid);
              child.disconnect();
              child.unref();
            });`
          ],
          { detached: true }
        );
        let output = '';
        script.stdout.on('data', data => (output += data));
        await new Promise(resolve => script.once('close', resolve));
        const pid = Number(output);
        expect(pid).toBeGreaterThan(0);
        expect(hasExited(pid)).toBe(false);
        const server = Object.create(JupyterServer.prototype);
        server._info = { engine: 'true', containerName: 'test-container' };
        server._nbServer = script;
        await server.stop();
        expect(server.stopped).toBe(true);
        expect(hasExited(pid)).toBe(true);
      },
      15000
    );
  }
);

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
        '#!/bin/bash\n[ "$1" = --foreground ] && shift\nshift\n"$@" & p=$!\n(sleep 1; kill $p) &>/dev/null &\nwait $p\n',
        { mode: 0o755 }
      );
    }
  });

  afterEach(() => {
    fs.rmSync(directory, { recursive: true, force: true, maxRetries: 5 });
  });

  const calls = () => fs.readFileSync(callsFile, 'utf8');

  // Both the launch script and stop() must find the same stand-in via PATH.
  function engineEnv(mode: string) {
    const pathKey =
      Object.keys(process.env).find(key => /^path$/i.test(key)) || 'PATH';
    return {
      [pathKey]: directory + path.delimiter + process.env[pathKey],
      NODE_OPTIONS: `--require "${path
        .join(directory, 'engine.js')
        .replace(/\\/g, '/')}"`,
      ENGINE_CALLS: callsFile,
      ENGINE_MODE: mode
    };
  }

  function run(
    mode: string,
    storageDirectory = directory,
    additionalDirectory = '',
    engineType = EngineType.Docker
  ) {
    const script = path.join(directory, isWin ? 'launch.bat' : 'launch.sh');
    const launch = generateLaunchScript({
      parser: new ContainerConfigParser(
        path.join(__dirname, '../config/baseContainerConfig.yml'),
        path.join(__dirname, '../../../container_installer/neurodesk.yml'),
        '2026-09-23'
      ),
      platform: process.platform,
      engineType,
      cvmfsMode: 'false',
      storageDirectory,
      additionalDirectory,
      osVersion: '2404',
      tinyrangePath: '',
      port: 18888
    });
    const file = isWin ? toBatchFile(launch) : { script: launch, env: {} };
    fs.writeFileSync(script, file.script, { mode: 0o755 });
    const child = spawn(
      isWin ? 'cmd.exe' : '/bin/bash',
      isWin ? ['/d', '/c', 'launch.bat'] : [script],
      {
        cwd: directory,
        detached: !isWin,
        env: {
          ...process.env,
          ...engineEnv(mode),
          ...file.env
        }
      }
    );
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
      await waitUntil(
        () => calls().includes('pull started'),
        'the image pull to start'
      );
      const pid = Number(/pull started (\d+)/.exec(calls())![1]);
      child.kill();
      await exited;
      await waitUntil(() => hasExited(pid), 'the image pull process to exit');
      expect(calls()).not.toContain('container started');
    },
    30000
  );

  it.each(isWin ? ['docker'] : ['docker', 'podman'])(
    'passes on folders with unusual names exactly (%s)',
    async engine => {
      if (engine === 'podman') {
        fs.symlinkSync(process.execPath, path.join(directory, 'podman'));
      }
      const name = `é ß 日本 %ü% a b'c$HOME & (1) %PATH% {port} $& !x! ^y${
        isWin ? '' : '"\\`id` $(touch made)'
      }`;
      const [storage, additional] = ['storage ', 'extra '].map(folder =>
        path.join(directory, folder + name)
      );
      const { code } = await run(
        'cached',
        storage,
        additional,
        engine as EngineType
      ).exited;
      expect(code).toBe(0);
      expect(fs.existsSync(path.join(directory, 'made'))).toBe(false);
      expect(calls()).not.toContain('pull started');
      const args = JSON.parse(/^arguments (.*)$/m.exec(calls())![1]);
      expect(args).toContain(
        `${storage.replace(isWin ? /\\/g : /$^/, '//')}:/neurodesktop-storage`
      );
      expect(args).toContain(
        `${additional.replace(isWin ? /\\/g : /$^/, '/')}:/data`
      );
    },
    30000
  );

  it('starts no container after stop() has removed it', async () => {
    if (!isWin) {
      // The real one, as it can leave the process group of the script.
      fs.rmSync(path.join(directory, 'timeout'));
    }
    const { child, exited } = run('slow run');
    await waitUntil(
      () => calls().includes('arguments'),
      'the desktop launch to begin'
    );
    const pid = Number(/run started (\d+)/.exec(calls())![1]);
    const server = Object.create(JupyterServer.prototype);
    server._info = {
      engine: EngineType.Docker,
      containerName: 'test-container',
      serverEnvVars: engineEnv('slow run')
    };
    server._launch = { label: 'this-launch' };
    server._nbServer = child;
    await server.stop();
    await exited;
    await waitUntil(() => hasExited(pid), 'the desktop launch process to exit');
    expect(calls()).toMatch(/container removed\s*$/);
    expect(calls()).not.toContain('container started');
  }, 30000);
});
