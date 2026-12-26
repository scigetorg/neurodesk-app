import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const actualHomedir = jest.requireActual<typeof import('os')>('os').homedir;
jest.mock('os', () => {
  const actual = jest.requireActual<typeof import('os')>('os');
  return {
    ...actual,
    homedir: jest.fn(() => actual.homedir())
  };
});
import { ContainerConfigParser } from '../config/containerConfigParser';
import { EngineType } from '../config/settings';
import {
  getDefaultStorageDirectory as getStorageDirectory,
  readDefaultStorageMount
} from '../config/storageMount';
import {
  buildSharedHostProbeCommand,
  generateLaunchScript,
  getDefaultStorageDirectory,
  getUserScopedContainerName,
  getUserScopedMacAddress,
  ILaunchScriptParams,
  LEGACY_MAC_ADDRESS,
  parseSharedHostProbe,
  userSuffix
} from '../server';

const baseConfigPath = path.join(
  __dirname,
  '../config/baseContainerConfig.yml'
);
const containerConfigPath = path.join(
  __dirname,
  '../../../container_installer/neurodesk.yml'
);

/**
 * `tag` is not a launch-script param any more — it is the image version the
 * parser was built with. The helper keeps it as an override so each test can
 * still pin one.
 */
interface ITestOverrides extends Partial<Omit<ILaunchScriptParams, 'parser'>> {
  tag?: string;
}

function baseParams(overrides: ITestOverrides = {}): ILaunchScriptParams {
  const { tag = '2024-01-01', ...rest } = overrides;
  const platform = rest.platform || 'linux';
  return {
    parser: new ContainerConfigParser(baseConfigPath, containerConfigPath, tag),
    engineType: EngineType.Docker,
    port: 8888,
    tokenDirectory: '/tmp/sciget_appX',
    platform,
    cvmfsMode: 'false',
    osVersion: '2204',
    tinyrangePath: '/usr/local/bin/tinyrange',
    storageDirectory:
      platform === 'win32'
        ? 'C:\\neurodesktop-storage'
        : '/home/user/neurodesktop-storage',
    additionalDirectory: '',
    isNfsAdditionalDirectory: false,
    overrideDefaultServerArgs: false,
    ...rest
  };
}

