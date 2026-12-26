import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as http from 'http';
import { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import { PassThrough } from 'stream';
import log from 'electron-log';

const mockChild = Object.assign(new EventEmitter(), {
  pid: undefined as number | undefined,
  stdout: new PassThrough(),
  stderr: new PassThrough(),
  kill: jest.fn()
});

jest.mock('child_process', () => ({
  ...jest.requireActual('child_process'),
  execFile: jest.fn((_cmd, _opts, cb) => {
    cb?.(null, '', '');
    return mockChild;
  }),
  execSync: jest.fn(() => ''),
  spawn: jest.fn(() => mockChild)
}));
jest.mock('../../package.json', () => ({ version: 'test' }), { virtual: true });
jest.mock('../telemetry', () => ({
  captureLocalSessionStartup: jest.fn(),
  captureMiniAppSelection: jest.fn()
}));

import { execFile, spawn } from 'child_process';
import { EngineType, userSettings } from '../config/settings';
import { EventTypeMain } from '../eventtypes';
import {
  checkIfUrlExists,
  ILaunchDeadline,
  JupyterServer,
  ServerAuthError,
  waitUntilServerIsUp
} from '../server';
import { SessionWindow } from '../sessionwindow/sessionwindow';

// Set by Electron.
(process as any).resourcesPath = os.tmpdir();

const SECRET_SUFFIX = 'super-secret-token-value-12345';
const SECRET_TOKEN = `jlab:srvr:${SECRET_SUFFIX}`;

interface ILocalServer {
  baseUrl: string;
  close: () => Promise<void>;
}

async function startLocalServer(
  handler: http.RequestListener
): Promise<ILocalServer> {
  const server = http.createServer(handler);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close(err => (err ? reject(err) : resolve()))
      )
  };
}

function getAllLogText(): string {
  return JSON.stringify([
    (log.debug as jest.Mock).mock.calls,
    (log.info as jest.Mock).mock.calls,
    (log.warn as jest.Mock).mock.calls,
    (log.error as jest.Mock).mock.calls,
    (log.verbose as jest.Mock).mock.calls,
    (log.silly as jest.Mock).mock.calls
  ]);
}

function expectTokenNotLogged(): void {
  const logged = getAllLogText();
  expect(logged).not.toContain(SECRET_TOKEN);
  expect(logged).not.toContain(encodeURIComponent(SECRET_TOKEN));
  expect(logged).not.toContain(SECRET_SUFFIX);
}

