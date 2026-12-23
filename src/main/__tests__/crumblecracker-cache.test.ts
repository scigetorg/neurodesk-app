import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { clearCrumbleCrackerImageCache } from '../crumblecrackercache';
import { EngineType } from '../config/settings';
import { JupyterServerFactory } from '../server';

function write(file: string, bytes: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.alloc(bytes));
}

/** A workspace cache laid out like the pinned backend writes it. */
function makeWorkspace(root: string, name: string): string {
  const ws = path.join(root, name);
  write(path.join(ws, 'oci', '_blobs', 'sha256-a'), 100);
  write(path.join(ws, 'oci', '_layers_v1', 'abc', 'layer'), 1000);
  // images/ndappx hard-links the unpacked layer, as the backend does.
  fs.mkdirSync(path.join(ws, 'images', 'ndappx', 'neurodesktop-amd64'), {
    recursive: true
  });
  fs.linkSync(
    path.join(ws, 'oci', '_layers_v1', 'abc', 'layer'),
    path.join(ws, 'images', 'ndappx', 'neurodesktop-amd64', 'layer')
  );
  write(path.join(ws, 'headless', 'images', 'ref.json'), 10);
  write(path.join(ws, 'images', '_homes', name, 'data', 'notebook'), 50);
  write(path.join(ws, 'runtime', 'kernel', 'vmlinux'), 20);
  return ws;
}

describe('clearCrumbleCrackerImageCache', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cc-cache-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('removes image data and keeps home folders and the kernel', async () => {
    const ws = makeWorkspace(root, 'workspace-aaa');

    const result = await clearCrumbleCrackerImageCache(root);

    expect(result.errors).toEqual([]);
    expect(result.workspaces).toBe(1);
    expect(fs.existsSync(path.join(ws, 'oci'))).toBe(false);
    expect(fs.existsSync(path.join(ws, 'images', 'ndappx'))).toBe(false);
    expect(fs.existsSync(path.join(ws, 'headless', 'images'))).toBe(false);
    expect(
      fs.existsSync(
        path.join(ws, 'images', '_homes', 'workspace-aaa', 'data', 'notebook')
      )
    ).toBe(true);
    expect(fs.existsSync(path.join(ws, 'runtime', 'kernel', 'vmlinux'))).toBe(
      true
    );
  });

  it('counts hard-linked layers once', async () => {
    makeWorkspace(root, 'workspace-aaa');
    const result = await clearCrumbleCrackerImageCache(root);
    // blob 100 + layer 1000 (linked twice) + index 10
    expect(result.freedBytes).toBe(1110);
  });

  it('cleans every workspace and ignores other entries', async () => {
    makeWorkspace(root, 'workspace-aaa');
    makeWorkspace(root, 'workspace-bbb');
    write(path.join(root, 'other', 'oci', 'keep'), 5);
    write(path.join(root, 'workspace-file'), 5);

    const result = await clearCrumbleCrackerImageCache(root);

    expect(result.workspaces).toBe(2);
    expect(fs.existsSync(path.join(root, 'other', 'oci', 'keep'))).toBe(true);
    expect(fs.existsSync(path.join(root, 'workspace-file'))).toBe(true);
  });

  it('does nothing when there is no cache folder', async () => {
    const result = await clearCrumbleCrackerImageCache(
      path.join(root, 'missing')
    );
    expect(result).toEqual({ workspaces: 0, freedBytes: 0, errors: [] });
  });

  it('does not count a workspace that holds no images', async () => {
    write(path.join(root, 'workspace-aaa', 'images', '_homes', 'x'), 5);
    const result = await clearCrumbleCrackerImageCache(root);
    expect(result.workspaces).toBe(0);
    expect(
      fs.existsSync(path.join(root, 'workspace-aaa', 'images', '_homes', 'x'))
    ).toBe(true);
  });
});

describe('JupyterServerFactory.hasCrumbleCrackerServer', () => {
  function factoryWith(engines: EngineType[]): JupyterServerFactory {
    const factory = new JupyterServerFactory();
    (factory as any)._servers = engines.map((engine, i) => ({
      factoryId: i,
      server: { info: { engine } },
      closing: null,
      used: true
    }));
    return factory;
  }

  it('is false with no servers or only Docker/Podman', () => {
    expect(factoryWith([]).hasCrumbleCrackerServer()).toBe(false);
    expect(
      factoryWith([
        EngineType.Docker,
        EngineType.Podman
      ]).hasCrumbleCrackerServer()
    ).toBe(false);
  });

  it('is true while a CrumbleCracker or legacy TinyRange server exists', () => {
    expect(
      factoryWith([
        EngineType.Docker,
        EngineType.CrumbleCracker
      ]).hasCrumbleCrackerServer()
    ).toBe(true);
    expect(factoryWith([EngineType.TinyRange]).hasCrumbleCrackerServer()).toBe(
      true
    );
  });
});
