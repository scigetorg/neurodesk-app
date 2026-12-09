import { ChildProcess } from 'child_process';
import { EventEmitter, Readable, Writable } from 'stream';

/** Build a fake ready record that CrumbleCracker's constructor expects. */
function readyRecord(pid: number, port: number, token: string) {
  return (
    JSON.stringify({
      event: 'ready',
      protocol: 'ndappx',
      api_version: 1,
      base_url: `http://127.0.0.1:${port}/`,
      token,
      pid
    }) + '\n'
  );
}

/** A 43-char base64url token matching the constructor's regex. */
const MOCK_TOKEN = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';

function fakeChild(): ChildProcess {
  const child = new EventEmitter() as ChildProcess;
  const stdout = new Readable({ read() {} });
  const stderr = new Readable({ read() {} });
  const stdin = new Writable({
    write(_c, _e, cb) {
      cb();
    }
  });
  Object.assign(child, { stdout, stderr, stdin, pid: 42, killed: false });
  process.nextTick(() => stdout.push(readyRecord(42, 9999, MOCK_TOKEN)));
  return child;
}

jest.mock('child_process', () => ({
  ...jest.requireActual('child_process'),
  spawn: jest.fn()
}));

import { spawn } from 'child_process';
import { CrumbleCracker } from '../crumblecracker';

const spawnMock = spawn as jest.Mock;

/** Wait for the constructor's ready promise to settle. */
async function createReady(): Promise<CrumbleCracker> {
  spawnMock.mockReturnValue(fakeChild());
  const cc = new CrumbleCracker({ binary: '/fake', cache: '/tmp/fake-cache' });
  // The ready promise resolves on the next tick when stdout emits.
  await new Promise(r => setTimeout(r, 50));
  return cc;
}

/** Poke private fields to simulate a started VM. */
function simulateStarted(
  cc: CrumbleCracker,
  opts: { canFocusGlass?: boolean } = {}
) {
  (cc as any).vm = 'test-vm-id';
  (cc as any).canFocusGlass = opts.canFocusGlass ?? true;
}

/**
 * Replace the private api() method with a mock that returns canned
 * responses based on the route prefix.
 */
function mockCrumbleApi(cc: CrumbleCracker) {
  const calls: string[] = [];
  (cc as any).api = jest.fn(async (route: string, body?: unknown) => {
    calls.push(route);
    if (route.endsWith('/glass')) {
      return { operation_id: 'op-glass' };
    }
    if (route.includes('/operations/')) {
      return { state: 'succeeded', result: {} };
    }
    if (route.includes('/vms/test-vm-id') && !route.includes('/')) {
      return { glass: { state: 'closed' } };
    }
    return {};
  });
  return calls;
}

describe('CrumbleCracker.openDesktop', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('throws when called before start() (no vm)', async () => {
    const cc = await createReady();

    await expect(cc.openDesktop()).rejects.toThrow(
      'Start Jupyter before opening the desktop'
    );
  });

  it('throws when stopping', async () => {
    const cc = await createReady();
    simulateStarted(cc);
    (cc as any).stopping = true;

    await expect(cc.openDesktop()).rejects.toThrow(
      'Start Jupyter before opening the desktop'
    );
  });

  it('deduplicates concurrent openDesktop() calls', async () => {
    const cc = await createReady();
    simulateStarted(cc);
    mockCrumbleApi(cc);

    const p1 = cc.openDesktop();
    const p2 = cc.openDesktop();

    // Concurrent calls must return the exact same promise.
    expect(p2).toBe(p1);

    await p1;
    await p2;
  });

  it('allows a fresh call after the previous one completes', async () => {
    const cc = await createReady();
    simulateStarted(cc);
    mockCrumbleApi(cc);

    const p1 = cc.openDesktop();
    await p1;

    // After completion, glassPromise is cleared; a new call is independent.
    const p2 = cc.openDesktop();
    expect(p2).not.toBe(p1);
    await p2;
  });

  it('checks glass state when canFocusGlass is false', async () => {
    const cc = await createReady();
    simulateStarted(cc, { canFocusGlass: false });

    const apiMock = jest.fn(async (route: string) => {
      if (route === '/v1/vms/test-vm-id') {
        return { glass: { state: 'open' } };
      }
      return {};
    });
    (cc as any).api = apiMock;

    // Should return early because glass is already open.
    await cc.openDesktop();

    // Should have called the VM state endpoint but NOT the glass endpoint.
    const routes = apiMock.mock.calls.map((c: any[]) => c[0]);
    expect(routes).toContain('/v1/vms/test-vm-id');
    expect(routes).not.toContain(
      expect.stringContaining('/glass')
    );
  });

  it('skips redundant VM state query after glass was already opened (race fix)', async () => {
    const cc = await createReady();
    simulateStarted(cc, { canFocusGlass: false });
    mockCrumbleApi(cc);

    // First call opens the glass and sets glassOpened = true.
    await cc.openDesktop();

    // Replace api mock to track the second call's routes.
    const apiMock2 = jest.fn(async () => ({}));
    (cc as any).api = apiMock2;

    // Second call after promise cleared: should skip the VM state query
    // entirely because glassOpened is true.
    await cc.openDesktop();

    const routes = apiMock2.mock.calls.map((c: any[]) => c[0]);
    expect(routes).not.toContain('/v1/vms/test-vm-id');
    expect(routes).not.toContain(
      expect.stringContaining('/glass')
    );
  });
});
