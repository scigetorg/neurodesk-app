jest.mock('child_process', () => ({
  ...jest.requireActual('child_process'),
  execFile: jest.fn()
}));

import { execFile } from 'child_process';
import { EngineType } from '../config/settings';
import { JupyterServer } from '../server';

const execFileMock = execFile as jest.Mock;

describe('JupyterServer.stop', () => {
  beforeEach(() => {
    execFileMock.mockReset();
  });

  it('waits for container removal without requesting shutdown over HTTP', async () => {
    let finishRemoval: (error: Error | null) => void;
    execFileMock.mockImplementation((_command, _options, callback) => {
      finishRemoval = callback;
    });

    const server = Object.create(JupyterServer.prototype) as JupyterServer;
    (server as any)._info = {
      engine: EngineType.Docker,
      containerName: 'neurodeskapp',
      url: new URL('http://127.0.0.1:57023/lab')
    };
    (server as any)._launch = { label: 'this-launch' };
    (server as any)._nbServer = {};

    const stopped = server.stop();
    let settled = false;
    stopped.then(() => {
      settled = true;
    });

    expect(server.stop()).toBe(stopped);
    expect(execFileMock).toHaveBeenCalledTimes(1);
    expect(execFileMock.mock.calls[0][0]).toMatch(
      /^ids=\$\(docker ps -aq --filter "label=this-launch"\) && .*docker rm -f \$ids/
    );
    await Promise.resolve();
    expect(settled).toBe(false);

    finishRemoval(null);
    await stopped;
    expect(settled).toBe(true);
    expect((server as any)._stopping).toBe(true);
  });

  it('reports a container-engine failure during removal', async () => {
    execFileMock.mockImplementation((_command, _options, callback) => {
      callback(new Error('engine unavailable'), '', 'Cannot connect to daemon');
    });

    const server = Object.create(JupyterServer.prototype) as JupyterServer;
    (server as any)._info = {
      engine: EngineType.Podman,
      containerName: 'neurodeskapp'
    };
    (server as any)._launch = { label: 'this-launch' };
    (server as any)._nbServer = {};

    await expect(server.stop()).rejects.toThrow(
      'may still be running. Cannot connect to daemon'
    );
    expect(execFileMock.mock.calls[0][0]).toContain('podman rm -f $ids');
  });

  it('accepts a container already removed during shutdown', async () => {
    execFileMock.mockImplementation((_command, _options, callback) => {
      callback(new Error('exit code 1'), '', 'No such container: neurodeskapp');
    });

    const server = Object.create(JupyterServer.prototype) as JupyterServer;
    (server as any)._info = {
      engine: EngineType.Docker,
      containerName: 'neurodeskapp'
    };
    (server as any)._launch = { label: 'this-launch' };
    (server as any)._nbServer = {};

    await expect(server.stop()).resolves.toBeUndefined();
  });

  it('removes the container after stopping the launcher on Windows', async () => {
    const launcher = { pid: 1234, exitCode: null as number | null };
    execFileMock.mockImplementation((_command, _options, callback) => {
      setTimeout(() => (launcher.exitCode = 1), 100);
      callback(null, '', '');
    });

    const server = Object.create(JupyterServer.prototype) as JupyterServer;
    (server as any)._info = {
      engine: EngineType.Podman,
      containerName: 'neurodeskapp'
    };
    (server as any)._launch = { label: 'this-launch' };
    (server as any)._nbServer = launcher;

    const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      await server.stop();
    } finally {
      Object.defineProperty(process, 'platform', original);
    }

    const removal =
      `(for /f %i in ('podman ps -aq --filter "label=this-launch" ` +
      "^|^| echo failed') do (if %i==failed (exit 1) else " +
      '(podman rm -f %i || exit 1))) & exit 0';
    expect(execFileMock.mock.calls.map(call => call[0])).toEqual([
      `taskkill /PID 1234 /T /F >NUL 2>&1 & ${removal}`,
      // The script may have started the container after a failed taskkill.
      removal
    ]);
  });

  it('leaves a process ID alone once the launcher has ended', async () => {
    let groupExists = true;
    const kill = jest.spyOn(process, 'kill').mockImplementation(() => {
      if (!groupExists) {
        throw new Error('ESRCH');
      }
      return true;
    });
    const server = Object.create(JupyterServer.prototype) as JupyterServer;
    (server as any)._info = {
      engine: EngineType.Docker,
      containerName: 'neurodeskapp'
    };
    (server as any)._launch = { label: 'this-launch' };
    (server as any)._nbServer = { pid: 4242 };
    try {
      execFileMock.mockImplementationOnce((_command, _options, callback) => {
        groupExists = false;
        callback(new Error('engine unavailable'), '', 'Cannot connect');
      });
      await expect(server.stop()).rejects.toThrow('Cannot connect');
      // Another program has the process ID now.
      groupExists = true;
      execFileMock.mockImplementation((_command, _options, callback) =>
        callback(null, '', '')
      );
      await server.stop();
      const commands = execFileMock.mock.calls.map(call => call[0]);
      expect(commands).toHaveLength(2);
      expect(commands[0]).toContain('kill -TERM -- -4242');
      expect(commands[1]).not.toContain('kill');
    } finally {
      kill.mockRestore();
    }
  });

  it('counts as running while the launcher cannot be ended on Windows', async () => {
    const launcher = { pid: 1234, exitCode: null as number | null };
    execFileMock.mockImplementation((...args) => {
      const [callback] = args.slice(-1);
      callback(null, '', '');
    });
    const server = Object.create(JupyterServer.prototype) as JupyterServer;
    (server as any)._info = {
      engine: EngineType.Docker,
      containerName: 'neurodeskapp'
    };
    (server as any)._launch = { label: 'this-launch' };
    (server as any)._nbServer = launcher;

    const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      await expect(server.stop()).rejects.toThrow('could not be stopped');
      expect(server.stopped).not.toBe(true);
      launcher.exitCode = 1;
      await server.stop();
      expect(server.stopped).toBe(true);
    } finally {
      Object.defineProperty(process, 'platform', original);
    }
  });
});
