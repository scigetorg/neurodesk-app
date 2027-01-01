import { execFileSync } from 'child_process';
import * as path from 'path';
import { ContainerConfigParser } from '../config/containerConfigParser';
import { EngineType } from '../config/settings';
import { generateLaunchScript, ILaunchScriptParams } from '../server';

const platforms = ['linux', 'darwin', 'win32'];
const engines = [EngineType.Docker, EngineType.Podman, EngineType.TinyRange];
const matrix = platforms.flatMap(platform =>
  engines.map(engineType => ({ platform, engineType }))
);
const tag = '2024-01-01';
const image = `docker.io/vnmd/neurodesktop:${tag}`;

function launch(options: Partial<ILaunchScriptParams>) {
  return generateLaunchScript({
    parser: new ContainerConfigParser(
      path.join(__dirname, '../config/baseContainerConfig.yml'),
      path.join(__dirname, '../../../container_installer/neurodesk.yml'),
      tag
    ),
    engineType: EngineType.Docker,
    port: 9999,
    tokenDirectory: '/tmp/sciget_appX',
    platform: 'linux',
    cvmfsMode: 'false',
    osVersion: options.platform === 'linux' ? '2404' : '',
    tinyrangePath: '/usr/local/bin/tinyrange',
    storageDirectory:
      options.platform === 'win32'
        ? 'C:\\neurodesktop-storage'
        : '/home/tester/neurodesktop-storage',
    ...options
  });
}

