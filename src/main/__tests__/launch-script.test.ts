import { execFileSync } from 'child_process';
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
  buildSharedHostProbeCommand,
  generateLaunchScript,
  getUserScopedContainerName,
  getUserScopedMacAddress,
  ILaunchScriptParams,
  LEGACY_MAC_ADDRESS,
  parseSharedHostProbe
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
      const hostPath =
        platform === 'win32' ? 'C:/app-storage' : '/home/tester/app-storage';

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
  it('uses the same explicitly selected container for removal, launch and logs on Windows', () => {
    const script = generateLaunchScript(
      baseParams({
        platform: 'win32',
        port: 9999,
        containerName: 'neurodeskapp-4444444'
      })
    );
    expect(script).toContain('--name neurodeskapp-4444444 ');
    expect(script).toContain('docker rm -f neurodeskapp-4444444 ');
    expect(script).toContain('docker logs -f neurodeskapp-4444444');
  });

  it('defaults to a user-scoped name even when the port changes', () => {
    const name = getUserScopedContainerName('neurodeskapp');
    for (const port of [8888, 9999]) {
      const script = generateLaunchScript(baseParams({ port }));
      expect(script).toContain(`--name ${name} `);
      expect(script).toContain(`docker logs -f ${name}`);
    }
  });

  it.each([
    [EngineType.Docker, '2310', true],
    [EngineType.Docker, '2309', false],
    [EngineType.Docker, '', false],
    [EngineType.Podman, '2404', false],
    [EngineType.TinyRange, '2404', false]
  ] as const)(
    'applies the Ubuntu AppArmor profile only to supported Docker hosts (%s / %s)',
    (engineType, osVersion, applies) => {
      const script = generateLaunchScript(
        baseParams({ engineType, osVersion })
      );
      expect(script.includes('--security-opt apparmor=scigetapp')).toBe(
        applies
      );
    }
  );

  it.each([EngineType.Docker, EngineType.Podman])(
    'inspects, pulls and fixes permissions with the same fully qualified image that %s runs',
    engineType => {
      const script = generateLaunchScript(
        baseParams({ engineType, tag: 'my-version' })
      );
      const image = 'docker.io/vnmd/neurodesktop:my-version';
      expect(script).toContain(`${engineType} image inspect ${image} `);
      expect(script).toContain(`${engineType} pull ${image}`);
      expect(script).toContain(
        `${engineType} run --rm --entrypoint chown -v neurodesk-home:/home/jovyan ${image} -R "$(id -u):100" /home/jovyan`
      );
      expect(script).toContain(` ${image} start.sh jupyter lab`);
      expect(script).toContain('-e NEURODESKTOP_VERSION=my-version ');
    }
  );

  describe('TinyRange executable paths', () => {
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
  });

  it('bounds stale removal and launch with foreground timeouts only on Linux', () => {
    const linux = generateLaunchScript(baseParams());
    expect(linux).toContain('timeout --foreground 30 docker rm -f');
    expect(linux).toContain('timeout --foreground 300 docker run ');
    for (const platform of ['darwin', 'win32']) {
      expect(generateLaunchScript(baseParams({ platform }))).not.toContain(
        'timeout --foreground'
      );
    }
  });

  describe('custom storage directory', () => {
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
  });

  describe('host gateway resolution on Windows', () => {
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

  it('repairs the Windows home volume using the image user before starting the desktop', () => {
    const script = generateLaunchScript(baseParams({ platform: 'win32' }));
    expect(script).toMatch(
      /--entrypoint chown [^\n]+-R 1000:100 \/home\/jovyan >NUL 2>NUL\s+docker run -d/
    );
  });
});

