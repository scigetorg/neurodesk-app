import { CrumbleCracker, failWhenStalled } from '../crumblecracker';
import { ImageDownloadError } from '../pullprogress';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const options = {
  image: 'docker-archive:/candidate.tar',
  name: 'test',
  storage: '/storage',
  storageMount: 'microscopy-storage',
  directory: '/data',
  port: 18888,
  cvmfs: false
};
let directory: string;
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-client-'));
});
afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));
const launch = (mode = '') =>
  new CrumbleCracker({
    binary: process.execPath,
    cache: directory,
    prefixArgs: [
      path.join(__dirname, '../test-fixtures/crumble-backend.js'),
      path.join(directory, 'calls'),
      mode
    ]
  });
const calls = () =>
  fs
    .readFileSync(path.join(directory, 'calls'), 'utf8')
    .trim()
    .split('\n')
    .map(line => JSON.parse(line));

test('starts authenticated Jupyter first, defers and coalesces desktop activation, owns shutdown', async () => {
  const client = launch();
  try {
    const result = await client.start(options);
    expect(result.token).toHaveLength(64);
    expect(calls().some(call => call.path.endsWith('/glass'))).toBe(false);
    const vm = calls().find(call => call.path === '/v1/vms').body;
    expect(vm.display.gpu_acceleration).toBe(false);
    expect(vm.home).toEqual(
      process.platform === 'win32'
        ? { mode: 'ephemeral' }
        : { mode: 'persistent', id: options.name }
    );
    expect(vm.jupyter.host_port).toBe(options.port);
    expect(vm.shares).toEqual([
      {
        host_path: '/storage',
        guest_path: '/home/jovyan/microscopy-storage',
        read_only: false
      },
      { host_path: '/data', guest_path: '/data', read_only: false }
    ]);
    await Promise.all([client.openDesktop(), client.openDesktop()]);
    await client.openDesktop();
    expect(calls().filter(call => call.path.endsWith('/glass'))).toHaveLength(
      1
    );
  } finally {
    await client.stop();
  }
  expect(calls().filter(call => call.path === '/v1/shutdown')).toHaveLength(1);
}, 15000);

test('rejects a remote ready address and closes its own child without sending a token', async () => {
  const client = launch('remote');
  await expect(client.start(options)).rejects.toThrow(
    'Invalid CrumbleCracker ready'
  );
  expect(calls()).toEqual([{ eof: true }]);
}, 15000);

test('asks a capable backend to restore the existing desktop on a second click', async () => {
  const client = launch('focus');
  try {
    await client.start(options);
    await client.openDesktop();
    await client.openDesktop();
    const requests = calls().filter(call => call.path.endsWith('/glass'));
    expect(requests).toHaveLength(2);
    expect(requests.every(call => call.body.focus_if_open === true)).toBe(true);
  } finally {
    await client.stop();
  }
}, 15000);

test('EOF cleans up when authenticated shutdown fails', async () => {
  const client = launch('eof');
  await client.start(options);
  await client.stop();
  expect(calls().some(call => call.eof)).toBe(true);
}, 15000);

test('stop cancels a pending import without booting a VM', async () => {
  const client = launch('pending');
  let importing: () => void;
  const progress = new Promise<void>(resolve => {
    importing = resolve;
  });
  const start = client.start(options, () => importing());
  const rejection = expect(start).rejects.toThrow('stopped');
  await progress;
  await client.stop();
  await rejection;
  expect(calls().some(call => call.path === '/v1/vms')).toBe(false);
}, 15000);

test('does not expose a host data share when none is configured', async () => {
  const client = launch();
  try {
    await client.start({
      ...options,
      directory: '',
      cvmfs: true
    });
    const vm = calls().find(call => call.path === '/v1/vms').body;
    expect(vm.cvmfs.enabled).toBe(true);
    expect(calls().find(call => call.path === '/v1/vms').body.shares).toEqual([
      {
        host_path: '/storage',
        guest_path: '/home/jovyan/microscopy-storage',
        read_only: false
      }
    ]);
  } finally {
    await client.stop();
  }
}, 15000);

test('lets an image download take hours', async () => {
  const client = launch('two-hour-pull');
  try {
    await expect(client.start(options)).resolves.toBeDefined();
  } finally {
    await client.stop();
  }
}, 15000);

describe('a download without new data', () => {
  let now: number;
  let check: ReturnType<typeof failWhenStalled>;
  const poll = (seconds: number, completed: number, total: number | null) => {
    now += seconds * 1000;
    check({
      phase: 'downloading',
      progress: {
        completed_bytes: completed,
        total_bytes: total,
        rate_bytes_per_second: null,
        eta_seconds: null,
        planning_complete: true,
        artifacts: []
      }
    });
  };
  const wait = (minutes: number, completed: number, total: number | null) => {
    for (let i = 0; i < minutes * 6; i++) {
      poll(10, completed, total);
    }
  };

  beforeEach(() => {
    now = 0;
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    check = failWhenStalled();
  });
  afterEach(() => jest.restoreAllMocks());

  test.each([null, 100])('stops after 10 minutes (total %s)', total => {
    wait(9, 5, total);
    wait(9, 6, total);
    expect(() => wait(2, 6, total)).toThrow(ImageDownloadError);
  });

  test('is not stopped while it unpacks or after the computer slept', () => {
    wait(60, 100, 100);
    check = failWhenStalled();
    poll(1, 5, 100);
    poll(3600, 5, 100);
    wait(9, 5, 100);
  });
});
