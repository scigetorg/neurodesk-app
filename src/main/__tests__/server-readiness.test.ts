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
  exec: jest.fn((_cmd, _opts, cb) => cb(null, '', '')),
  execFile: jest.fn((_cmd, _opts, cb) => {
    cb?.(null, '', '');
    return mockChild;
  }),
  execFileSync: jest.fn(() => ''),
  execSync: jest.fn(() => ''),
  spawn: jest.fn(() => mockChild)
}));
jest.mock('../../package.json', () => ({ version: 'test' }), { virtual: true });
jest.mock('../telemetry');

import { execFile } from 'child_process';
import { EngineType, userSettings } from '../config/settings';
import {
  checkIfUrlExists,
  ILaunchDeadline,
  JupyterServer,
  ServerAuthError,
  waitUntilServerIsUp
} from '../server';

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
  // The secret portion is identical in plain and URL-encoded tokens.
  expect(getAllLogText()).not.toContain(SECRET_SUFFIX);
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
    it.each([
      [
        'a prefixed login path with case and trailing slash',
        '/hub/Login/?next=%2Fuser%2Fa%2Flab'
      ],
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
  });

  it('retries a starting server with the same sign-in token until it is accepted', async () => {
    const tokens: Array<string | null> = [];
    const server = await withServer((req, res) => {
      const url = new URL(req.url!, 'http://127.0.0.1');
      tokens.push(url.searchParams.get('token'));
      if (tokens.length === 1) {
        res.writeHead(503);
      } else if (tokens[1] === SECRET_TOKEN) {
        res.writeHead(200);
      } else {
        res.writeHead(302, { Location: '/login' });
      }
      res.end();
    });
    const deadline: ILaunchDeadline = {
      value: Date.now() + 10000,
      ended: false
    };
    try {
      await expect(
        waitUntilServerIsUp(
          new URL(`${server.baseUrl}/lab?token=${SECRET_TOKEN}`),
          deadline
        )
      ).resolves.toBe(true);
      expect(tokens).toEqual([SECRET_TOKEN, SECRET_TOKEN]);
      expectTokenNotLogged();
    } finally {
      deadline.ended = true;
    }
  });

  describe('JupyterServer.start with a login redirect', () => {
    const storageDirectory = fs.mkdtempSync(
      path.join(os.tmpdir(), 'server-readiness-')
    );

    afterAll(() => fs.rmSync(storageDirectory, { recursive: true }));

    beforeEach(() => {
      jest
        .spyOn(jest.requireActual('os'), 'tmpdir')
        .mockReturnValue(storageDirectory);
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

      const error = await server.start().catch(error => error);
      expect(error).toBeInstanceOf(ServerAuthError);
      expect(error.message).not.toContain(SECRET_SUFFIX);
      expect(execFile).toHaveBeenCalledWith(
        expect.stringContaining('docker rm -f'),
        expect.any(Object),
        expect.any(Function)
      );
      await server.stop();
      expect(server.stopped).toBe(true);

      expectTokenNotLogged();
      const progressLogs = JSON.stringify(
        progressView.setChildProcessLog.mock.calls
      );
      expect(progressLogs).toContain('302 GET /lab');
      expect(progressLogs).not.toContain(SECRET_SUFFIX);
    });
  });
});