describe('shared-host MAC address', () => {
  const sharedParams = (engineType: EngineType, sharedHost?: boolean) =>
    baseParams({ engineType, sharedHost });

  it('keeps the legacy MAC and Podman IP on a single-user host (default)', () => {
    const docker = generateLaunchScript(sharedParams(EngineType.Docker));
    expect(docker).toContain('--mac-address=88:75:56:ef:3e:d6');
    const podman = generateLaunchScript(sharedParams(EngineType.Podman));
    expect(podman).toContain(
      '--network bridge:ip=10.88.0.10,mac=88:75:56:ef:3e:d6'
    );
  });

  it('assigns the same per-user MAC to both engines on a shared host', () => {
    const docker = generateLaunchScript(sharedParams(EngineType.Docker, true));
    const podman = generateLaunchScript(sharedParams(EngineType.Podman, true));
    const mac = getUserScopedMacAddress();
    expect(docker).toContain(`--mac-address=${mac}`);
    expect(podman).toContain(`--network bridge:mac=${mac}`);
  });

  it('an explicit MAC takes precedence on a shared host', () => {
    const script = generateLaunchScript({
      ...sharedParams(EngineType.Docker, true),
      macAddress: '02:00:00:00:00:01'
    });
    expect(script).toContain('--mac-address=02:00:00:00:00:01');
  });
});

describe('getUserScopedMacAddress', () => {
  it('keeps existing account addresses stable across upgrades', () => {
    // A new address can invalidate an existing MATLAB activation.
    expect(getUserScopedMacAddress(0)).toBe('88:75:56:00:00:00');
    expect(getUserScopedMacAddress('1001')).toBe('88:75:56:00:03:e9');
    expect(getUserScopedMacAddress(1855801234)).toBe('88:75:56:9d:47:92');
    expect(getUserScopedMacAddress('DOMAIN\\User Name')).toBe(
      '88:75:56:9b:4a:01'
    );
    expect(getUserScopedMacAddress('é')).toBe('88:75:56:4a:99:55');
  });

  it('allocates separate MACs to neighboring host users, reserving the single-user address', () => {
    const uids = Array.from({ length: 200 }, (_, i) => 1000 + i);
    const addresses = new Set(uids.map(uid => getUserScopedMacAddress(uid)));
    expect(addresses.size).toBe(uids.length);
    expect(getUserScopedMacAddress(0xef3ed6)).not.toBe(LEGACY_MAC_ADDRESS);
  });
});

describe('parseSharedHostProbe', () => {
  const own = 'neurodeskapp-1000';

  it('counts the legacy MAC on any network of a different desktop', () => {
    const original = `/${own} ${LEGACY_MAC_ADDRESS}\n/postgres 02:42:ac:11:00:02\n/no-network`;
    expect(parseSharedHostProbe(original, own)).toBe(false);
    const joined = `${original}\n/other 02:42:ac:11:00:02 ${LEGACY_MAC_ADDRESS}`;
    expect(parseSharedHostProbe(joined, own)).toBe(true);
  });

  it('handles CRLF output, blank lines, Podman names and upper case', () => {
    const output = ['', `other ${LEGACY_MAC_ADDRESS.toUpperCase()}`, ''].join(
      '\r\n'
    );
    expect(parseSharedHostProbe(output, own)).toBe(true);
  });
});

describe('buildSharedHostProbeCommand', () => {
  (process.platform === 'win32' ? it.skip : it).each([
    EngineType.Docker,
    EngineType.Podman
  ])(
    'passes all running IDs to %s and reads the result as a shared host',
    engine => {
      // The function sees argv after sh has expanded the list of IDs.
      const probe = buildSharedHostProbeCommand(engine, 'linux');
      const output = execFileSync(
        '/bin/sh',
        [
          '-c',
          `
        ${engine}() {
          case "$1" in
            ps) [ "$2" = -q ] && printf 'one\\ntwo\\n' ;;
            inspect)
              [ "$2" = -f ] && [ "$4" = one ] && [ "$5" = two ] || exit 1
              case "$3" in *NetworkSettings.Networks*MacAddress*) echo '/other ${LEGACY_MAC_ADDRESS}' ;; esac ;;
          esac
        }
        ${probe}
      `
        ],
        { encoding: 'utf8', env: { PATH: '' } }
      );
      expect(parseSharedHostProbe(output, 'neurodeskapp-1000')).toBe(true);
    }
  );

  it('uses cmd syntax on Windows', () => {
    const cmd = buildSharedHostProbeCommand(EngineType.Docker, 'win32');
    expect(cmd).toContain("for /f %i in ('docker ps -q')");
    expect(cmd).not.toContain('$(');
  });
});
