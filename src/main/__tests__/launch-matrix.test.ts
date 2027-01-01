import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ContainerConfigParser } from '../config/containerConfigParser';
import { EngineType } from '../config/settings';
import { generateLaunchScript, ILaunchScriptParams } from '../server';

const image = 'docker.io/vnmd/neurodesktop:chosen';
const name = 'neurodeskapp-4321';
const describeUnix = process.platform === 'win32' ? describe.skip : describe;

describeUnix('running a generated launch script', () => {
  let directory: string;
  let callsFile: string;

  beforeEach(() => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'launch-matrix-'));
    callsFile = path.join(directory, 'calls');
    fs.writeFileSync(callsFile, '');
    const tool = (name: string, contents: string) =>
      fs.writeFileSync(path.join(directory, name), contents, { mode: 0o755 });

    // Record argv after shell expansion, including the distinction between
    // the throwaway permissions command and the actual desktop.
    const recorder = `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.ENGINE_CALLS, JSON.stringify(args) + '\\n');
if (args[0] === '--version') console.log('podman version ' + process.env.PODMAN_VERSION);
if (args[0] === 'image' && args[1] === 'inspect') console.log('exists');
if (args[0] === 'volume' && args[1] === 'exists') process.exit(1);
if (args[0] === 'run' && args.includes('chown')) process.exit(1);
if (args[0] === 'run' && args.includes('-d')) {
  if (process.env.RUN_EXIT) process.exit(Number(process.env.RUN_EXIT));
  console.log('test-container');
}
`;
    // The Linux script uses GNU timeout, which macOS lacks. This fake
    // engine already controls timeouts via RUN_EXIT.
    tool(
      'timeout',
      '#!/bin/sh\n[ "$1" = --foreground ] && shift\nshift\nexec "$@"\n'
    );
    tool('docker', recorder);
    tool('podman', recorder);
    tool('ip', '#!/bin/sh\necho "default via 10.88.0.1 dev eth0"\n');
    tool('route', '#!/bin/sh\necho "gateway: 192.168.1.1"\n');
  });

  afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));

  function run(
    options: Partial<ILaunchScriptParams>,
    env: Record<string, string> = {}
  ) {
    const script = generateLaunchScript({
      parser: new ContainerConfigParser(
        path.join(__dirname, '../config/baseContainerConfig.yml'),
        path.join(__dirname, '../../../container_installer/neurodesk.yml'),
        'chosen'
      ),
      platform: 'linux',
      engineType: EngineType.Docker,
      cvmfsMode: 'false',
      storageDirectory: '/data/storage',
      containerName: name,
      osVersion: '2404',
      tinyrangePath: '',
      port: 18888,
      ...options
    });
    const result = spawnSync('bash', ['-c', script], {
      env: {
        ...process.env,
        PATH: `${directory}${path.delimiter}${process.env.PATH}`,
        ENGINE_CALLS: callsFile,
        ...env
      },
      encoding: 'utf8',
      timeout: 10000
    });
    if (result.error) throw result.error;
    const calls: string[][] = fs
      .readFileSync(callsFile, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map(line => JSON.parse(line));
    return { ...result, calls };
  }

  it.each([
    ['linux', EngineType.Docker, '', 'host-gateway'],
    ['darwin', EngineType.Docker, '', 'host-gateway'],
    ['linux', EngineType.Podman, '4.0.3', '10.88.0.1'],
    ['linux', EngineType.Podman, '4.1.0', 'host-gateway'],
    ['linux', EngineType.Podman, '5.0.0', 'host-gateway'],
    ['darwin', EngineType.Podman, '5.0.0', '192.168.1.1']
  ] as const)(
    '%s / %s %s passes the usable gateway to the desktop',
    (platform, engineType, version, gateway) => {
      const { status, calls } = run(
        { platform, engineType },
        { PODMAN_VERSION: version }
      );
      expect(status).toBe(0);
      const desktop = calls.find(
        args => args[0] === 'run' && args.includes('-d')
      );
      expect(desktop).toContain(`--add-host=host.docker.internal:${gateway}`);
      expect(desktop).toContain(
        'OLLAMA_HOST=http://host.docker.internal:11434'
      );
    }
  );

  it('prepares the missing Podman volume and starts exactly once even if the ownership fix fails', () => {
    const additionalDirectory = path.join(directory, 'mounted project');
    fs.mkdirSync(additionalDirectory);
    const { status, calls } = run(
      {
        engineType: EngineType.Podman,
        additionalDirectory,
        isNfsAdditionalDirectory: true,
        cvmfsMode: 'true'
      },
      { PODMAN_VERSION: '5.0.0' }
    );
    expect(status).toBe(0);
    expect(calls).toContainEqual([
      'image',
      'inspect',
      image,
      '--format=exists'
    ]);
    expect(calls).toContainEqual(['rm', '-f', name]);
    const actions = calls.filter(args =>
      ['volume', 'run', 'logs'].includes(args[0])
    );
    expect(actions).toEqual([
      ['volume', 'exists', 'neurodesk-home'],
      ['volume', 'create', 'neurodesk-home'],
      [
        'run',
        '--rm',
        '--entrypoint',
        'chown',
        '-v',
        'neurodesk-home:/home/jovyan',
        image,
        '-R',
        `${process.getuid()}:100`,
        '/home/jovyan'
      ],
      expect.arrayContaining([
        'run',
        '-d',
        `${additionalDirectory}:/data`,
        'CVMFS_DISABLE=true',
        image
      ]),
      ['logs', '-f', name]
    ]);
    const args = actions[3];
    expect(args[args.indexOf('--name') + 1]).toBe(name);
    expect(args[args.indexOf('--volume') + 1]).toBe(
      `${additionalDirectory}:/data`
    );
    expect(args[args.indexOf(image) + 1]).toBe('start.sh');
  });

  it('refuses a stale NFS mount before touching any container', () => {
    const { status, stderr, calls } = run({
      additionalDirectory: path.join(directory, 'missing mount'),
      isNfsAdditionalDirectory: true
    });
    expect(status).toBe(1);
    expect(stderr).toContain('NFS mount may be stale');
    expect(calls).toEqual([]);
  });

  it.each([
    ['124', 'timed out after 300s'],
    ['125', 'run exited with code 125']
  ])(
    'reports a failed run and propagates exit code %s without following logs',
    (exit, message) => {
      const { status, stderr, calls } = run({}, { RUN_EXIT: exit });
      expect(status).toBe(Number(exit));
      expect(stderr).toContain(message);
      expect(calls).not.toContainEqual(['logs', '-f', name]);
      if (exit === '125') expect(calls).toContainEqual(['logs', name]);
    }
  );
});
