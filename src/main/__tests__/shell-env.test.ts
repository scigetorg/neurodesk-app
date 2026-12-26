import { EventEmitter } from 'events';

jest.mock('child_process', () => ({
  ...jest.requireActual('child_process'),
  spawn: jest.fn()
}));

import { spawn } from 'child_process';
import {
  extractPathMarker,
  getFallbackPathEntries,
  mergePathEntries,
  probeLoginShellPath
} from '../shellEnv';

const spawnMock = (spawn as unknown) as jest.Mock;

describe('shellEnv', () => {
  beforeEach(() => {
    spawnMock.mockReset();
  });

  it('extracts PATH between sentinel markers ignoring shell profile noise', () => {
    const stdout =
      'Welcome to zsh\n__SCIGET_PATH_START__/opt/homebrew/bin:/usr/bin__SCIGET_PATH_END__\nbye';
    expect(extractPathMarker(stdout)).toBe('/opt/homebrew/bin:/usr/bin');
    expect(extractPathMarker('no markers here')).toBeNull();
  });

  it('merges PATH entries preserving order and deduplicating', () => {
    const merged = mergePathEntries(
      '/custom/bin:/usr/bin',
      ['/opt/homebrew/bin', '/usr/bin', '/usr/local/bin'],
      ':'
    );
    expect(merged).toBe(
      '/custom/bin:/usr/bin:/opt/homebrew/bin:/usr/local/bin'
    );
  });

  it('includes Homebrew and Docker bin directories on macOS fallback', () => {
    const mac = getFallbackPathEntries('darwin', '/Users/alice');
    expect(mac).toContain('/opt/homebrew/bin');
    expect(mac).toContain('/usr/local/bin');
    expect(mac.some(p => p.endsWith('bin') && p.includes('.docker'))).toBe(
      true
    );

    expect(getFallbackPathEntries('win32', 'C:\\Users\\alice')).toEqual([]);
  });

  it('kills a hanging shell probe with SIGKILL and resolves null on timeout', async () => {
    jest.useFakeTimers();
    const fakeChild = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      kill: jest.fn()
    });
    spawnMock.mockReturnValue(fakeChild);
    try {
      const promise = probeLoginShellPath('/bin/bash', 5000);
      await jest.advanceTimersByTimeAsync(5000);
      await expect(promise).resolves.toBeNull();
      expect(fakeChild.kill).toHaveBeenCalledWith('SIGKILL');
      expect(spawnMock).toHaveBeenCalledWith(
        '/bin/bash',
        expect.any(Array),
        expect.objectContaining({ stdio: ['ignore', 'pipe', 'ignore'] })
      );
    } finally {
      jest.useRealTimers();
    }
  });
});
