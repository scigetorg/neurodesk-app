jest.mock('child_process', () => ({
  ...jest.requireActual('child_process'),
  exec: jest.fn()
}));

import { exec } from 'child_process';
import { EngineType } from '../config/settings';
import {
  detectSharedHost,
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

beforeEach(() => {
  execMock
    .mockReset()
    .mockImplementation((_cmd, _opts, done) => done(null, '', ''));
});

describe('resolveContainerName', () => {
  it.each([
    [
      'linux',
      EngineType.Docker,
      'timeout 30 docker rm -f neurodeskapp-4444444 &>/dev/null'
    ],
    [
      'darwin',
      EngineType.Podman,
      'podman rm -f neurodeskapp-4444444 &>/dev/null'
    ]
  ] as const)(
    'only removes the current user’s stale container on %s',
    async (platform, engine, command) => {
      await withPlatform(platform, async () => {
        const name = await resolveContainerName(
          engine,
          'neurodeskapp',
          4444444
        );
        expect(name).toBe('neurodeskapp-4444444');
        expect(execMock).toHaveBeenCalledTimes(1);
        const [removal, options] = execMock.mock.calls[0];
        expect(removal).toBe(command);
        expect(options.timeout).toBe(35000);
      });
    }
  );

  it('reuses the sanitized Windows name when no previous desktop exists', async () => {
    await withPlatform('win32', async () => {
      execMock.mockImplementationOnce((_cmd, _opts, done) =>
        done(new Error('No such container'))
      );
      const name = await resolveContainerName(
        EngineType.Docker,
        'neurodeskapp',
        'DOMAIN\\Jane Doe'
      );
      expect(name).toBe('neurodeskapp-DOMAIN-Jane-Doe');
      expect(execMock.mock.calls[0][0]).toBe(`docker rm -f ${name} >NUL 2>&1`);
    });
  });
});

describe('detectSharedHost', () => {
  it('runs one probe with a 5s timeout and reports another user', async () => {
    execMock.mockImplementationOnce((_cmd, _opts, done) =>
      done(null, `/neurodeskapp-2000 ${LEGACY_MAC_ADDRESS}\n`, '')
    );
    expect(
      await detectSharedHost(EngineType.Docker, 'neurodeskapp-1000', 'linux')
    ).toBe(true);
    expect(execMock).toHaveBeenCalledTimes(1);
    expect(execMock.mock.calls[0][1]).toMatchObject({ timeout: 5000 });
  });
});