const hasBash = (() => {
  try {
    execFileSync('bash', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

describe.each(matrix)('$platform / $engineType', ({ platform, engineType }) => {
  const tiny = engineType === EngineType.TinyRange;
  const windows = platform === 'win32';
  const podman = engineType === EngineType.Podman;

  // The script can launch from an existing image or after a pull. A flag
  // present only in one branch, or only in the chown command, is insufficient.
  let commands: string[];
  beforeAll(() => {
    const script = launch({
      platform,
      engineType,
      additionalDirectory: '/scratch'
    });
    commands = script
      .split('\n')
      .filter(line =>
        tiny
          ? line.includes(' login ')
          : line.includes(`${engineType} run -`) &&
            !line.includes('--entrypoint chown')
      );
    expect(commands.length).toBeGreaterThan(0);
  });

  it('passes the run flags and image in the positions required by the engine', () => {
    for (const command of commands) {
      const parts = command.split(image);
      expect(parts).toHaveLength(2);
      const [beforeImage, afterImage] = parts;
      if (tiny) {
        expect(beforeImage).toContain('login --buildDir ');
        expect(beforeImage).toMatch(/--oci $/);
        expect(afterImage).toContain('--forward 9999 ');
        expect(afterImage).toContain('-m //lib/qemu:user');
        expect(afterImage).toContain('--mount-rw "/scratch":/data');
        expect(afterImage).toContain(
          '--volume neurodeskHome,20480,/home,persist'
        );
        expect(afterImage).toContain('--auto-scale');
        expect(afterImage).toContain(
          '--mount /tmp/sciget_appX:/run/sciget-token'
        );
        expect(afterImage).toContain(
          '-E "read JUPYTER_TOKEN < /run/sciget-token/token; export JUPYTER_TOKEN;'
        );
        expect(afterImage).toContain(
          '--FileContentsManager.delete_to_trash=False"'
        );
        expect(command).not.toMatch(/--tmpfs|--add-host|OLLAMA_HOST/);
      } else {
        // Docker and Podman pass everything after the image to start.sh.
        expect(afterImage).toMatch(/^ start\.sh jupyter lab /);
        expect(afterImage).not.toMatch(
          / (?:-[evp]|--(?:name|mount|volume|add-host|network|privileged|shm-size|cgroups|user|mac-address|security-opt|tmpfs|label))(?=[ =])/
        );
        expect(beforeImage).toContain('-d --rm ');
        expect(beforeImage).toContain('--shm-size=1gb ');
        expect(beforeImage).toContain('--privileged ');
        expect(beforeImage).toContain('--user=root ');
        expect(beforeImage).toContain('-p 127.0.0.1:9999:8888 ');
        expect(beforeImage).toContain('--volume "/scratch":/data ');
        expect(beforeImage).toContain('-e JUPYTER_TOKEN ');
        expect(beforeImage).toContain(
          '-e OLLAMA_HOST="http://host.docker.internal:11434"'
        );
        expect(beforeImage).toContain(
          windows
            ? '--add-host=host.docker.internal:!HOST_GATEWAY_IP!'
            : '--add-host=host.docker.internal:${HOST_GATEWAY_IP}'
        );
        if (podman) {
          expect(beforeImage).toContain('--cgroups=disabled ');
          expect(beforeImage).toContain('-v neurodesk-home:/home/jovyan ');
          expect(beforeImage).toContain(
            '--tmpfs /etc/munge:mode=0700,notmpcopyup '
          );
        } else {
          expect(beforeImage).toContain(
            '--mount source=neurodesk-home,target=/home/jovyan '
          );
          expect(beforeImage).toContain('--tmpfs /etc/munge:mode=0700 ');
          if (platform === 'linux')
            expect(beforeImage).toContain('--security-opt apparmor=scigetapp ');
        }
      }
    }
  });

  it('starts Jupyter on the port reachable through the engine without a token in argv', () => {
    for (const command of commands) {
      expect(command).not.toContain('--ServerApp.token');
      expect(command).toContain("start.sh jupyter lab --ServerApp.password=''");
      expect(command).toContain('--no-browser');
      expect(command).toContain('--expose-app-in-browser');
      expect(command).toContain(
        tiny ? '--ServerApp.port=9999' : '--ServerApp.port=8888'
      );
      expect(command).toContain('--LabApp.quit_button=False');
      expect(command).toContain(
        '--NotebookIntelligence.github_access_token=remember'
      );
    }
  });

  it('sets each shared environment variable exactly once with the desktop user IDs', () => {
    for (const command of commands) {
      // A stale second -e can silently override the intended value.
      const env = command.match(/-e [A-Z_]+=\S+/g) || [];
      for (const setting of [
        `NEURODESKTOP_VERSION=${tag}`,
        'CVMFS_DISABLE=false',
        'GRANT_SUDO=yes',
        'NEURODESKTOP_CVMFS_STARTUP_MODE=eager',
        'NEURODESK_STORAGE_MOUNT=neurodesktop-storage'
      ]) {
        const key = setting.split('=')[0];
        expect(env.filter(arg => arg.startsWith(`-e ${key}=`))).toEqual([
          `-e ${setting}`
        ]);
      }
      if (!windows) {
        expect(command).toContain('-e NB_UID="$(id -u)" -e NB_GID="$(id -g)"');
      } else if (tiny) {
        expect(command).not.toMatch(/NB_UID|NB_GID/);
      } else {
        expect(command).toContain('-e NB_UID=1000 -e NB_GID=1000');
      }
    }
  });

  it.each(['', '/project with spaces'])(
    'resolves the templates and produces valid shell syntax with directory "%s"',
    additionalDirectory => {
      const script = launch({
        platform,
        engineType,
        additionalDirectory,
        cvmfsMode: 'true',
        ...(additionalDirectory ? {} : { storageDirectory: undefined })
      });
      // Exclude Go's {{.Field}} formatting and shell ${VAR} expansions.
      const templates = script.replace(/\{\{[^}]*\}\}/g, '');
      expect(templates).not.toMatch(
        /(?<!\$)\{\w[\w.]*\}|undefined|NaN|\[object Object\]/
      );
      expect(script).toContain('-e CVMFS_DISABLE=true ');
      if (additionalDirectory) {
        expect(script).toContain('"/project with spaces":/data');
      } else {
        expect(script).not.toContain(':/data');
      }

      if (windows) {
        expect(script).not.toMatch(/\$\(|&>|\[\[/);
        const expansion = script.search(/![A-Z_]+!/);
        if (expansion >= 0) {
          expect(script.slice(0, expansion)).toMatch(
            /setlocal enabledelayedexpansion/i
          );
        }
      } else if (hasBash) {
        execFileSync('bash', ['-n'], { input: script });
      }
    }
  );
});

describe('shared hosts', () => {
  it.each(matrix.filter(row => row.engineType !== EngineType.TinyRange))(
    '$platform / $engineType avoids the legacy MAC and leaves IP assignment to the engine',
    options => {
      const script = launch({ ...options, sharedHost: true });
      expect(script).toMatch(
        /(--mac-address=|bridge:mac=)([0-9a-f]{2}:){5}[0-9a-f]{2}/
      );
      expect(script).not.toContain('88:75:56:ef:3e:d6');
      expect(script).not.toMatch(/bridge:ip=/);
    }
  );
});

it.each(engines)(
  'keeps a complete %s launch command when overriding the server arguments',
  engineType => {
    const script = launch({ engineType, overrideDefaultServerArgs: true });
    expect(script).not.toMatch(
      /start\.sh|--ServerApp\.|--FileContentsManager\.| -E "/
    );
    expect(script).toContain(
      engineType === EngineType.TinyRange ? `--oci ${image}` : `${image})`
    );
    if (hasBash) execFileSync('bash', ['-n'], { input: script });
  }
);
