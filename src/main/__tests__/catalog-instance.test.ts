import {
  bundledContainerDir,
  defaultContainerId,
  defaultStorageMount,
  requireContainerEntry,
  setContainerCatalog
} from '../config/catalogInstance';
import { ContainerCatalog } from '../config/containerCatalog';

const entry = {
  title: 'neurodesk',
  description: 'Neuroimaging tools.',
  registry: 'docker.io/vnmd/neurodesktop',
  defaultVersion: '2026-09-23',
  containerName: 'neurodeskapp',
  volumeMount: 'neurodesk-home',
  defaultStorageMount: 'remote-storage'
};

afterEach(() => setContainerCatalog(null));

function catalogWith(domains: Record<string, typeof entry>) {
  const catalog = new ContainerCatalog({
    url: 'https://catalog.test/domains.json',
    bundledDir: bundledContainerDir(),
    appVersion: '2.3.0',
    fetchText: async () => JSON.stringify({ schemaVersion: 1, domains })
  });
  setContainerCatalog(catalog);
  return catalog;
}

test('a saved default selection survives the switch between bundled and hosted IDs', async () => {
  const catalog = catalogWith({ neuroimaging: entry });
  const bundledId = defaultContainerId();
  expect(bundledId).toBe('neurodesk');
  expect(requireContainerEntry('neuroimaging').defaultStorageMount).toBe(
    'neurodesktop-storage'
  );

  await catalog.refresh();
  expect(defaultContainerId()).toBe('neuroimaging');
  expect(requireContainerEntry(bundledId)).toEqual(entry);
  expect(() => requireContainerEntry('microscopy')).toThrow(
    'Unknown container configuration: microscopy'
  );
});

test('the storage folder follows the default entry and falls back to the bundle when it disappears', async () => {
  await catalogWith({ neurodesk: entry }).refresh();
  expect(defaultStorageMount()).toBe('remote-storage');
  await catalogWith({ microscopy: entry }).refresh();
  expect(defaultStorageMount()).toBe('neurodesktop-storage');
});
