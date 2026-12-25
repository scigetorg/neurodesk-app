jest.mock('../crumblecracker');

const fs = jest.requireActual('fs');
import * as os from 'os';
import * as path from 'path';
import { CrumbleCracker } from '../crumblecracker';
import * as catalog from '../config/catalogInstance';
import {
  EngineType,
  SettingType,
  userSettings,
  WorkspaceSettings
} from '../config/settings';
import { JupyterServer } from '../server';

const start = jest.fn().mockResolvedValue({
  token: 'guest-token',
  url: 'http://127.0.0.1:18888/lab'
});
let settings: { [key: string]: any };
const savedImage = process.env.NEURODESK_CC_IMAGE;
const savedBinary = process.env.NEURODESK_CC_BINARY;
const platform = Object.getOwnPropertyDescriptor(process, 'platform');
beforeEach(() => {
  jest.clearAllMocks();
  delete process.env.NEURODESK_CC_IMAGE;
  process.env.NEURODESK_CC_BINARY = process.execPath;
  settings = {
    [SettingType.engineType]: EngineType.CrumbleCracker,
    [SettingType.serverArgs]: '',
    [SettingType.serverEnvVars]: {},
    [SettingType.neurodesktopStorageDirectory]: '/test/storage'
  };
  jest
    .spyOn(WorkspaceSettings.prototype, 'getValue')
    .mockImplementation(key => settings[key]);
  jest.spyOn(userSettings, 'getValue').mockImplementation(key => settings[key]);
  jest.spyOn(fs, 'mkdirSync').mockImplementation(() => undefined);
  (CrumbleCracker as jest.Mock).mockImplementation(() => ({ start }));
});
afterEach(() => {
  jest.restoreAllMocks();
  Object.defineProperty(process, 'platform', platform);
  if (savedBinary === undefined) delete process.env.NEURODESK_CC_BINARY;
  else process.env.NEURODESK_CC_BINARY = savedBinary;
  if (savedImage === undefined) delete process.env.NEURODESK_CC_IMAGE;
  else process.env.NEURODESK_CC_IMAGE = savedImage;
});

function session(imageVersion?: string, containerConfigName = 'neurodesk') {
  return new JupyterServer(
    {
      workingDirectory: '/workspace',
      containerConfigName,
      imageVersion,
      port: 18888
    },
    undefined
  );
}

test('native session uses the selected catalog image without implicitly sharing its working directory', async () => {
  const entry = catalog.requireContainerEntry('neurodesk');
  const lookup = jest.spyOn(catalog, 'requireContainerEntry').mockReturnValue({
    ...entry,
    registry: 'docker.io/vnmd/catalog-example'
  });
  const info = await session('selected-version', 'catalog-example').start();
  expect(lookup).toHaveBeenCalledWith('catalog-example');
  expect(start).toHaveBeenCalledWith(
    expect.objectContaining({
      image: 'docker.io/vnmd/catalog-example:selected-version',
      directory: '',
      storage: '/test/storage'
    }),
    expect.any(Function)
  );
  expect(info.url.searchParams.get('token')).toBe('guest-token');
});

test('legacy native settings use the API and an explicit candidate image override', async () => {
  settings[SettingType.engineType] = EngineType.TinyRange;
  settings[SettingType.serverArgs] = __dirname;
  process.env.NEURODESK_CC_IMAGE = 'docker-archive:/candidate.tar';
  await session().start();
  expect(start).toHaveBeenCalledWith(
    expect.objectContaining({
      image: 'docker-archive:/candidate.tar',
      directory: __dirname
    }),
    expect.any(Function)
  );
});

test('a storage path with ".." is used only if its folder is clear', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cc-')));
  fs.mkdirSync.mockRestore();
  try {
    fs.mkdirSync(path.join(root, 'project/deep'), { recursive: true });
    fs.symlinkSync('project/deep', path.join(root, 'link'));
    const setting = SettingType.neurodesktopStorageDirectory;
    settings[setting] = `${root}/project/deep/..`;
    await session().start();
    expect(start.mock.calls[0][0].storage).toBe(path.join(root, 'project'));
    for (const refused of ['link/..', 'link/../gone']) {
      settings[setting] = `${root}/${refused}`;
      await expect(session().start()).rejects.toThrow("can't be used");
    }
    expect(CrumbleCracker).toHaveBeenCalledTimes(1);
    expect(start).toHaveBeenCalledTimes(1);
  } finally {
    fs.rmSync(root, { recursive: true });
  }
});

test('a new Windows native session without a selected container uses a pinned Neurodesk image', async () => {
  Object.defineProperty(process, 'platform', { value: 'win32' });
  const server = new JupyterServer(
    { workingDirectory: '/workspace', port: 18888 },
    undefined
  );
  await server.start();
  expect(start).toHaveBeenCalledWith(
    expect.objectContaining({
      image: expect.stringMatching(/^[^@]+@sha256:[a-f0-9]{64}$/)
    }),
    expect.any(Function)
  );
});

test('an explicit Windows image version still selects the regular image when it matches the default', async () => {
  Object.defineProperty(process, 'platform', { value: 'win32' });
  const { defaultVersion: version, registry } = catalog.requireContainerEntry(
    'neurodesk'
  );
  await session(version).start();
  expect(start).toHaveBeenCalledWith(
    expect.objectContaining({
      image: `${registry}:${version}`
    }),
    expect.any(Function)
  );
});

test('rejects an unknown container configuration before spawning a backend', async () => {
  const server = new JupyterServer(
    {
      workingDirectory: '/workspace',
      containerConfigName: 'missing-config',
      port: 18888
    },
    undefined
  );
  await expect(server.start()).rejects.toThrow();
  expect(CrumbleCracker).not.toHaveBeenCalled();
});