describe('local server readiness check', () => {
  let activeServers: ILocalServer[] = [];

  async function withServer(
    handler: http.RequestListener
  ): Promise<ILocalServer> {
    const server = await startLocalServer(handler);
    activeServers.push(server);
    return server;
  }

  beforeEach(() => {
    jest.clearAllMocks();
  });

  afterEach(async () => {
    await Promise.all(activeServers.map(server => server.close()));
    activeServers = [];
  });

  describe('checkIfUrlExists', () => {
    it('returns ready when the token is accepted with 200', async () => {
      const server = await withServer((req, res) => {
        const reqUrl = new URL(req.url!, 'http://127.0.0.1');
        if (reqUrl.searchParams.get('token') === SECRET_TOKEN) {
          res.writeHead(200);
          res.end('ok');
        } else {
          res.writeHead(302, {
            Location: `/login?next=${encodeURIComponent(req.url!)}`
          });
          res.end();
        }
      });

      const result = await checkIfUrlExists(
        new URL(`${server.baseUrl}/lab?token=${SECRET_TOKEN}`)
      );
      expect(result).toBe('ready');
      expectTokenNotLogged();
    });

    it('returns ready when an accepted token redirects to /lab', async () => {
      const server = await withServer((_req, res) => {
        res.writeHead(302, { Location: '/lab' });
        res.end();
      });

      const result = await checkIfUrlExists(
        new URL(`${server.baseUrl}/lab?token=${SECRET_TOKEN}`)
      );
      expect(result).toBe('ready');
      expectTokenNotLogged();
    });

    it.each([
      [
        'relative /login with next',
        `/login?next=%2Flab%3Ftoken%3D${encodeURIComponent(SECRET_TOKEN)}`
      ],
      ['bare /login', '/login'],
      ['trailing slash /login/', '/login/'],
      ['prefixed /hub/login', '/hub/login?next=%2Fuser%2Fa%2Flab'],
      ['relative login without leading slash', 'login?next=%2Flab']
    ])('returns login-redirect for 302 to %s', async (_label, location) => {
      const server = await withServer((_req, res) => {
        res.writeHead(302, { Location: location });
        res.end();
      });

      const result = await checkIfUrlExists(
        new URL(`${server.baseUrl}/lab?token=${SECRET_TOKEN}`)
      );
      expect(result).toBe('login-redirect');
      expectTokenNotLogged();
    });

    it('returns login-redirect for an absolute login URL and other 3xx codes', async () => {
      const server = await withServer((req, res) => {
        const host = req.headers.host;
        res.writeHead(303, {
          Location: `http://${host}/login?next=${encodeURIComponent(req.url!)}`
        });
        res.end();
      });

      const result = await checkIfUrlExists(
        new URL(`${server.baseUrl}/lab?token=${SECRET_TOKEN}`)
      );
      expect(result).toBe('login-redirect');
      expectTokenNotLogged();
    });

    it.each([
      ['base URL to /lab', '/', '/lab'],
      ['base URL to /lab/', '/', '/lab/'],
      ['lab route with login in filename', '/lab', '/lab/tree/login'],
      ['lab URL with login only in query', '/lab', '/lab?next=/login']
    ])(
      'treats harmless redirect (%s) as ready',
      async (_label, reqPath, location) => {
        const server = await withServer((_req, res) => {
          res.writeHead(302, { Location: location });
          res.end();
        });

        const result = await checkIfUrlExists(
          new URL(`${server.baseUrl}${reqPath}?token=${SECRET_TOKEN}`)
        );
        expect(result).toBe('ready');
        expectTokenNotLogged();
      }
    );

    it('returns not-ready when the server is not listening yet', async () => {
      const server = await startLocalServer((_req, res) => {
        res.writeHead(200);
        res.end();
      });
      const url = new URL(`${server.baseUrl}/lab?token=${SECRET_TOKEN}`);
      await server.close();

      const result = await checkIfUrlExists(url);
      expect(result).toBe('not-ready');
      expectTokenNotLogged();
    });

    it('returns not-ready when the server answers 503 while starting', async () => {
      const server = await withServer((_req, res) => {
        res.writeHead(503);
        res.end();
      });

      const result = await checkIfUrlExists(
        new URL(`${server.baseUrl}/lab?token=${SECRET_TOKEN}`)
      );
      expect(result).toBe('not-ready');
      expectTokenNotLogged();
    });
  });

  describe('waitUntilServerIsUp', () => {
    it('resolves true when the token is accepted', async () => {
      const server = await withServer((_req, res) => {
        res.writeHead(200);
        res.end();
      });
      const deadline: ILaunchDeadline = {
        value: Date.now() + 10000,
        ended: false
      };

      await expect(
        waitUntilServerIsUp(
          new URL(`${server.baseUrl}/lab?token=${SECRET_TOKEN}`),
          deadline
        )
      ).resolves.toBe(true);
      expectTokenNotLogged();
    });

    it('resolves true on a harmless redirect from base URL to /lab', async () => {
      const server = await withServer((_req, res) => {
        res.writeHead(302, { Location: '/lab' });
        res.end();
      });
      const deadline: ILaunchDeadline = {
        value: Date.now() + 10000,
        ended: false
      };

      await expect(
        waitUntilServerIsUp(new URL(`${server.baseUrl}/`), deadline)
      ).resolves.toBe(true);
    });

    it('rejects promptly with ServerAuthError on a login redirect without leaking the token', async () => {
      const server = await withServer((req, res) => {
        res.writeHead(302, {
          Location: `/login?next=${encodeURIComponent(req.url!)}`
        });
        res.end();
      });
      const deadline: ILaunchDeadline = {
        value: Date.now() + 40 * 60000,
        ended: false
      };

      let caught: Error | undefined;
      try {
        await waitUntilServerIsUp(
          new URL(`${server.baseUrl}/lab?token=${SECRET_TOKEN}`),
          deadline
        );
      } catch (error) {
        caught = error as Error;
      }

      expect(caught).toBeInstanceOf(ServerAuthError);
      expect(caught!.message).not.toContain(SECRET_TOKEN);
      expect(caught!.message).not.toContain(encodeURIComponent(SECRET_TOKEN));
      expectTokenNotLogged();
    });

    it('keeps polling while the server is starting and resolves once ready', async () => {
      let attempts = 0;
      const server = await withServer((_req, res) => {
        attempts++;
        if (attempts < 3) {
          res.writeHead(503);
          res.end();
          return;
        }
        res.writeHead(200);
        res.end();
      });
      const deadline: ILaunchDeadline = {
        value: Date.now() + 10000,
        ended: false
      };

      await expect(
        waitUntilServerIsUp(
          new URL(`${server.baseUrl}/lab?token=${SECRET_TOKEN}`),
          deadline
        )
      ).resolves.toBe(true);
      expect(attempts).toBe(3);
      expectTokenNotLogged();
    });
  });

  describe('JupyterServer.start with a login redirect', () => {
    const storageDirectory = fs.mkdtempSync(
      path.join(os.tmpdir(), 'server-readiness-')
    );

    afterAll(() => fs.rmSync(storageDirectory, { recursive: true }));

    beforeEach(() => {
      mockChild.removeAllListeners();
      mockChild.stdout = new PassThrough();
      mockChild.stderr = new PassThrough();
      jest.spyOn(userSettings, 'getValue').mockReturnValue(storageDirectory);
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('fails promptly with ServerAuthError, cleans up the container, and keeps the token out of logs', async () => {
      const httpServer = await withServer((req, res) => {
        mockChild.stdout.write(`http://127.0.0.1/lab?token=${SECRET_TOKEN}\n`);
        mockChild.stderr.write(
          `302 GET /lab?token=${SECRET_TOKEN} -> /login?next=%2Flab%3Ftoken%3D${encodeURIComponent(
            SECRET_TOKEN
          )}\n`
        );
        res.writeHead(302, {
          Location: `/login?next=${encodeURIComponent(req.url!)}`
        });
        res.end();
      });
      const port = Number(new URL(httpServer.baseUrl).port);
      const progressView = { setChildProcessLog: jest.fn() };

      const server = new JupyterServer(
        {
          port,
          token: SECRET_TOKEN,
          workingDirectory: storageDirectory,
          containerConfigName: 'neurodesk'
        },
        progressView as any
      );
      server.info.engine = EngineType.Docker;

      let caught: Error | undefined;
      try {
        await server.start();
      } catch (error) {
        caught = error as Error;
      } finally {
        const calls = (spawn as jest.Mock).mock.calls;
        const launchScript = calls[calls.length - 1]?.[0];
        if (typeof launchScript === 'string') {
          fs.rmSync(path.dirname(launchScript), {
            recursive: true,
            force: true
          });
        }
      }

      expect(caught).toBeInstanceOf(ServerAuthError);
      expect(caught!.message).not.toContain(SECRET_TOKEN);
      expect(caught!.message).not.toContain(encodeURIComponent(SECRET_TOKEN));
      expect(server.stopping).toBe(true);
      await server.stop();

      const removalCalls = ((execFile as unknown) as jest.Mock).mock.calls.filter(
        ([command]) => typeof command === 'string' && command.includes('rm -f')
      );
      expect(removalCalls.length).toBeGreaterThanOrEqual(1);

      expectTokenNotLogged();
      const progressLogs = JSON.stringify(
        progressView.setChildProcessLog.mock.calls
      );
      expect(progressLogs).not.toContain(SECRET_TOKEN);
      expect(progressLogs).not.toContain(encodeURIComponent(SECRET_TOKEN));
      expect(progressLogs).not.toContain(SECRET_SUFFIX);
    });
  });

  describe('SessionWindow auth failure display', () => {
    it('shows a clear error with a way back to the welcome page instead of waiting for labUIReady', async () => {
      const handlers: Record<string, (...args: any[]) => Promise<void>> = {};
      const welcomeWebContents = { isDestroyed: () => false };
      const shown: Array<{
        title: string;
        detail?: string;
        showAnimation?: boolean;
      }> = [];

      const session: any = Object.assign(
        Object.create(SessionWindow.prototype),
        {
          _evm: {
            registerEventHandler: (type: string, handler: any) =>
              (handlers[type] = handler),
            dispose: jest.fn()
          },
          _window: Object.assign(new EventEmitter(), {
            isDestroyed: () => false,
            setTitle: jest.fn()
          }),
          _welcomeView: { view: { webContents: welcomeWebContents } },
          _contentViewType: 'welcome',
          _engineType: EngineType.Docker,
          _progressView: { setProgress: jest.fn() },
          _titleBarView: { showServerStatus: jest.fn(), setTitle: jest.fn() },
          _sessionConfigChanged: { emit: jest.fn() },
          _updateContentView: jest.fn(),
          _updateSessionWindowPositionConfig: jest.fn(),
          _hideProgressView: jest.fn(),
          _showProgressView: (
            title: string,
            detail?: string,
            showAnimation?: boolean
          ) => {
            shown.push({ title, detail, showAnimation });
          },
          _createServerForSession: jest
            .fn()
            .mockRejectedValue(
              new ServerAuthError(
                'The desktop started, but it did not accept the app sign-in token and asked to log in instead.'
              )
            )
        }
      );

      session._registerListeners();

      await handlers[EventTypeMain.CreateNewSession](
        { sender: welcomeWebContents },
        'notebook',
        'neurodesk'
      );

      expect(session._updateContentView).not.toHaveBeenCalled();
      const last = shown[shown.length - 1];
      expect(last.title).toBe('Could not sign in to the desktop');
      expect(last.showAnimation).toBe(false);
      expect(last.detail).toContain('sign-in token');
      expect(last.detail).toContain(EventTypeMain.ShowWelcomeView);
      expect(last.detail).toContain(EventTypeMain.ShowLogs);
      expect(last.detail).not.toContain('Install Docker');
      expect(last.detail).not.toContain(SECRET_TOKEN);

      // Clicking "Go to Welcome Page" takes the user back cleanly.
      const progressWebContents = { isDestroyed: () => false };
      session._progressView = {
        view: { view: { webContents: progressWebContents } },
        setProgress: jest.fn()
      };
      const showWelcome = jest.spyOn(session, '_showWelcomeView');
      await handlers[EventTypeMain.ShowWelcomeView]({
        sender: progressWebContents
      });
      expect(showWelcome).toHaveBeenCalledTimes(1);
    });
  });
});
