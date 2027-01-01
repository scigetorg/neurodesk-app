import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ContainerConfigParser } from '../config/containerConfigParser';
import { EngineType } from '../config/settings';

const baseConfig = path.join(__dirname, '../config/baseContainerConfig.yml');
const entry = {
  title: 'microscopy',
  description: 'Microscopy tools.',
  registry: 'docker.io/example/micro',
  defaultVersion: '2026-01-02',
  containerName: 'microapp',
  volumeMount: 'micro-home',
  defaultStorageMount: 'micro-storage'
};

// The launch suites exercise the shipped flags. Here the inputs change
// between launches, as they do when the user picks a different version.
function dockerCommand(parser: ContainerConfigParser) {
  return parser
    .buildLaunchArgs(
      EngineType.Docker,
      {
        port: '9999',
        serverPort: '8888',
        cvmfsDisable: 'false',
        tinyrangePath: '',
        storageDir: '/research',
        volumeMount: parser.getVolumeMount(),
        macAddress: '88:75:56:ef:3e:d6',
        launchLabel: 'test-launch'
      },
      { platform: 'unix' }
    )
    .join(' ');
}

describe('ContainerConfigParser', () => {
  it('keeps the selected tag and the desktop version in sync without changing the shared catalog entry', () => {
    const shared = Object.freeze({ ...entry });
    const parser = new ContainerConfigParser(
      baseConfig,
      shared,
      'my-prerelease'
    );
    const custom = dockerCommand(parser);
    expect(custom).toContain('docker.io/example/micro:my-prerelease start.sh');
    expect(custom).toContain('-e NEURODESKTOP_VERSION=my-prerelease ');
    expect(custom).toContain('--name microapp ');
    expect(custom).toContain('-v /research:/micro-storage ');
    expect(custom).toContain('--mount source=micro-home,target=/home/jovyan ');
    expect(new ContainerConfigParser(baseConfig, shared).getImageName()).toBe(
      'docker.io/example/micro:2026-01-02'
    );

    parser.setImageVersion('v1.2.3');
    expect(dockerCommand(parser)).toContain(
      'docker.io/example/micro:v1.2.3 start.sh'
    );
    parser.setImageVersion(undefined);
    const reset = dockerCommand(parser);
    expect(reset).toContain('docker.io/example/micro:2026-01-02 start.sh');
    expect(reset).toContain('-e NEURODESKTOP_VERSION=2026-01-02 ');
    expect(reset).not.toContain('v1.2.3');
  });

  it('keeps the selected image usable after an invalid version edit', () => {
    const parser = new ContainerConfigParser(baseConfig, entry, 'chosen');
    expect(() => parser.setImageVersion('release candidate')).toThrow(
      /Invalid image tag/
    );
    expect(dockerCommand(parser)).toContain(
      'docker.io/example/micro:chosen start.sh'
    );
  });

  it('uses an unquoted YAML date as an image tag without a time or timezone', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parser-'));
    try {
      const file = path.join(dir, 'dated.yml');
      fs.writeFileSync(
        file,
        Object.entries(entry)
          .map(([key, value]) => `${key}: ${value}`)
          .join('\n')
      );
      const parser = new ContainerConfigParser(baseConfig, file);
      expect(dockerCommand(parser)).toContain(
        'docker.io/example/micro:2026-01-02 start.sh'
      );
    } finally {
      fs.rmSync(dir, { recursive: true });
    }
  });
});
