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
  execFileSync: jest.fn(() => ''),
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

import { execFile } from 'child_process';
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

  function launch(engine: EngineType, view: any = null) {
    const server = new JupyterServer(
      {
        port: 57023,
        token: 'test',
        workingDirectory: os.tmpdir(),
        containerConfigName: 'neurodesk'
      },
      view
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
    await jest.advanceTimersByTimeAsync(MINUTE * minutes);
  }

  const downloading = (megabytes: number) =>
    print(`c606c8e8b92d: Downloading [==>  ]  ${megabytes}MB/2800MB`);

  beforeEach(() => {
    jest.clearAllMocks();
    failure = undefined;
    jest
      .spyOn(jest.requireActual('os'), 'tmpdir')
      .mockReturnValue(storageDirectory);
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
    const view = { setProgress: jest.fn(), setChildProcessLog: jest.fn() };
    launch(EngineType.Docker, view);
    await print('[neurodesk-app] Image download started');
    for (let received = 1; received <= 30; received++) {
      await downloading(received);
      await wait(8);
    }
    expect(failure).toBeUndefined();
    expect(view.setProgress).toHaveBeenLastCalledWith(
      expect.stringContaining('Downloading image'),
      expect.stringContaining('30 MB received'),
      true
    );
  });

  it('tracks and eventually times out a stalled TinyRange download without markers', async () => {
    launch(EngineType.TinyRange);
    for (let received = 1; received <= 9; received++) {
      await print(
        `https://reg.test/v2/a/blobs/sha256:e32f  9% |█ | (${received}/2800 MB, 1 kB/s)`
      );
      await wait(8);
    }
    expect(failure).toBeUndefined();
    await wait(3);
    expect(failure).toBeInstanceOf(ImageDownloadError);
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

  it('excludes time asleep but still limits the wait for the registry after wake', async () => {
    launch(EngineType.Docker);
    await print('[neurodesk-app] Image download started');
    await wait(6);
    jest.setSystemTime(Date.now() + 60 * MINUTE);
    await wait(3);
    expect(failure).toBeUndefined();
    await wait(2);
    expect(failure).toBeInstanceOf(ImageDownloadError);
  });

  it('allows Jupyter its own startup time when the container starts near the deadline', async () => {
    launch(EngineType.Docker);
    await wait(39);
    await print('[neurodesk-app] Container started: neurodeskapp');
    await wait(9);
    expect(failure).toBeUndefined();
    await wait(2);
    expect(failure?.message).toContain('Failed to launch container');
  });

  it('gives the container the full launch time after a long download', async () => {
    launch(EngineType.Docker);
    await print('[neurodesk-app] Image download started');
    await print('c606c8e8b92d: Pulling fs layer');
    // Whole-layer progress cannot detect a stalled download.
    await wait(120);
    expect(failure).toBeUndefined();
    mockChild.stdout.write('[neurodesk-app] Image down');
    await print('load finished');
    await wait(39);
    expect(failure).toBeUndefined();
    await wait(2);
    expect(failure?.message).toContain('Failed to launch container');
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

    it('waits for removal despite the script exiting on a signal, without a late second removal', async () => {
      const server = launch(EngineType.Docker);
      await print('[neurodesk-app] Image download started');
      const stopped = server.stop();
      mockChild.emit('exit', null, 'SIGTERM');
      await wait(0.25);
      expect(failure).toBeUndefined();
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
      mockChild.emit('close', 0, null);
      const stopped = server.stop();
      await finishRemoval();
      await stopped;
      expect(failure).toBeInstanceOf(LaunchCancelledError);
      await wait(60);
      expect(removals()).toHaveLength(1);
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
    expect(execFile).toHaveBeenCalledTimes(1);
    await wait(60);
    expect(execFile).toHaveBeenCalledTimes(1);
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
    request.mockImplementationOnce((_url, onResponse) => {
      onResponse({ statusCode: 200, resume: jest.fn() });
      return { on: jest.fn(), setTimeout: jest.fn(), end: jest.fn() };
    });
    const server = launch(EngineType.TinyRange, view);
    await wait(1);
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
