jest.mock('child_process', () => ({
  ...jest.requireActual('child_process'),
  execFileSync: jest.fn()
}));

import { execFileSync } from 'child_process';
import { EngineType } from '../config/settings';
import {
  detectSharedHost,
  getUserScopedContainerName,
  LEGACY_MAC_ADDRESS,
  resolveContainerName
} from '../server';

const execFileSyncMock = execFileSync as jest.Mock;

/** Override the read-only process.platform for a single test. */
function withPlatform(platform: string, fn: () => void): void {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: platform });
  try {
    fn();
  } finally {
    if (original) {
      Object.defineProperty(process, 'platform', original);
    }
  }
}

describe('resolveContainerName', () => {
  beforeEach(() => {
    execFileSyncMock.mockReset();
  });

  it('uses the host user ID as a stable suffix for every engine', () => {
    for (const engineType of [
      EngineType.Docker,
      EngineType.Podman,
      EngineType.TinyRange
    ]) {
      expect(resolveContainerName(engineType, 'neurodeskapp', 4444444)).toBe(
        'neurodeskapp-4444444'
      );
    }
  });

  it('does not shell out for TinyRange (no container to remove)', () => {
    resolveContainerName(EngineType.TinyRange, 'neurodeskapp', 4444444);
    expect(execFileSyncMock).not.toHaveBeenCalled();
  });

  it('removes a stale container without invoking a shell (Docker)', () => {
    withPlatform('linux', () => {
      resolveContainerName(EngineType.Docker, 'neurodeskapp', 4444444);
    });
    expect(execFileSyncMock).toHaveBeenCalledTimes(1);
    expect(execFileSyncMock.mock.calls[0][0]).toBe('timeout');
    expect(execFileSyncMock.mock.calls[0][1]).toEqual([
      '30',
      'docker',
      'rm',
      '-f',
      'neurodeskapp-4444444'
    ]);
  });

  it('wraps the removal in timeout 30 on Linux only', () => {
    withPlatform('linux', () =>
      resolveContainerName(EngineType.Podman, 'neurodeskapp')
    );
    expect(execFileSyncMock.mock.calls[0][0]).toBe('timeout');
    expect(execFileSyncMock.mock.calls[0][1].slice(0, 4)).toEqual([
      '30',
      'podman',
      'rm',
      '-f'
    ]);

    execFileSyncMock.mockReset();
    withPlatform('darwin', () =>
      resolveContainerName(EngineType.Docker, 'neurodeskapp')
    );
    expect(execFileSyncMock.mock.calls[0][0]).toBe('docker');
    expect(execFileSyncMock.mock.calls[0][1].slice(0, 2)).toEqual(['rm', '-f']);
  });

  it('invokes engine directly with stdio ignored on Windows', () => {
    withPlatform('win32', () =>
      resolveContainerName(EngineType.Docker, 'neurodeskapp', 'Alice')
    );
    expect(execFileSyncMock.mock.calls[0][0]).toBe('docker');
    expect(execFileSyncMock.mock.calls[0][1]).toEqual([
      'rm',
      '-f',
      'neurodeskapp-Alice'
    ]);
    expect(execFileSyncMock.mock.calls[0][2]).toMatchObject({
      stdio: 'ignore'
    });
  });

  it('passes a hard timeout so a wedged daemon cannot block startup', () => {
    withPlatform('linux', () =>
      resolveContainerName(EngineType.Docker, 'neurodeskapp')
    );
    expect(execFileSyncMock.mock.calls[0][2]).toMatchObject({ timeout: 35000 });
  });

  it('still returns the name when the removal throws (no such container)', () => {
    execFileSyncMock.mockImplementation(() => {
      throw new Error('No such container: neurodeskapp-4444444');
    });
    withPlatform('linux', () => {
      expect(
        resolveContainerName(EngineType.Docker, 'neurodeskapp', 4444444)
      ).toBe('neurodeskapp-4444444');
    });
  });

  it('uses the current Unix UID by default', () => {
    if (process.getuid) {
      expect(getUserScopedContainerName('neurodeskapp')).toBe(
        `neurodeskapp-${process.getuid()}`
      );
    }
  });

  it('sanitizes account names used when a numeric UID is unavailable', () => {
    expect(getUserScopedContainerName('neurodeskapp', 'Jane Doe')).toBe(
      'neurodeskapp-Jane-Doe'
    );
  });
});

describe('detectSharedHost', () => {
  beforeEach(() => {
    execFileSyncMock.mockReset();
  });

  it('never probes for TinyRange', () => {
    expect(detectSharedHost(EngineType.TinyRange, 'neurodeskapp-1000')).toBe(
      false
    );
    expect(execFileSyncMock).not.toHaveBeenCalled();
  });

  it('falls back to single-user when the probe fails or times out', () => {
    execFileSyncMock.mockImplementation(() => {
      throw new Error('ETIMEDOUT');
    });
    expect(
      detectSharedHost(EngineType.Docker, 'neurodeskapp-1000', 'linux')
    ).toBe(false);
  });

  it('returns false without calling inspect when no containers are running', () => {
    execFileSyncMock.mockReturnValueOnce('');
    expect(
      detectSharedHost(EngineType.Docker, 'neurodeskapp-1000', 'linux')
    ).toBe(false);
    expect(execFileSyncMock).toHaveBeenCalledTimes(1);
    expect(execFileSyncMock).toHaveBeenCalledWith(
      'docker',
      ['ps', '-q'],
      expect.objectContaining({ timeout: 5000 })
    );
  });

  it('probes via execFileSync with a 5s timeout and reports another user', () => {
    execFileSyncMock
      .mockReturnValueOnce('abc123\ndef456\n')
      .mockReturnValueOnce(`/neurodeskapp-2000 ${LEGACY_MAC_ADDRESS}\n`);
    expect(
      detectSharedHost(EngineType.Docker, 'neurodeskapp-1000', 'linux')
    ).toBe(true);
    expect(execFileSyncMock).toHaveBeenCalledTimes(2);
    expect(execFileSyncMock.mock.calls[0]).toEqual([
      'docker',
      ['ps', '-q'],
      expect.objectContaining({ timeout: 5000 })
    ]);
    expect(execFileSyncMock.mock.calls[1]).toEqual([
      'docker',
      [
        'inspect',
        '-f',
        '{{.Name}}{{range .NetworkSettings.Networks}} {{.MacAddress}}{{end}}',
        'abc123',
        'def456'
      ],
      expect.objectContaining({ timeout: 5000 })
    ]);
  });
});
