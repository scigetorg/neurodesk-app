import { EventEmitter } from 'events';
import { PassThrough } from 'stream';

const mockChild = Object.assign(new EventEmitter(), {
  stdout: new PassThrough(),
  stderr: new PassThrough(),
  kill: jest.fn()
});

jest.mock('child_process', () => ({
  ...jest.requireActual('child_process'),
  exec: jest.fn((_cmd: string, _opts: any, cb?: any) => {
    const callback = typeof _opts === 'function' ? _opts : cb;
    callback?.(null, '', '');
    return mockChild;
  }),
  execFile: jest.fn(() => mockChild),
  execSync: jest.fn(() => ''),
  spawn: jest.fn(() => mockChild)
}));
jest.mock('http', () => ({
  ...jest.requireActual('http'),
  request: jest.fn(() => ({
    on: jest.fn(),
    setTimeout: jest.fn(),
    end: jest.fn()
  }))
}));

import { execFile, spawn } from 'child_process';
import { EngineType, userSettings } from '../config/settings';
import {
  ImageDownloadError,
  JupyterServer,
  LaunchCancelledError
} from '../server';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';

const MINUTE = 60000;
// Set by Electron.
(process as any).resourcesPath = os.tmpdir();

describe('time limits while an image downloads', () => {
  const storageDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'storage-'));
  let failure: Error | undefined;

  function launch(engine: EngineType, port = 57023) {
    const server = new JupyterServer(
      {
        port,
        token: 'test',
        workingDirectory: os.tmpdir(),
        containerConfigName: 'neurodesk'
      },
      null as any
    );
    server.info.engine = engine;
    server.start().catch(error => (failure = error));
    return server;
  }

  async function print(line: string) {
    mockChild.stdout.write(line + '\n');
    await jest.advanceTimersByTimeAsync(0);
  }

  async function wait(minutes: number) {
    for (let elapsed = 0; elapsed < minutes; elapsed += 0.25) {
      await jest.advanceTimersByTimeAsync(MINUTE / 4);
    }
  }

  const downloading = (megabytes: number) =>
    print(`c606c8e8b92d: Downloading [==>  ]  ${megabytes}MB/2800MB`);

  beforeEach(() => {
    failure = undefined;
    mockChild.removeAllListeners();
    mockChild.stdout = new PassThrough();
    mockChild.stderr = new PassThrough();
    jest.spyOn(userSettings, 'getValue').mockReturnValue(storageDirectory);
    jest.useFakeTimers();
  });

  afterAll(() => fs.rmSync(storageDirectory, { recursive: true }));

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('lets a download run for hours while data arrives', async () => {
    launch(EngineType.Docker);
    await print('[neurodesk-app] Image download started');
    for (let received = 1; received <= 30; received++) {
      await downloading(received);
      await wait(8);
    }
    expect(failure).toBeUndefined();
  });

  it('does the same for TinyRange, which prints no markers', async () => {
    launch(EngineType.TinyRange);
    for (let received = 1; received <= 9; received++) {
      await print(
        `https://reg.test/v2/a/blobs/sha256:e32f  9% |█ | (${received}/2800 MB, 1 kB/s)`
      );
      await wait(8);
    }
    expect(failure).toBeUndefined();
  });

  it('stops a download that receives nothing, even while it redraws', async () => {
    launch(EngineType.Docker);
    await print('[neurodesk-app] Image download started');
    await downloading(5);
    await wait(9);
    expect(failure).toBeUndefined();
    await downloading(5);
    await wait(2);
    expect(failure).toBeInstanceOf(ImageDownloadError);
    expect(failure!.message).toContain('No data was received for 10 minutes');
  });

  it('stops when the registry never answers', async () => {
    launch(EngineType.Docker);
    await print('[neurodesk-app] Image download started');
    await wait(11);
    expect(failure).toBeInstanceOf(ImageDownloadError);
  });

  it('waits for an engine that only reports whole layers', async () => {
    launch(EngineType.Docker);
    await print('[neurodesk-app] Image download started');
    await print('c606c8e8b92d: Pulling fs layer');
    await wait(120);
    expect(failure).toBeUndefined();
  });

  it('gives the container the full launch time after a long download', async () => {
    launch(EngineType.Docker);
    await print('[neurodesk-app] Image download started');
    await print('c606c8e8b92d: Pulling fs layer');
    await wait(60);
    await print('[neurodesk-app] Image download finished');
    await wait(39);
    expect(failure).toBeUndefined();
    await wait(2);
    expect(failure).toBeDefined();
    expect(failure).not.toBeInstanceOf(ImageDownloadError);
  });

  it('leaves later sessions alone after a failed download', async () => {
    launch(EngineType.Docker);
    await print('[neurodesk-app] Image download started');
    await downloading(5);
    mockChild.emit('exit', 1, null);
    await wait(1);
    expect(failure).toBeInstanceOf(ImageDownloadError);
    // The next session's container has the same name.
    ((execFile as unknown) as jest.Mock).mockClear();
    await wait(60);
    expect(execFile).not.toHaveBeenCalled();
  });

  it('leaves later sessions alone when closed before Jupyter answers', async () => {
    const server = launch(EngineType.Docker);
    mockChild.emit('exit', 0, null);
    server.stop();
    ((execFile as unknown) as jest.Mock).mockClear();
    await wait(60);
    expect(execFile).not.toHaveBeenCalled();
  });

  describe('when cancelled', () => {
    const engine = (execFile as unknown) as jest.Mock;
    const removals = () =>
      engine.mock.calls.filter(([command]) => command.includes(' rm -f '));

    // Finishes the container removal that stop() asked for.
    async function finishRemoval(error: Error | null = null) {
      removals()[0][2](error, '', '');
      await wait(1);
    }

    beforeEach(() => engine.mockClear());

    it.each([
      ['with success', 0, null],
      ['with an error', 1, null],
      ['on the signal', null, 'SIGTERM']
    ])('ends the launch when the script exits %s', async (_, code, signal) => {
      const server = launch(EngineType.Docker);
      await print('[neurodesk-app] Image download started');
      const stopped = server.stop();
      mockChild.emit('exit', code, signal);
      await finishRemoval();
      await stopped;
      expect(failure).toBeInstanceOf(LaunchCancelledError);
      await wait(60);
      expect(removals()).toHaveLength(1);
    });

    it('ends the launch when the script had already exited', async () => {
      const server = launch(EngineType.Docker);
      await print('[neurodesk-app] Container started: neurodeskapp');
      mockChild.emit('exit', 0, null);
      server.stop();
      await finishRemoval();
      expect(failure).toBeInstanceOf(LaunchCancelledError);
    });

    it('waits for the container removal, as the next launch reuses its name', async () => {
      const server = launch(EngineType.Docker);
      await print('[neurodesk-app] Image download started');
      server.stop();
      mockChild.emit('exit', null, 'SIGTERM');
      await wait(0.25);
      expect(failure).toBeUndefined();
      await finishRemoval();
      expect(failure).toBeInstanceOf(LaunchCancelledError);
    });

    it('ends the launch and reports a removal that failed', async () => {
      const server = launch(EngineType.Docker);
      await print('[neurodesk-app] Image download started');
      const stopped = expect(server.stop()).rejects.toThrow('no engine');
      await finishRemoval(new Error('no engine'));
      await stopped;
      expect(failure).not.toBeInstanceOf(LaunchCancelledError);
      expect(String(failure)).toContain('no engine');
    });

    it('does not start the script when cancelled before it runs', async () => {
      const spawned = (spawn as unknown) as jest.Mock;
      spawned.mockClear();
      const server = launch(EngineType.Docker, 0);
      await server.stop();
      jest.useRealTimers();
      await new Promise(resolve => setTimeout(resolve, 200));
      expect(failure).toBeInstanceOf(LaunchCancelledError);
      expect(spawned).not.toHaveBeenCalled();
    });
  });

  it('stops at a round size, which Docker prints without decimals', async () => {
    launch(EngineType.Docker);
    await print('[neurodesk-app] Image download started');
    await print('c606c8e8b92d: Downloading [==>  ]  2GB/5.2GB');
    await wait(11);
    expect(failure).toBeInstanceOf(ImageDownloadError);
  });

  it('reports a reason that arrives after the script has ended', async () => {
    launch(EngineType.Docker);
    await print('[neurodesk-app] Image download started');
    mockChild.emit('exit', 1, null);
    mockChild.stderr.write('toomanyrequests: rate limit');
    await jest.advanceTimersByTimeAsync(0);
    mockChild.emit('close', 1, null);
    await jest.advanceTimersByTimeAsync(0);
    expect(failure).toBeInstanceOf(ImageDownloadError);
    expect(failure!.message).toBe('toomanyrequests: rate limit');
  });

  it('does not wait for a process that holds the output open', async () => {
    launch(EngineType.Docker);
    await print('[neurodesk-app] Image download started');
    mockChild.emit('exit', 1, null);
    await wait(0.25);
    expect(failure).toBeInstanceOf(ImageDownloadError);
  });

  it('handles a failure once when the time limit passes after the script ended', async () => {
    launch(EngineType.Docker);
    await print('[neurodesk-app] Image download started');
    await jest.advanceTimersByTimeAsync(10 * MINUTE - 1500);
    ((execFile as unknown) as jest.Mock).mockClear();
    mockChild.emit('exit', 1, null);
    await wait(1);
    expect(failure).toBeInstanceOf(ImageDownloadError);
    expect(execFile).toHaveBeenCalledTimes(1);
  });

  it('shows only what TinyRange said after the download began', async () => {
    launch(EngineType.TinyRange);
    // Windows prints the script first.
    await print('C:\\Temp> tinyrange.exe login --oci docker.io/vnmd/a:1');
    mockChild.stderr.write(
      'https://reg.test/v2/a/blobs/sha256:e32f  9% |█ | (100/2800 MB, 1 kB/s)\r' +
        'level=ERROR msg=fatal err="unexpected EOF"\n'
    );
    await jest.advanceTimersByTimeAsync(0);
    mockChild.emit('exit', 1, null);
    await wait(1);
    expect(failure).toBeInstanceOf(ImageDownloadError);
    expect(failure!.message).toBe('level=ERROR msg=fatal err="unexpected EOF"');
  });

  it('leaves the progress view alone once Jupyter answers', async () => {
    const view = { setProgress: jest.fn(), setChildProcessLog: jest.fn() };
    const request = (http.request as unknown) as jest.Mock;
    const original = request.getMockImplementation();
    request.mockImplementation((_url, onResponse) => {
      onResponse({ statusCode: 200, resume: jest.fn() });
      return { on: jest.fn(), setTimeout: jest.fn(), end: jest.fn() };
    });
    const server = launch(EngineType.TinyRange);
    (server as any)._progressView = view;
    await wait(1);
    request.mockImplementation(original!);
    await expect(server.started).resolves.toBe(true);
    await print(
      'https://reg.test/v2/a/blobs/sha256:e32f  9% |█ | (100/2800 MB, 1 kB/s)'
    );
    expect(view.setProgress).not.toHaveBeenCalled();
    expect(view.setChildProcessLog).toHaveBeenCalled();
  });

  it('ignores the script text that Windows prints', async () => {
    launch(EngineType.Docker);
    await print('    echo [neurodesk-app] Image download started');
    await wait(11);
    expect(failure).toBeUndefined();
  });

  it('notices the end of the download when the message is split', async () => {
    launch(EngineType.Docker);
    await print('[neurodesk-app] Image download started');
    await print('c606c8e8b92d: Pulling fs layer');
    mockChild.stdout.write('[neurodesk-app] Image down');
    await print('load finished');
    await wait(41);
    expect(failure).toBeDefined();
    expect(failure).not.toBeInstanceOf(ImageDownloadError);
  });

  it('reports why the engine could not download the image', async () => {
    launch(EngineType.Docker);
    await print('[neurodesk-app] Image download started');
    await print('Error: no space left on device');
    mockChild.emit('exit', 1, null);
    await wait(1);
    expect(failure).toBeInstanceOf(ImageDownloadError);
    expect(failure!.message).toContain('no space left on device');
  });
});
