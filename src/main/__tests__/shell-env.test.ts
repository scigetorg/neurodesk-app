import { spawn } from 'child_process';
import { EventEmitter } from 'events';
import {
  ensureShellEnvReady,
  resetShellEnvDiscoveryForTests,
  startShellEnvDiscovery
} from '../shellEnv';

jest.mock('child_process', () => ({
  ...jest.requireActual('child_process'),
  spawn: jest.fn()
}));

const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;

describe('PATH discovery for desktop launches', () => {
  let shell: EventEmitter & { stdout: EventEmitter; kill: jest.Mock };
  beforeEach(() => {
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    jest.replaceProperty(process, 'env', {
      ...process.env,
      SHELL: '/bin/zsh',
      PATH: '/custom/bin:/usr/bin'
    });
    jest
      .spyOn(jest.requireActual('os'), 'homedir')
      .mockReturnValue('/Users/alice');
    shell = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      kill: jest.fn()
    });
    (spawn as jest.Mock).mockReset().mockReturnValue(shell);
  });

  afterEach(() => {
    resetShellEnvDiscoveryForTests();
    Object.defineProperty(process, 'platform', platform);
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('makes fallbacks available immediately, then gives the login shell priority for all waiting launches', async () => {
    const first = startShellEnvDiscovery();
    const another = startShellEnvDiscovery();
    const ready = jest.fn();
    const launch = ensureShellEnvReady().then(ready);
    await new Promise(resolve => setImmediate(resolve));
    expect(ready).not.toHaveBeenCalled();
    expect(spawn).toHaveBeenCalledTimes(1);
    expect(spawn).toHaveBeenCalledWith(
      '/bin/zsh',
      expect.any(Array),
      expect.objectContaining({
        stdio: ['ignore', 'pipe', 'ignore']
      })
    );
    const fallback = process.env.PATH!.split(':');
    expect(fallback).toEqual(
      expect.arrayContaining([
        '/opt/homebrew/bin',
        '/usr/local/bin',
        '/Users/alice/.docker/bin'
      ])
    );

    shell.stdout.emit('data', 'Welcome to zsh\n__SCIGET_PATH_STA');
    shell.stdout.emit(
      'data',
      'RT__/tools/bin:/usr/bin:/tools/bin:__SCIGET_PATH_END__\nbye'
    );
    shell.emit('close', 0);
    await Promise.all([first, another, launch]);
    const entries = process.env.PATH!.split(':');
    expect(entries.slice(0, 3)).toEqual([
      '/tools/bin',
      '/usr/bin',
      '/custom/bin'
    ]);
    expect(entries).toEqual([
      ...new Set(['/tools/bin', '/usr/bin', ...fallback])
    ]);
  });

  it('kills a stalled probe, unblocks launch and ignores any late shell output', async () => {
    jest.useFakeTimers();
    const probing = startShellEnvDiscovery(5000);
    const launch = ensureShellEnvReady();
    const fallback = process.env.PATH;
    await jest.advanceTimersByTimeAsync(5000);
    await Promise.all([probing, launch]);
    expect(shell.kill).toHaveBeenCalledWith('SIGKILL');
    shell.stdout.emit(
      'data',
      '__SCIGET_PATH_START__/late/bin__SCIGET_PATH_END__'
    );
    shell.emit('close', 0);
    expect(process.env.PATH).toBe(fallback);
  });
});
