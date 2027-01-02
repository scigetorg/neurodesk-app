jest.mock('child_process', () => ({
  ...jest.requireActual('child_process'),
  execFile: jest.fn()
}));

import * as os from 'os';
import { EngineType } from '../config/settings';
import { DesktopRunningError, JupyterServer } from '../server';

const { execFile: run } = jest.requireMock<{ execFile: jest.Mock }>(
  'child_process'
);
const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;

// Stand in for a running launcher. The script tests exercise real process
// groups, but cannot safely force a PID to be reused or taskkill to fail.
function runningServer(engine: EngineType, launcher = {}) {
  const server = new JupyterServer(
    {
      workingDirectory: os.tmpdir(),
      containerConfigName: 'neurodesk'
    },
    null
  );
  server.info.engine = engine;
  server.info.containerName = 'neurodeskapp';
  Object.assign(server, {
    _launch: { label: 'this-launch' },
    _nbServer: launcher
  });
  return server;
}

describe('JupyterServer.stop', () => {
  afterEach(() => {
    Object.defineProperty(process, 'platform', platform);
    jest.useRealTimers();
    jest.restoreAllMocks();
    run.mockReset();
  });

  it('makes concurrent callers wait for a single removal', async () => {
    const server = runningServer(EngineType.Docker);
    const onStop = jest.fn();
    const first = server.stop().then(onStop);
    const second = server.stop().then(onStop);
    await new Promise(resolve => setImmediate(resolve));
    expect(run).toHaveBeenCalledTimes(1);
    expect(server.stopped).toBe(false);
    expect(onStop).not.toHaveBeenCalled();

    run.mock.calls[0][2](null, '', '');
    await Promise.all([first, second]);
    expect(server.stopped).toBe(true);
    expect(onStop).toHaveBeenCalledTimes(2);
  });

  it.each([
    [EngineType.Docker, 'No such container: neurodeskapp'],
    [EngineType.Podman, 'no container with name or ID "neurodeskapp" found']
  ])(
    'handles a container disappearing between listing and removal with %s',
    async (engine, message) => {
      const server = runningServer(engine as EngineType);
      run.mockImplementation((_cmd, _opts, done) =>
        done(new Error('exit code 1'), '', message)
      );
      await server.stop();
      expect(server.stopped).toBe(true);
      expect(run.mock.calls[0][0]).toContain(`${engine} rm -f`);
    }
  );

  it('checks for a late container after the Windows launcher exits', async () => {
    const launcher = { pid: 1234, exitCode: null as number | null };
    const server = runningServer(EngineType.Podman, launcher);
    Object.defineProperty(process, 'platform', { value: 'win32' });
    jest.useFakeTimers();
    run.mockImplementation((_cmd, _opts, done) => done(null, '', ''));
    const stopped = server.stop();
    await jest.advanceTimersByTimeAsync(100);
    expect(run).toHaveBeenCalledTimes(1);
    expect(run.mock.calls[0][0]).toMatch(
      /^taskkill \/PID 1234 \/T \/F .*podman ps/
    );

    launcher.exitCode = 1;
    await jest.advanceTimersByTimeAsync(100);
    await stopped;
    expect(run).toHaveBeenCalledTimes(2);
    const [second] = run.mock.calls[1];
    expect(second).not.toContain('taskkill');
    expect(second).toContain('podman ps -aq --filter "label=this-launch"');
    expect(second).toContain('podman rm -f %i');
  });

  it('reports a failed removal and leaves a reused process ID alone on retry', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux' });
    let groupExists = true;
    jest.spyOn(process, 'kill').mockImplementation(() => {
      if (!groupExists) throw new Error('ESRCH');
      return true;
    });
    const server = runningServer(EngineType.Docker, { pid: 4242 });
    run.mockImplementationOnce((_cmd, _opts, done) => {
      groupExists = false;
      done(new Error('engine unavailable'), '', 'Cannot connect');
    });
    await expect(server.stop()).rejects.toThrow(
      'may still be running. Cannot connect'
    );
    expect(server.stopped).toBe(false);
    expect(run.mock.calls[0][0]).toContain('kill -TERM -- -4242');

    groupExists = true;
    run.mockImplementationOnce((_cmd, _opts, done) => done(null, '', ''));
    await server.stop();
    expect(server.stopped).toBe(true);
    expect(run.mock.calls[1][0]).not.toContain('kill');
    expect(run.mock.calls[1][0]).toContain('docker rm -f');
  });

  it('keeps a desktop reserved when taskkill fails until the launcher really exits', async () => {
    const launcher = { pid: 1234, exitCode: null as number | null };
    const server = runningServer(EngineType.Docker, launcher);
    Object.defineProperty(process, 'platform', { value: 'win32' });
    jest.useFakeTimers();
    run.mockImplementation((_cmd, _opts, done) => done(null, '', ''));
    const failed = expect(server.stop()).rejects.toThrow(DesktopRunningError);
    await jest.advanceTimersByTimeAsync(1000);
    await failed;
    expect(server.stopped).toBe(false);
    launcher.exitCode = 1;
    await server.stop();
    expect(server.stopped).toBe(true);
  });
});
