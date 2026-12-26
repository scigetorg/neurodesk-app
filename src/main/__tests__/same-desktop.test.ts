/** A launch must not end a desktop that runs in another window. */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  EngineType,
  SettingType,
  UserSettings,
  userSettings
} from '../config/settings';
import * as containerCatalog from '../config/catalogInstance';
import {
  getUserScopedContainerName,
  JupyterServer,
  JupyterServerFactory,
  LaunchCancelledError
} from '../server';
import { SessionWindow } from '../sessionwindow/sessionwindow';

jest.mock('child_process', () => ({
  ...jest.requireActual('child_process'),
  exec: jest.fn((_cmd: string, _opts: any, cb?: any) => {
    const callback = typeof _opts === 'function' ? _opts : cb;
    callback?.(null, '', '');
    return {};
  }),
  execFile: jest.fn()
}));
jest.mock('../../package.json', () => ({ version: 'test' }), { virtual: true });
import { execFile } from 'child_process';

const flush = () => new Promise(resolve => setImmediate(resolve));
const options = { workingDirectory: '/', containerConfigName: 'neurodesk' };

describe('two launches of one desktop', () => {
  let removals: ((error?: Error) => void)[];
  let factory: JupyterServerFactory;
  let start: jest.SpyInstance;
  let folder: string;
  const writeSettings = (settings: any) =>
    fs.writeFileSync(
      path.join(folder, 'settings.json'),
      JSON.stringify(settings)
    );

  beforeEach(() => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'same-desktop-'));
    jest
      .spyOn(UserSettings.prototype as any, '_getUserSettingsPath')
      .mockImplementation(() => path.join(folder, 'settings.json'));
    removals = [];
    (execFile as any).mockImplementation(
      (_command: string, _options: any, callback: any) => {
        removals.push(error => callback(error ?? null, '', ''));
      }
    );
    start = jest
      .spyOn(JupyterServer.prototype, 'start')
      .mockImplementation(function (this: any) {
        this._nbServer = {
          kill: jest.fn(),
          removeAllListeners: jest.fn()
        };
        this._info.containerName = getUserScopedContainerName(
          this.containerEntry.containerName
        );
        return new Promise(() => undefined);
      });
    factory = new JupyterServerFactory();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    fs.rmSync(folder, { recursive: true });
  });

  it('leaves a desktop alone that another window uses', async () => {
    await factory.createServer(options);
    await expect(factory.createServer(options)).rejects.toThrow(
      'already running in another window'
    );
    expect(start).toHaveBeenCalledTimes(1);
    expect(removals).toHaveLength(0);
  });

  it('starts again only after the old container is removed', async () => {
    const first = await factory.createServer(options);
    first.server.stop();
    const second = factory.createServer(options);
    await flush();
    expect(start).toHaveBeenCalledTimes(1);
    removals[0]();
    await second;
    expect(start).toHaveBeenCalledTimes(2);
  });

  it.each(['the window is closed', 'the app quits'])(
    'starts nothing after the wait if %s',
    async reason => {
      const first = await factory.createServer(options);
      first.server.stop();
      let isWanted = true;
      const second = factory.createServer(options, undefined, () => {
        if (!isWanted) {
          throw new LaunchCancelledError('The launch was cancelled');
        }
      });
      await flush();
      if (reason === 'the app quits') {
        void factory.dispose();
      } else {
        isWanted = false;
      }
      removals.forEach(remove => remove());
      await expect(second).rejects.toThrow('cancelled');
      expect(start).toHaveBeenCalledTimes(1);
    }
  );

  it('ends the desktop of a window that goes back to the welcome page', async () => {
    const handlers: Record<string, (event: any) => Promise<void> | void> = {};
    const sender = {};
    const window: any = {
      _evm: {
        registerEventHandler: (name: string, fn: any) => {
          handlers[name] = fn;
        }
      },
      _window: { on: jest.fn(), isDestroyed: () => false },
      _progressView: { view: { view: { webContents: sender } } },
      _setProgress: jest.fn(),
      _closeSession: jest.fn(),
      _showWelcomeView: jest.fn(),
      _server: {}
    };
    (SessionWindow.prototype as any)._registerListeners.call(window);
    await handlers['show-welcome-view']({ sender });
    expect(window._closeSession).toHaveBeenCalled();
    expect(window._showWelcomeView).not.toHaveBeenCalled();
  });

  it.each(['local', 'remote'])(
    'keeps a %s session that starts while the old one is stopping',
    async type => {
      let finish: () => void;
      const window: any = {
        _labView: null,
        _server: {
          server: { stop: () => new Promise<void>(done => (finish = done)) }
        },
        _window: {
          contentView: { removeChildView: jest.fn() },
          isDestroyed: () => false
        },
        _wsSettings: { save: jest.fn() }
      };
      const disposed = (SessionWindow.prototype as any)._disposeSession.call(
        window
      );
      if (type === 'local') {
        window._server = {};
      }
      const server = type === 'local' ? window._server : null;
      const labView = (window._labView = { dispose: jest.fn(), view: {} });
      finish();
      await disposed;
      expect(labView.dispose).not.toHaveBeenCalled();
      expect(window).toMatchObject({ _labView: labView, _server: server });
    }
  );

  it('shows nothing more in a window that is closed', () => {
    const window: any = {
      _progressView: { setProgress: jest.fn() },
      _window: { isDestroyed: () => true }
    };
    for (const show of ['_showProgressView', '_setProgress']) {
      (SessionWindow.prototype as any)[show].call(window, 'Failed');
    }
    expect(window._progressView.setProgress).not.toHaveBeenCalled();
  });

  it('finds a running desktop whose catalog entry was renamed', async () => {
    const entry = jest.spyOn(containerCatalog, 'requireContainerEntry');
    await factory.createServer(options);
    entry.mockImplementation(name => {
      if (name === 'neurodesk') {
        throw new Error('unknown');
      }
      return { containerName: 'neurodeskapp' } as any;
    });
    await expect(
      factory.createServer({ ...options, containerConfigName: 'renamed' })
    ).rejects.toThrow('already running in another window');
  });

  it('goes by the engine in the settings file, as the launch does', async () => {
    await factory.createServer(options);
    writeSettings({ engineType: EngineType.Podman });
    expect(userSettings.getValue(SettingType.engineType)).toBe(
      EngineType.Docker
    );

    const other = await factory.createServer(options);
    expect(other.server.info.engine).toBe(EngineType.Podman);
    await expect(factory.createServer(options)).rejects.toThrow(
      'already running in another window'
    );
    expect(start).toHaveBeenCalledTimes(2);
  });

  it('lets only one of two waiting launches go on', async () => {
    const first = await factory.createServer(options);
    first.server.stop();
    const results = Promise.allSettled([
      factory.createServer(options),
      factory.createServer(options)
    ]);
    await flush();
    removals[0]();
    expect((await results).map(result => result.status).sort()).toEqual([
      'fulfilled',
      'rejected'
    ]);
    expect(start).toHaveBeenCalledTimes(2);
  });

  it('repeats a failed removal, and says so when it fails again', async () => {
    const first = await factory.createServer(options);
    const stopped = first.server.stop();
    removals[0](new Error('engine unavailable'));
    await expect(stopped).rejects.toThrow('engine unavailable');

    const second = factory.createServer(options);
    await flush();
    removals[1](new Error('still unavailable'));
    await expect(second).rejects.toThrow('could not be removed');

    const third = factory.createServer(options);
    await flush();
    removals[2]();
    await third;
    expect(start).toHaveBeenCalledTimes(2);
  });

  it('waits for the removal after a failed launch', async () => {
    let fail: (error: Error) => void;
    start.mockImplementationOnce(function (this: any) {
      this._nbServer = { kill: jest.fn(), removeAllListeners: jest.fn() };
      this._info.containerName = getUserScopedContainerName(
        this.containerEntry.containerName
      );
      return new Promise((_resolve, reject) => {
        fail = error => {
          this._stopAfterFailure();
          reject(error);
        };
      });
    });
    await factory.createServer(options);
    fail(new Error('failed'));
    const second = factory.createServer(options);
    await flush();
    expect(removals).toHaveLength(1);
    expect(start).toHaveBeenCalledTimes(1);
    removals[0]();
    await second;
    expect(start).toHaveBeenCalledTimes(2);
  });

  it('counts all TinyRange desktops as one', async () => {
    writeSettings({ engineType: EngineType.TinyRange });
    const first = await factory.createServer(options);
    first.server.info.containerConfigName = 'other';
    await expect(factory.createServer(options)).rejects.toThrow(
      'already running in another window'
    );
  });
});
