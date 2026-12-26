jest.mock('child_process', () => ({
  ...jest.requireActual('child_process'),
  exec: jest.fn()
}));

import { exec } from 'child_process';
import { EngineType } from '../config/settings';
import {
  detectSharedHost,
  getUserScopedContainerName,
  LEGACY_MAC_ADDRESS,
  resolveContainerName
} from '../server';

const execMock = (exec as unknown) as jest.Mock;

/** Override the read-only process.platform for a single test. */
async function withPlatform(
  platform: string,
  fn: () => Promise<void> | void
): Promise<void> {
  const original = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', { value: platform });
  try {
    await fn();
  } finally {
    if (original) {
      Object.defineProperty(process, 'platform', original);
    }
  }
}

function mockExecResult(error: Error | null, stdout: string = ''): void {
  execMock.mockImplementation((_cmd, _opts, cb) => {
    const callback = typeof _opts === 'function' ? _opts : cb;
    callback?.(error, stdout, '');
  });
}

describe('resolveContainerName', () => {
  beforeEach(() => {
    execMock.mockReset();
    mockExecResult(null, '');
  });

  it('uses the host user ID as a stable suffix for every engine', async () => {
    for (const engineType of [
      EngineType.Docker,
      EngineType.Podman,
      EngineType.TinyRange
    ]) {
      expect(
        await resolveContainerName(engineType, 'neurodeskapp', 4444444)
      ).toBe('neurodeskapp-4444444');
    }
  });

  it('does not shell out for TinyRange (no container to remove)', async () => {
    await resolveContainerName(EngineType.TinyRange, 'neurodeskapp', 4444444);
    expect(execMock).not.toHaveBeenCalled();
  });

  it('removes a stale container before reusing the name (Docker)', async () => {
    await withPlatform('linux', async () => {
      await resolveContainerName(EngineType.Docker, 'neurodeskapp', 4444444);
    });
    expect(execMock).toHaveBeenCalledTimes(1);
    expect(execMock.mock.calls[0][0]).toContain(
      'docker rm -f neurodeskapp-4444444'
    );
  });

  it('wraps the removal in timeout 30 on Linux only', async () => {
    await withPlatform('linux', async () => {
      await resolveContainerName(EngineType.Podman, 'neurodeskapp');
    });
    expect(execMock.mock.calls[0][0]).toContain('timeout 30 podman rm -f');

    execMock.mockReset();
    mockExecResult(null, '');
    await withPlatform('darwin', async () => {
      await resolveContainerName(EngineType.Docker, 'neurodeskapp');
    });
    expect(execMock.mock.calls[0][0]).not.toContain('timeout 30');
  });

  it('uses cmd.exe redirection on Windows', async () => {
    await withPlatform('win32', async () => {
      await resolveContainerName(EngineType.Docker, 'neurodeskapp');
    });
    const cmd = execMock.mock.calls[0][0];
    expect(cmd).toContain('>NUL 2>&1');
    expect(cmd).not.toContain('&>/dev/null');
  });

  it('passes a hard timeout so a wedged daemon cannot block startup', async () => {
    await withPlatform('linux', async () => {
      await resolveContainerName(EngineType.Docker, 'neurodeskapp');
    });
    expect(execMock.mock.calls[0][1]).toMatchObject({ timeout: 35000 });
  });

  it('still returns the name when the removal fails (no such container)', async () => {
    mockExecResult(new Error('No such container: neurodeskapp-4444444'));
    await withPlatform('linux', async () => {
      expect(
        await resolveContainerName(EngineType.Docker, 'neurodeskapp', 4444444)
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
    execMock.mockReset();
    mockExecResult(null, '');
  });

  it('never probes for TinyRange', async () => {
    expect(
      await detectSharedHost(EngineType.TinyRange, 'neurodeskapp-1000')
    ).toBe(false);
    expect(execMock).not.toHaveBeenCalled();
  });

  it('falls back to single-user when the probe fails or times out', async () => {
    mockExecResult(new Error('ETIMEDOUT'));
    expect(
      await detectSharedHost(EngineType.Docker, 'neurodeskapp-1000', 'linux')
    ).toBe(false);
  });

  it('runs one probe with a 5s timeout and reports another user', async () => {
    mockExecResult(null, `/neurodeskapp-2000 ${LEGACY_MAC_ADDRESS}\n`);
    expect(
      await detectSharedHost(EngineType.Docker, 'neurodeskapp-1000', 'linux')
    ).toBe(true);
    expect(execMock).toHaveBeenCalledTimes(1);
    expect(execMock.mock.calls[0][1]).toMatchObject({ timeout: 5000 });
  });
});
