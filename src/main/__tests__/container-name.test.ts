jest.mock('child_process', () => ({
  ...jest.requireActual('child_process'),
  execSync: jest.fn()
}));

import { execSync } from 'child_process';
import log from 'electron-log';
import { EngineType } from '../config/settings';
import {
  detectSharedHost,
  formatContainerError,
  getUserScopedContainerName,
  LEGACY_MAC_ADDRESS,
  resolveContainerName
} from '../server';

const execSyncMock = execSync as jest.Mock;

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
    execSyncMock.mockReset();
  });

  it('uses the host user ID as a stable suffix for every engine', () => {
    for (const engineType of [
      EngineType.Docker,
      EngineType.Podman,
      EngineType.CrumbleCracker,
      EngineType.TinyRange
    ]) {
      expect(resolveContainerName(engineType, 'neurodeskapp', 4444444)).toBe(
        'neurodeskapp-4444444'
      );
    }
  });

  it('does not shell out for native engines', () => {
    resolveContainerName(EngineType.CrumbleCracker, 'neurodeskapp', 4444444);
    resolveContainerName(EngineType.TinyRange, 'neurodeskapp', 4444444);
    expect(execSyncMock).not.toHaveBeenCalled();
  });

  it('removes a stale container before reusing the name (Docker)', () => {
    withPlatform('linux', () => {
      resolveContainerName(EngineType.Docker, 'neurodeskapp', 4444444);
    });
    expect(execSyncMock).toHaveBeenCalledTimes(1);
    expect(execSyncMock.mock.calls[0][0]).toContain(
      'docker rm -f neurodeskapp-4444444'
    );
  });

  it('wraps the removal in timeout 30 on Linux only', () => {
    withPlatform('linux', () =>
      resolveContainerName(EngineType.Podman, 'neurodeskapp')
    );
    expect(execSyncMock.mock.calls[0][0]).toContain('timeout 30 podman rm -f');

    execSyncMock.mockReset();
    withPlatform('darwin', () =>
      resolveContainerName(EngineType.Docker, 'neurodeskapp')
    );
    expect(execSyncMock.mock.calls[0][0]).not.toContain('timeout 30');
  });

  it('uses cmd.exe redirection on Windows', () => {
    withPlatform('win32', () =>
      resolveContainerName(EngineType.Docker, 'neurodeskapp')
    );
    const cmd = execSyncMock.mock.calls[0][0];
    expect(cmd).toContain('>NUL 2>&1');
    expect(cmd).not.toContain('&>/dev/null');
  });

  it('passes a hard timeout so a wedged daemon cannot block startup', () => {
    withPlatform('linux', () =>
      resolveContainerName(EngineType.Docker, 'neurodeskapp')
    );
    expect(execSyncMock.mock.calls[0][1]).toMatchObject({ timeout: 35000 });
  });

  it('still returns the name when the removal throws (no such container) without logging an error', () => {
    (log.error as jest.Mock).mockClear();
    execSyncMock.mockImplementation(() => {
      throw new Error('No such container: neurodeskapp-4444444');
    });
    withPlatform('linux', () => {
      expect(
        resolveContainerName(EngineType.Docker, 'neurodeskapp', 4444444)
      ).toBe('neurodeskapp-4444444');
    });
    expect(log.error).not.toHaveBeenCalled();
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
    execSyncMock.mockReset();
  });

  it.each([EngineType.TinyRange, EngineType.CrumbleCracker])(
    'never probes for %s',
    engine => {
      expect(detectSharedHost(engine, 'neurodeskapp-1000')).toBe(false);
      expect(execSyncMock).not.toHaveBeenCalled();
    }
  );

  it('falls back to single-user when the probe fails or times out', () => {
    execSyncMock.mockImplementation(() => {
      throw new Error('ETIMEDOUT');
    });
    expect(
      detectSharedHost(EngineType.Docker, 'neurodeskapp-1000', 'linux')
    ).toBe(false);
  });

  it('runs one probe with a 5s timeout and reports another user', () => {
    execSyncMock.mockReturnValue(`/neurodeskapp-2000 ${LEGACY_MAC_ADDRESS}\n`);
    expect(
      detectSharedHost(EngineType.Docker, 'neurodeskapp-1000', 'linux')
    ).toBe(true);
    expect(execSyncMock).toHaveBeenCalledTimes(1);
    expect(execSyncMock.mock.calls[0][1]).toMatchObject({ timeout: 5000 });
  });
});

describe('formatContainerError', () => {
  it('joins stderr chunks cleanly with a separator instead of array commas', () => {
    const msg = formatContainerError('Container process terminated', [
      'failed to connect to docker\n',
      '[neurodesk-app] ERROR: docker run exited with code 1\n'
    ]);
    expect(msg).toBe(
      'Container process terminated:\n' +
        'failed to connect to docker\n' +
        '[neurodesk-app] ERROR: docker run exited with code 1'
    );
    expect(msg).not.toContain(',[neurodesk-app]');
  });

  it('returns only the prefix when stderr and stdout are empty', () => {
    expect(formatContainerError('Container process terminated', [])).toBe(
      'Container process terminated'
    );
  });
});
