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
    (server as any)._nbServer = {};

    const stopped = server.stop();
    let settled = false;
    stopped.then(() => {
      settled = true;
    });

    expect(server.stop()).toBe(stopped);
    expect(execFileMock).toHaveBeenCalledTimes(1);
    expect(execFileMock.mock.calls[0][0]).toBe('docker rm -f neurodeskapp');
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
    (server as any)._nbServer = {};

    await expect(server.stop()).rejects.toThrow(
      'may still be running. Cannot connect to daemon'
    );
    expect(execFileMock.mock.calls[0][0]).toBe('podman rm -f neurodeskapp');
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
    (server as any)._nbServer = {};

    await expect(server.stop()).resolves.toBeUndefined();
  });

  it('removes the container after stopping the launcher on Windows', async () => {
    execFileMock.mockImplementation((command, _options, callback) => {
      if (command === 'podman rm -f neurodeskapp') {
        callback(null, '', '');
      } else {
        setTimeout(() => {
          ended = execFileMock.mock.calls.length === 1;
          (server as any)._nbServer.exitCode = 1;
          (execFileMock.mock.calls[0] as any)[3]();
        });
      }
    });
    let ended = false;

    const server = Object.create(JupyterServer.prototype) as JupyterServer;
    (server as any)._info = {
      engine: EngineType.Podman,
      containerName: 'neurodeskapp'
    };
    (server as any)._nbServer = { pid: 1234, exitCode: null };

    const original = Object.getOwnPropertyDescriptor(process, 'platform');
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      await server.stop();
    } finally {
      if (original) {
        Object.defineProperty(process, 'platform', original);
      }
    }

    expect(ended).toBe(true);
    expect(execFileMock.mock.calls.map(call => call[0])).toEqual([
      'taskkill',
      'podman rm -f neurodeskapp'
    ]);
  });

  it('counts as running while the launcher cannot be ended on Windows', async () => {
    const launcher = { pid: 1234, exitCode: null as number | null };
    execFileMock.mockImplementation((...args) => {
      const [callback] = args.slice(-1);
      callback(args[0] === 'taskkill' ? new Error('timeout') : null, '', '');
    });
    const server = Object.create(JupyterServer.prototype) as JupyterServer;
    (server as any)._info = {
      engine: EngineType.Docker,
      containerName: 'neurodeskapp'
    };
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