function parserWithStorageMount(mountName: string): ContainerConfigParser {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'neurodesk-mount-'));
  const tempConfigPath = path.join(tempDir, 'neurodesk.yml');
  const config = fs
    .readFileSync(containerConfigPath, 'utf8')
    .replace(/^defaultStorageMount:.*$/m, `defaultStorageMount: ${mountName}`);
  fs.writeFileSync(tempConfigPath, config);
  try {
    return new ContainerConfigParser(baseConfigPath, tempConfigPath);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

describe('YAML storage mount', () => {
  it('keeps the Windows and Unix default host path patterns', () => {
    expect(readDefaultStorageMount()).toMatch(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/);
    expect(getStorageDirectory('linux', 'app-storage', '/home/tester')).toBe(
      '/home/tester/app-storage'
    );
    expect(getStorageDirectory('darwin', 'app-storage', '~')).toBe(
      '~/app-storage'
    );
    expect(getStorageDirectory('win32', 'app-storage')).toBe('C:/app-storage');
  });

  it.each([
    ['linux', EngineType.Docker],
    ['linux', EngineType.Podman],
    ['linux', EngineType.TinyRange],
    ['win32', EngineType.Docker],
    ['win32', EngineType.Podman],
    ['win32', EngineType.TinyRange]
  ])('%s / %s uses the configured mount', (platform, engineType) => {
    const homedirMock = os.homedir as jest.Mock;
    homedirMock.mockReturnValue('/home/tester');
    try {
      const params = baseParams({
        platform,
        engineType,
        storageDirectory: undefined
      });
      params.parser = parserWithStorageMount('app-storage');
      const script = generateLaunchScript(params);
      const hostPath = getStorageDirectory(platform, 'app-storage');

      expect(script).toContain(`${hostPath}:/app-storage`);
      expect(script).toContain('-e NEURODESK_STORAGE_MOUNT=app-storage');
      expect(script).not.toContain(':/neurodesktop-storage');
    } finally {
      homedirMock.mockImplementation(() => actualHomedir());
    }
  });

  it('keeps a custom host directory and uses the configured container target', () => {
    const params = baseParams({ storageDirectory: '/mnt/shared-data' });
    params.parser = parserWithStorageMount('app-storage');
    expect(generateLaunchScript(params)).toContain(
      '-v /mnt/shared-data:/app-storage'
    );
  });

  it.each(['../bad', '/absolute', 'two words'])(
    'rejects invalid mount name %s',
    mountName => {
      expect(() => parserWithStorageMount(mountName)).toThrow(
        'defaultStorageMount must be a single directory name'
      );
    }
  );
});

describe('generateLaunchScript', () => {
  // ── Docker tests ──

  describe('Docker engine', () => {
    it('includes --privileged flag', () => {
      const script = generateLaunchScript(baseParams());
      expect(script).toContain('--privileged');
    });

    it('includes --shm-size=1gb', () => {
      const script = generateLaunchScript(baseParams());
      expect(script).toContain('--shm-size=1gb');
    });

    it('uses a resolved user-scoped container name throughout the script', () => {
      const script = generateLaunchScript(
        baseParams({ port: 9999, containerName: 'neurodeskapp-4444444' })
      );
      expect(script).toContain('--name neurodeskapp-4444444');
      expect(script).toContain('docker rm -f neurodeskapp-4444444');
      expect(script).toContain('docker logs -f neurodeskapp-4444444');
    });

    it('uses the current user ID when containerName is not provided', () => {
      const script = generateLaunchScript(
        baseParams({ port: 9999, containerName: undefined })
      );
      expect(script).toContain(
        `--name neurodeskapp-${process.getuid?.() ?? os.userInfo().username}`
      );
      expect(script).not.toContain('--name neurodeskapp-9999');
    });

    it('includes port mapping', () => {
      const script = generateLaunchScript(baseParams({ port: 9999 }));
      expect(script).toContain('-p 127.0.0.1:9999:8888');
    });

    it('includes NEURODESKTOP_VERSION env var', () => {
      const script = generateLaunchScript(baseParams({ tag: '2024-05-01' }));
      expect(script).toContain('-e NEURODESKTOP_VERSION=2024-05-01');
    });

    it('includes CVMFS_DISABLE=false for Stream mode', () => {
      const script = generateLaunchScript(baseParams({ cvmfsMode: 'false' }));
      expect(script).toContain('-e CVMFS_DISABLE=false');
    });

    it('includes CVMFS_DISABLE=true for Download mode', () => {
      const script = generateLaunchScript(baseParams({ cvmfsMode: 'true' }));
      expect(script).toContain('-e CVMFS_DISABLE=true');
    });

    it('includes docker run -d --rm', () => {
      const script = generateLaunchScript(baseParams());
      expect(script).toContain('docker run -d --rm');
    });

    it('uses --mount source for home volume (not -v)', () => {
      const script = generateLaunchScript(baseParams());
      expect(script).toContain(
        '--mount source=neurodesk-home,target=/home/jovyan'
      );
    });

    it('includes --mac-address flag', () => {
      const script = generateLaunchScript(baseParams());
      expect(script).toContain('--mac-address=88:75:56:ef:3e:d6');
    });

    it('includes NB_UID and NB_GID on linux', () => {
      const script = generateLaunchScript(baseParams({ platform: 'linux' }));
      expect(script).toContain('-e NB_UID="$(id -u)"');
      expect(script).toContain('-e NB_GID="$(id -g)"');
    });

    it('uses -v syntax and literal uid/gid on windows', () => {
      const script = generateLaunchScript(baseParams({ platform: 'win32' }));
      expect(script).toContain(
        '-v C://neurodesktop-storage:/neurodesktop-storage'
      );
      // `id -u` does not exist on Windows — the ids must be literals (ce4492e).
      expect(script).toContain('-e NB_UID=1000 -e NB_GID=1000');
      expect(script).not.toContain('id -u');
    });

    it('includes server launch args with port', () => {
      const script = generateLaunchScript(baseParams({ port: 8888 }));
      expect(script).toContain('--ServerApp.port=8888');
    });

    it('omits default server args when overrideDefaultServerArgs is true', () => {
      const script = generateLaunchScript(
        baseParams({
          overrideDefaultServerArgs: true
        })
      );
      expect(script).not.toContain('start.sh');
      expect(script).not.toContain('--ServerApp.port=');
    });
  });

  // ── Platform-specific tests ──

  describe('platform differences', () => {
    it('generates bash script for linux', () => {
      const script = generateLaunchScript(baseParams({ platform: 'linux' }));
      expect(script).toContain('if [[');
      expect(script).toContain('fi');
    });

    it('generates bash script for mac', () => {
      const script = generateLaunchScript(baseParams({ platform: 'darwin' }));
      expect(script).toContain('if [[');
    });

    it('generates batch script for windows', () => {
      const script = generateLaunchScript(baseParams({ platform: 'win32' }));
      expect(script).toContain('setlocal enabledelayedexpansion');
      expect(script).toContain('SET ERRORCODE=0');
    });
  });

  // ── AppArmor tests ──

  describe('AppArmor', () => {
    it('includes apparmor for Docker containers on >= 2310', () => {
      const script = generateLaunchScript(
        baseParams({
          engineType: EngineType.Docker,
          osVersion: '2310'
        })
      );
      expect(script).toContain('--security-opt apparmor=scigetapp');
    });

    it('includes apparmor for Docker containers on 2404', () => {
      const script = generateLaunchScript(
        baseParams({
          engineType: EngineType.Docker,
          osVersion: '2404'
        })
      );
      expect(script).toContain('--security-opt apparmor=scigetapp');
    });

    it('does not include apparmor for osVersion < 2310', () => {
      const script = generateLaunchScript(
        baseParams({
          engineType: EngineType.Docker,
          osVersion: '2204'
        })
      );
      expect(script).not.toContain('--security-opt apparmor=');
    });

    it('does not include apparmor for Podman even with osVersion >= 2310', () => {
      const script = generateLaunchScript(
        baseParams({
          engineType: EngineType.Podman,
          osVersion: '2310'
        })
      );
      expect(script).not.toContain('--security-opt apparmor=');
    });
  });

  // ── Podman tests ──

  describe('Podman engine', () => {
    it.each(['linux', 'darwin', 'win32'])(
      'uses podman run with cgroups disabled on %s',
      platform => {
        const script = generateLaunchScript(
          baseParams({
            engineType: EngineType.Podman,
            platform
          })
        );
        expect(script).toContain('podman run --cgroups=disabled -d --rm');
      }
    );

    it('uses -v for home volume (not --mount)', () => {
      const script = generateLaunchScript(
        baseParams({
          engineType: EngineType.Podman
        })
      );
      expect(script).toContain('-v neurodesk-home:/home/jovyan');
    });

    it('includes bridge network config', () => {
      const script = generateLaunchScript(
        baseParams({
          engineType: EngineType.Podman
        })
      );
      expect(script).toContain(
        '--network bridge:ip=10.88.0.10,mac=88:75:56:ef:3e:d6'
      );
    });

    it('includes volume create check', () => {
      const script = generateLaunchScript(
        baseParams({
          engineType: EngineType.Podman
        })
      );
      expect(script).toContain('podman volume exists neurodesk-home');
      expect(script).toContain('podman volume create neurodesk-home');
    });

    it('uses fully qualified docker.io/ image name for all commands', () => {
      const script = generateLaunchScript(
        baseParams({
          engineType: EngineType.Podman,
          tag: '2024-07-15'
        })
      );
      // image inspect, run, and fixPermissions should all use docker.io/ prefix
      expect(script).toContain(
        'podman image inspect docker.io/vnmd/neurodesktop:2024-07-15'
      );
      expect(script).toContain('docker.io/vnmd/neurodesktop:2024-07-15 -R');
      // The run command ends with the image name
      expect(script).toContain('docker.io/vnmd/neurodesktop:2024-07-15');
      // Should not use short name (except as substring of the fully qualified name)
      const shortNameOccurrences =
        script.split('vnmd/neurodesktop:2024-07-15').length - 1;
      const fullyQualifiedOccurrences =
        script.split('docker.io/vnmd/neurodesktop:2024-07-15').length - 1;
      expect(shortNameOccurrences).toBe(fullyQualifiedOccurrences);
    });
  });

  // ── TinyRange tests ──

  describe('TinyRange engine', () => {
    it('uses tinyrange login command', () => {
      const script = generateLaunchScript(
        baseParams({
          engineType: EngineType.TinyRange,
          tinyrangePath: '/opt/tinyrange/tinyrange'
        })
      );
      expect(script).toContain('/opt/tinyrange/tinyrange login');
    });

    it.each([
      ['linux', '/opt/R&D $(x)/tinyrange', '"/opt/R&D \\$(x)/tinyrange" login'],
      [
        'win32',
        'C:/Users/R&D/tinyrange.exe',
        '"C:/Users/R&D/tinyrange.exe" login'
      ],
      ['win32', 'C:/a b%c/tinyrange.exe', '"C:/a b%%c/tinyrange.exe" login'],
      ['win32', 'C:/Me/tinyrange.exe', 'C:/Me/tinyrange.exe login'],
      ['win32', 'C:/me!/tinyrange.exe', '"C:/me^!/tinyrange.exe" login']
    ])('starts the program on %s from %s', (platform, tinyrangePath, start) => {
      const script = generateLaunchScript(
        baseParams({
          engineType: EngineType.TinyRange,
          platform: platform as NodeJS.Platform,
          tinyrangePath
        })
      );
      expect(script).toContain(start);
    });

    it('includes --forward with port', () => {
      const script = generateLaunchScript(
        baseParams({
          engineType: EngineType.TinyRange,
          port: 7777
        })
      );
      expect(script).toContain('--forward 7777');
    });

    it('includes --mount-rw for neurodesktop-storage', () => {
      const script = generateLaunchScript(
        baseParams({
          engineType: EngineType.TinyRange
        })
      );
      expect(script).toContain(
        '--mount-rw /home/user/neurodesktop-storage:/neurodesktop-storage'
      );
    });

    it('includes --auto-scale', () => {
      const script = generateLaunchScript(
        baseParams({
          engineType: EngineType.TinyRange
        })
      );
      expect(script).toContain('--auto-scale');
    });

    it('does not include docker/podman run command', () => {
      const script = generateLaunchScript(
        baseParams({
          engineType: EngineType.TinyRange
        })
      );
      expect(script).not.toContain('docker run');
      expect(script).not.toContain('podman run');
    });

    it('includes -E with env vars and fuse chmod when not overriding args', () => {
      const script = generateLaunchScript(
        baseParams({
          engineType: EngineType.TinyRange,
          overrideDefaultServerArgs: false
        })
      );
      expect(script).toContain('chmod 777 /dev/fuse');
    });
  });

  // ── Working directory tests ──

  describe('working directory', () => {
    it('adds /data volume mount when workingDirectory is set (Docker)', () => {
      const script = generateLaunchScript(
        baseParams({
          additionalDirectory: '/tmp'
        })
      );
      // resolveWorkingDirectory may resolve the path; just check :/data mount is present
      expect(script).toContain(':/data');
      expect(script).toContain('--volume');
    });

    it('adds --mount-rw for /data when using TinyRange', () => {
      const script = generateLaunchScript(
        baseParams({
          engineType: EngineType.TinyRange,
          additionalDirectory: '/tmp'
        })
      );
      expect(script).toContain(':/data');
      expect(script).toContain('--mount-rw');
    });

    it('mounts exactly the directory it is given', () => {
      // generateLaunchScript is pure: existence checking and resolution are
      // the caller's job (createLaunchScript runs resolveWorkingDirectory),
      // so whatever arrives here is mounted verbatim.
      const script = generateLaunchScript(
        baseParams({
          additionalDirectory: '/mnt/scratch/project one'
        })
      );
      expect(script).toContain('--volume "/mnt/scratch/project one":/data');
    });

    it('does not add /data mount when workingDirectory is empty', () => {
      const script = generateLaunchScript(
        baseParams({
          additionalDirectory: ''
        })
      );
      expect(script).not.toContain(':/data');
    });

    it('uses --mount-rw for TinyRange working dir on windows', () => {
      const script = generateLaunchScript(
        baseParams({
          engineType: EngineType.TinyRange,
          platform: 'win32',
          additionalDirectory: '/tmp'
        })
      );
      expect(script).toContain('--mount-rw');
      expect(script).toContain(':/data');
    });
  });

  // ── NFS working directory tests ──

  describe('NFS working directory', () => {
    it('mounts NFS dir at /data without statSync validation', () => {
      // NFS dirs skip statSync to avoid hanging on stale mounts
      const script = generateLaunchScript(
        baseParams({
          engineType: EngineType.Docker,
          additionalDirectory: '/nfs/tpolk/mind',
          isNfsAdditionalDirectory: true
        })
      );
      expect(script).toContain(':/data');
    });

    it('does not mount NFS dir at native path (only /data)', () => {
      const script = generateLaunchScript(
        baseParams({
          engineType: EngineType.Docker,
          additionalDirectory: '/tmp',
          isNfsAdditionalDirectory: true
        })
      );
      expect(script).toContain(':/data');
      // NFS dirs should only get the /data mount, not a duplicate native-path mount
      const nativeVolumeMounts =
        script.match(/--volume\s+"[^"]+":"[^"]+"/g) || [];
      expect(nativeVolumeMounts.length).toBe(0);
    });

    it('does not mount native path for non-NFS dirs', () => {
      const script = generateLaunchScript(
        baseParams({
          engineType: EngineType.Docker,
          additionalDirectory: '/tmp',
          isNfsAdditionalDirectory: false
        })
      );
      expect(script).toContain(':/data');
      const volumeMounts = script.match(/--volume\s+"[^"]+":"[^"]+"/g) || [];
      expect(volumeMounts.length).toBe(0);
    });

    it('does not mount native path for TinyRange even with NFS', () => {
      const script = generateLaunchScript(
        baseParams({
          engineType: EngineType.TinyRange,
          additionalDirectory: '/tmp',
          isNfsAdditionalDirectory: true
        })
      );
      expect(script).toContain(':/data');
      const nativeVolumeMounts =
        script.match(/--volume\s+"[^"]+":"[^"]+"/g) || [];
      expect(nativeVolumeMounts.length).toBe(0);
    });

    it('includes NFS mount pre-check for NFS + Docker', () => {
      const script = generateLaunchScript(
        baseParams({
          engineType: EngineType.Docker,
          additionalDirectory: '/tmp',
          isNfsAdditionalDirectory: true
        })
      );
      expect(script).toContain('timeout 5 ls -ld');
      expect(script).toContain('NFS mount may be stale');
      expect(script).toContain('NFS mount check passed');
    });

    it('does not include NFS mount pre-check for non-NFS', () => {
      const script = generateLaunchScript(
        baseParams({
          engineType: EngineType.Docker,
          additionalDirectory: '/tmp',
          isNfsAdditionalDirectory: false
        })
      );
      expect(script).not.toContain('NFS mount may be stale');
    });
  });

  // ── docker run timeout tests ──

  describe('docker run timeout', () => {
    it('wraps docker run with timeout 300 on Linux', () => {
      const script = generateLaunchScript(baseParams({ platform: 'linux' }));
      expect(script).toContain('timeout 300');
      expect(script).toMatch(/CONTAINER_ID=\$\(timeout 300\s/);
    });

    it('wraps docker pull with timeout 300 on Linux', () => {
      const script = generateLaunchScript(baseParams({ platform: 'linux' }));
      expect(script).toContain('timeout 300 docker pull');
    });

    it('includes timeout exit code handling on Linux', () => {
      const script = generateLaunchScript(baseParams({ platform: 'linux' }));
      expect(script).toContain('LAUNCH_EXIT -eq 124');
      expect(script).toContain('timed out after 300s');
    });

    it('does not wrap docker run with timeout on Windows', () => {
      const script = generateLaunchScript(baseParams({ platform: 'win32' }));
      expect(script).not.toContain('timeout 300');
    });

    it('does not use timeout command on macOS', () => {
      const script = generateLaunchScript(baseParams({ platform: 'darwin' }));
      expect(script).not.toContain('timeout 300');
      expect(script).not.toContain('timeout 30');
    });

    it('wraps docker rm -f with timeout 30 on Linux', () => {
      const script = generateLaunchScript(baseParams({ platform: 'linux' }));
      expect(script).toContain('timeout 30 docker rm -f');
    });
  });

  // ── Image registry ──

  describe('image registry', () => {
    it('uses correct image tag', () => {
      const script = generateLaunchScript(baseParams({ tag: '2024-07-15' }));
      expect(script).toContain('vnmd/neurodesktop:2024-07-15');
    });

    it('pulls from docker.io when image does not exist', () => {
      const script = generateLaunchScript(baseParams());
      expect(script).toContain('docker.io/vnmd/neurodesktop:');
    });
  });

  // ── Custom storage directory ──

  describe('custom storage directory', () => {
    it('uses the platform default when storageDirectory is empty', () => {
      const homedirMock = os.homedir as jest.Mock;
      homedirMock.mockReturnValue('/home/tester');
      try {
        const script = generateLaunchScript(
          baseParams({ storageDirectory: '' })
        );
        expect(script).toContain(
          `-v ${getDefaultStorageDirectory('linux')}:/neurodesktop-storage`
        );
      } finally {
        homedirMock.mockImplementation(() => actualHomedir());
      }
    });

    it('quotes the Linux default storage directory when homedir needs shell quoting', () => {
      const homedirMock = os.homedir as jest.Mock;
      homedirMock.mockReturnValue('/home/user name');
      try {
        const script = generateLaunchScript(
          baseParams({ storageDirectory: '' })
        );
        expect(script).toContain(
          '-v "/home/user name/neurodesktop-storage":/neurodesktop-storage'
        );
      } finally {
        homedirMock.mockImplementation(() => actualHomedir());
      }
    });

    it('uses C:/neurodesktop-storage as the Windows default', () => {
      const script = generateLaunchScript(
        baseParams({ platform: 'win32', storageDirectory: '' })
      );
      expect(script).toContain(
        '-v C:/neurodesktop-storage:/neurodesktop-storage'
      );
    });

    it('uses custom storageDirectory for Docker mount', () => {
      const script = generateLaunchScript(
        baseParams({ storageDirectory: '/mnt/data/nd-storage' })
      );
      expect(script).toContain('-v /mnt/data/nd-storage:/neurodesktop-storage');
      expect(script).not.toContain('/home/user/neurodesktop-storage');
    });

    it('uses custom storageDirectory for TinyRange mount', () => {
      const script = generateLaunchScript(
        baseParams({
          engineType: EngineType.TinyRange,
          storageDirectory: '/mnt/data/nd-storage'
        })
      );
      expect(script).toContain(
        '--mount-rw /mnt/data/nd-storage:/neurodesktop-storage'
      );
      expect(script).not.toContain('/home/user/neurodesktop-storage');
    });

    it('mounts a launch folder with any name for TinyRange', () => {
      const launch = (platform: string, tokenDirectory: string) =>
        generateLaunchScript(
          baseParams({
            engineType: EngineType.TinyRange,
            platform,
            tokenDirectory
          })
        );
      expect(launch('linux', "/tmp/it's $x y")).toContain(
        '--mount "/tmp/it\'s \\$x y":/run/sciget-token '
      );
      expect(launch('win32', 'C:\\Users\\A B\\Temp\\x')).toContain(
        '--mount "C://Users//A B//Temp//x":/run/sciget-token '
      );
      expect(launch('win32', 'C:\\Users\\A!\\x')).toContain(
        '--mount "C://Users//A^!//x":/run/sciget-token '
      );
    });

    it('normalizes Windows paths for TinyRange', () => {
      const script = generateLaunchScript(
        baseParams({
          engineType: EngineType.TinyRange,
          platform: 'win32',
          storageDirectory: 'D:\\neurodata\\storage'
        })
      );
      expect(script).toContain(
        '--mount-rw D://neurodata//storage:/neurodesktop-storage'
      );
    });

    it('uses custom storageDirectory for Podman mount', () => {
      const script = generateLaunchScript(
        baseParams({
          engineType: EngineType.Podman,
          storageDirectory: '/opt/neuro-storage'
        })
      );
      expect(script).toContain('-v /opt/neuro-storage:/neurodesktop-storage');
    });
  });

  // ── Host gateway resolution ──
  //
  // Podman only gained `host-gateway` support in v4.1.0, and on macOS/Windows
  // it runs inside a VM where host-gateway does not resolve to the host at
  // all. Docker can always use the literal; Podman needs a fallback path.

  describe('host gateway resolution', () => {
    it('uses the literal host-gateway for Docker without probing', () => {
      const script = generateLaunchScript(baseParams());
      expect(script).toContain('HOST_GATEWAY_IP="host-gateway"');
      expect(script).not.toContain('PODMAN_MAJOR');
      expect(script).not.toContain('route -n get default');
    });

    it('probes the podman version and falls back to ip route on Linux', () => {
      const script = generateLaunchScript(
        baseParams({ engineType: EngineType.Podman, platform: 'linux' })
      );
      expect(script).toContain('PODMAN_MAJOR');
      expect(script).toContain('PODMAN_MINOR');
      expect(script).toContain(
        "ip route | grep default | awk '{print $3}' | head -1"
      );
      expect(script).not.toContain('route -n get default');
    });

    it('resolves the default gateway via route(8) for Podman on macOS', () => {
      const script = generateLaunchScript(
        baseParams({ engineType: EngineType.Podman, platform: 'darwin' })
      );
      expect(script).toContain('route -n get default');
      // The VM makes the version check irrelevant — always resolve.
      expect(script).not.toContain('PODMAN_MAJOR');
      // Falls back to the literal when route(8) returns nothing.
      expect(script).toContain('HOST_GATEWAY_IP="host-gateway"');
    });

    it('resolves the default gateway via PowerShell Get-NetRoute for Podman on Windows', () => {
      const script = generateLaunchScript(
        baseParams({ engineType: EngineType.Podman, platform: 'win32' })
      );
      // Uses locale-independent PowerShell API instead of parsing ipconfig text
      expect(script).toContain('Get-NetRoute');
      expect(script).toContain('0.0.0.0/0');
      expect(script).toContain('SET HOST_GATEWAY_IP=host-gateway');
      // Must NOT use ipconfig (locale-dependent)
      expect(script).not.toContain('ipconfig');
    });

    it('does not probe for Docker on Windows', () => {
      const script = generateLaunchScript(baseParams({ platform: 'win32' }));
      expect(script).toContain('SET HOST_GATEWAY_IP=host-gateway');
      expect(script).not.toContain('ipconfig');
    });

    it('references the resolved variable in --add-host', () => {
      expect(generateLaunchScript(baseParams())).toContain(
        '--add-host=host.docker.internal:${HOST_GATEWAY_IP}'
      );
      // Windows needs delayed expansion syntax instead.
      expect(generateLaunchScript(baseParams({ platform: 'win32' }))).toContain(
        '--add-host=host.docker.internal:!HOST_GATEWAY_IP!'
      );
    });

    it('emits no gateway resolution for TinyRange', () => {
      for (const platform of ['linux', 'darwin', 'win32']) {
        const script = generateLaunchScript(
          baseParams({ engineType: EngineType.TinyRange, platform })
        );
        expect(script).not.toContain('HOST_GATEWAY_IP');
        expect(script).not.toContain('--add-host');
      }
    });
  });

  // ── Permissions of the user's folders ──
  //
  // TinyRange passes chmod and chown on to the host and follows links there,
  // so the desktop user gets the IDs of the host user instead.

  it.each(['linux', 'darwin', 'win32'])(
    'changes no permissions on the mounted folders with TinyRange (%s)',
    platform => {
      const script = generateLaunchScript(
        baseParams({
          engineType: EngineType.TinyRange,
          platform,
          additionalDirectory: '/tmp'
        })
      );
      expect(script).toContain('"/tmp":/data');
      expect(script).toContain('chmod 777 /dev/fuse');
      // Both are on the disk of the VM, and "-h" follows no link from there.
      const onHost = script
        .replace('chmod 777 /dev/fuse', '')
        .replace(
          'chown -hR "$(id -u)":"$(id -g)" /home/jovyan 2>/dev/null;',
          ''
        );
      expect(onHost).not.toMatch(/chmod|chown|umask/);
    }
  );

  describe('TinyRange uid/gid per platform', () => {
    it('keeps the IDs of the image on Windows', () => {
      const script = generateLaunchScript(
        baseParams({
          engineType: EngineType.TinyRange,
          platform: 'win32',
          // Must exist on the machine running the test — generateLaunchScript
          // statSyncs the working dir before mounting it.
          additionalDirectory: '/tmp'
        })
      );
      expect(script).not.toContain('id -u');
      expect(script).not.toContain('id -g');
    });

    it('uses $(id -u)/$(id -g) on Linux and macOS', () => {
      for (const platform of ['linux', 'darwin']) {
        const script = generateLaunchScript(
          baseParams({
            engineType: EngineType.TinyRange,
            platform,
            additionalDirectory: '/tmp'
          })
        );
        expect(script).toContain(
          '-e NB_UID="$(id -u)" -e NB_GID="$(id -g)" -E "'
        );
        expect(script).not.toContain('1000:1000');
      }
    });
  });

  // ── Home volume permission fix ──
  //
  // The persistent neurodesk-home volume can retain root-owned dirs from a
  // previous --user=root run, which breaks jovyan on the next start. A
  // throwaway container chowns it before launch, where no FUSE mount is
  // active and a recursive chown is safe.

  describe('home volume permission fix', () => {
    it('runs a chown container before launch for Docker', () => {
      const script = generateLaunchScript(baseParams());
      expect(script).toContain(
        'docker run --rm --entrypoint chown -v neurodesk-home:/home/jovyan'
      );
      expect(script).toContain('-R "$(id -u):100" /home/jovyan');
      // Must never fail the launch.
      expect(script).toContain('2>/dev/null || true');
    });

    it('runs the chown container for Podman against the qualified image', () => {
      const script = generateLaunchScript(
        baseParams({ engineType: EngineType.Podman, tag: '2024-01-01' })
      );
      expect(script).toContain(
        'podman run --rm --entrypoint chown -v neurodesk-home:/home/jovyan docker.io/vnmd/neurodesktop:2024-01-01'
      );
    });

    it('uses literal 1000:100 and NUL redirection on Windows', () => {
      const script = generateLaunchScript(baseParams({ platform: 'win32' }));
      expect(script).toContain('--entrypoint chown');
      expect(script).toContain('-R 1000:100 /home/jovyan >NUL 2>NUL');
    });

    it('runs before the container launch, not after', () => {
      const script = generateLaunchScript(baseParams());
      expect(script.indexOf('--entrypoint chown')).toBeLessThan(
        script.indexOf('CONTAINER_ID=')
      );
    });

    it('is skipped for TinyRange (no shared home volume)', () => {
      const script = generateLaunchScript(
        baseParams({ engineType: EngineType.TinyRange })
      );
      expect(script).not.toContain('--entrypoint chown');
    });
  });
});

describe('shared-host MAC address', () => {
  const sharedParams = (engineType: EngineType, sharedHost?: boolean) => ({
    parser: new ContainerConfigParser(
      baseConfigPath,
      containerConfigPath,
      '2024-01-01'
    ),
    engineType,
    port: 8888,
    platform: 'linux',
    cvmfsMode: 'false',
    osVersion: '2204',
    tinyrangePath: '/usr/local/bin/tinyrange',
    storageDirectory: '/home/user/neurodesktop-storage',
    sharedHost
  });

  it('keeps the legacy MAC and Podman IP on a single-user host (default)', () => {
    const docker = generateLaunchScript(sharedParams(EngineType.Docker));
    expect(docker).toContain(`--mac-address=${LEGACY_MAC_ADDRESS}`);
    const podman = generateLaunchScript(sharedParams(EngineType.Podman));
    expect(podman).toContain(
      `--network bridge:ip=10.88.0.10,mac=${LEGACY_MAC_ADDRESS}`
    );
  });

  it('uses a per-user MAC and no static Podman IP on a shared host', () => {
    const mac = getUserScopedMacAddress();
    expect(mac).not.toBe(LEGACY_MAC_ADDRESS);
    const docker = generateLaunchScript(sharedParams(EngineType.Docker, true));
    expect(docker).toContain(`--mac-address=${mac}`);
    expect(docker).not.toContain(LEGACY_MAC_ADDRESS);
    const podman = generateLaunchScript(sharedParams(EngineType.Podman, true));
    expect(podman).toContain(`--network bridge:mac=${mac}`);
    expect(podman).not.toContain('ip=10.88.0.10');
  });

  it('an explicit macAddress overrides both modes', () => {
    const script = generateLaunchScript({
      ...sharedParams(EngineType.Docker, true),
      macAddress: '02:00:00:00:00:01'
    });
    expect(script).toContain('--mac-address=02:00:00:00:00:01');
  });
});

describe('getUserScopedMacAddress', () => {
  it('maps numeric UIDs onto the last three bytes', () => {
    expect(getUserScopedMacAddress(1000)).toBe('88:75:56:00:03:e8');
    expect(getUserScopedMacAddress('1001')).toBe('88:75:56:00:03:e9');
    // Directory (AD/LDAP) UIDs keep their low 24 bits.
    expect(getUserScopedMacAddress(1855801234)).toBe('88:75:56:9d:47:92');
  });

  it('never reproduces the legacy MAC', () => {
    // 15679190 === 0xef3ed6, the legacy suffix.
    expect(getUserScopedMacAddress(15679190)).toBe('88:75:56:ef:3e:d7');
    expect(getUserScopedMacAddress(15679190)).not.toBe(LEGACY_MAC_ADDRESS);
  });

  it('is stable for the same user and differs between users', () => {
    expect(getUserScopedMacAddress('alice')).toBe(
      getUserScopedMacAddress('alice')
    );
    expect(getUserScopedMacAddress('alice')).not.toBe(
      getUserScopedMacAddress('bob')
    );
    const uids = Array.from({ length: 200 }, (_, i) => 1000 + i);
    expect(new Set(uids.map(u => getUserScopedMacAddress(u))).size).toBe(200);
  });

  it('always returns a well-formed MAC', () => {
    for (const id of [0, 1000, 4294967295, 'DOMAIN\\User Name', 'é']) {
      expect(getUserScopedMacAddress(id)).toMatch(
        /^88:75:56(:[0-9a-f]{2}){3}$/
      );
    }
  });
});

describe('userSuffix', () => {
  it('gives the container name a Docker-safe suffix', () => {
    const user = 'DOMAIN\\Jane Doe';
    expect(userSuffix(user)).toBe('DOMAIN-Jane-Doe');
    expect(getUserScopedContainerName('neurodeskapp', user)).toBe(
      'neurodeskapp-DOMAIN-Jane-Doe'
    );
  });
});

describe('parseSharedHostProbe', () => {
  const own = 'neurodeskapp-1000';

  it("ignores this user's own container with the legacy MAC", () => {
    expect(parseSharedHostProbe(`/${own} ${LEGACY_MAC_ADDRESS}`, own)).toBe(
      false
    );
  });

  it('is shared when another running container uses the legacy MAC', () => {
    expect(
      parseSharedHostProbe(
        [
          `/${own} 88:75:56:00:03:e8`,
          `/neurodeskapp-1002 ${LEGACY_MAC_ADDRESS}`
        ].join('\n'),
        own
      )
    ).toBe(true);
  });

  it('checks every network a container is attached to', () => {
    expect(
      parseSharedHostProbe(
        `/other 02:42:ac:11:00:02 ${LEGACY_MAC_ADDRESS}`,
        own
      )
    ).toBe(true);
  });

  it('ignores containers with other MACs or no network', () => {
    expect(
      parseSharedHostProbe('/postgres 02:42:ac:11:00:02\n/no-network', own)
    ).toBe(false);
  });

  it('handles CRLF output, blank lines, Podman names and upper case', () => {
    const output = ['', `other ${LEGACY_MAC_ADDRESS.toUpperCase()}`, ''].join(
      '\r\n'
    );
    expect(parseSharedHostProbe(output, own)).toBe(true);
  });

  it('is single-user for empty output', () => {
    expect(parseSharedHostProbe('', own)).toBe(false);
  });
});

describe('buildSharedHostProbeCommand', () => {
  it('lists running container MACs on Unix', () => {
    const cmd = buildSharedHostProbeCommand(EngineType.Docker, 'linux');
    expect(cmd).toContain('ids=$(docker ps -q)');
    expect(cmd).toContain('{{range .NetworkSettings.Networks}}');
  });

  it('uses the engine binary for Podman', () => {
    const cmd = buildSharedHostProbeCommand(EngineType.Podman, 'linux');
    expect(cmd).toContain('podman ps -q');
    expect(cmd).not.toContain('docker');
  });

  it('is valid sh syntax on Unix', () => {
    const { execFileSync } = require('child_process');
    for (const engine of [EngineType.Docker, EngineType.Podman]) {
      expect(() =>
        execFileSync('sh', [
          '-n',
          '-c',
          buildSharedHostProbeCommand(engine, 'linux')
        ])
      ).not.toThrow();
    }
  });

  it('uses cmd syntax on Windows', () => {
    const cmd = buildSharedHostProbeCommand(EngineType.Docker, 'win32');
    expect(cmd).toContain("for /f %i in ('docker ps -q')");
    expect(cmd).not.toContain('$(');
  });
});
