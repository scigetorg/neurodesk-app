import Ajv from 'ajv';
import * as fs from 'fs';
import * as path from 'path';
import {
  isEntryCompatible,
  isTrustedNdappxRegistry,
  isTrustedRegistry,
  parseCatalogDocument,
  validateCatalogEntry
} from '../config/containerCatalogSchema';
import { validateStorageMount } from '../config/storageMount';

const schemaPath = path.join(__dirname, '../config/domains.schema.json');
const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8'));
const ajvValidate = new Ajv({ strict: true }).compile(schema);

const validEntry = () => ({
  title: 'neurodesk',
  description:
    'Neuroimaging tools and resources for neuroimaging research and analysis.',
  registry: 'docker.io/vnmd/neurodesktop',
  defaultVersion: '2026-09-23',
  releaseHistoryUrl:
    'https://raw.githubusercontent.com/neurodesk/neurodesk.github.io/refs/heads/main/src/content/docs/overview/release-history/index.mdx',
  containerName: 'neurodeskapp',
  volumeMount: 'neurodesk-home',
  defaultStorageMount: 'neurodesktop-storage',
  remoteUrl: [
    'https://play.neurodesk.cloud.edu.au/',
    'https://play-america.neurodesk.org/'
  ],
  appJsonUrl: 'https://example.org/apps.json',
  eessiCatalogUrl: 'https://example.org/eessi.json',
  downloadUrls: ['https://example.org/releases/{file}'],
  tags: ['neuroimaging', 'MRI'],
  minAppVersion: '2.1.0',
  ndappx: {
    image: 'ghcr.io/tinyrange/neurodesktop-glass:latest-estargz'
  }
});

// Each case changes one field that supplies a launch argument, display text,
// or a link on the welcome page.
const INVALID: Array<[string, string, unknown]> = [
  [
    'registry with command separator',
    'registry',
    'vnmd/neurodesktop; rm -rf ~'
  ],
  ['registry with command substitution', 'registry', 'vnmd/$(id)'],
  ['registry with backticks', 'registry', 'vnmd/`id`'],
  ['registry with uppercase', 'registry', 'VNMD/neurodesktop'],
  ['registry with space', 'registry', 'vnmd/neuro desktop'],
  ['registry with tag', 'registry', 'vnmd/neurodesktop:latest'],
  ['registry with leading dash', 'registry', '-vnmd/neurodesktop'],
  ['registry empty', 'registry', ''],
  ['tag with pipe', 'defaultVersion', 'latest|sh'],
  ['tag with ampersand', 'defaultVersion', '2026&calc'],
  ['tag starting with dot', 'defaultVersion', '.hidden'],
  ['tag too long', 'defaultVersion', 'a'.repeat(129)],
  ['tag as number', 'defaultVersion', 20260923],
  ['containerName with space', 'containerName', 'neurodesk app'],
  ['containerName with quote', 'containerName', 'nd"app'],
  ['volumeMount with path', 'volumeMount', '/etc:/host'],
  ['volumeMount with colon', 'volumeMount', 'home:rw'],
  ['storage mount traversal', 'defaultStorageMount', '..'],
  ['storage mount with slash', 'defaultStorageMount', 'a/b'],
  ['title with markup', 'title', '<img src=x onerror=alert(1)>'],
  ['title with single quote', 'title', "neuro'desk"],
  ['title empty', 'title', ''],
  ['description with markup', 'description', 'Tools <script>x</script>'],
  ['description with entity', 'description', 'Tools &amp; data'],
  ['description empty', 'description', ''],
  ['http release history', 'releaseHistoryUrl', 'http://example.org/x.mdx'],
  ['javascript release history', 'releaseHistoryUrl', 'javascript:alert(1)'],
  ['release history with quote', 'releaseHistoryUrl', "https://a.org/x'y"],
  [
    'second remote url not https',
    'remoteUrl',
    ['https://ok.org/', 'http://play.neurodesk.org/']
  ],
  ['remote url with quote', 'remoteUrl', ["https://a.org/');alert(1);//"]],
  ['remote url with no host', 'remoteUrl', ['https:///path']],
  ['remote url string', 'remoteUrl', 'https://play.neurodesk.org/'],
  ['too many remote urls', 'remoteUrl', Array(11).fill('https://a.org/')],
  [
    'http appJsonUrl',
    'appJsonUrl',
    'http://example.org/neuroimaging/apps.json'
  ],
  ['javascript appJsonUrl', 'appJsonUrl', 'javascript:alert(1)'],
  ['appJsonUrl with quote', 'appJsonUrl', "https://a.org/x'y"],
  [
    'http eessiCatalogUrl',
    'eessiCatalogUrl',
    'http://example.org/neuroimaging/eessi.json'
  ],
  ['javascript eessiCatalogUrl', 'eessiCatalogUrl', 'javascript:alert(1)'],
  ['eessiCatalogUrl with quote', 'eessiCatalogUrl', "https://a.org/x'y"],
  [
    'second download url not https',
    'downloadUrls',
    ['https://ok.org/{file}', 'http://example.org/{file}']
  ],
  ['download url with quote', 'downloadUrls', ["https://a.org/'{file}"]],
  ['download url with backtick', 'downloadUrls', ['https://a.org/`{file}`']],
  ['download url string', 'downloadUrls', 'https://example.org/{file}'],
  [
    'too many download urls',
    'downloadUrls',
    Array(11).fill('https://a.org/{file}')
  ],
  ['tag label with markup', 'tags', ['MRI', '<b>']],
  ['tags not a list', 'tags', 'mri'],
  ['too many tags', 'tags', Array(21).fill('mri')],
  ['minAppVersion not semver', 'minAppVersion', '2.1'],
  ['minAppVersion as number', 'minAppVersion', 2],
  ['ndappx not an object', 'ndappx', 'ghcr.io/tinyrange/glass:latest'],
  ['ndappx image without tag', 'ndappx', { image: 'ghcr.io/tinyrange/glass' }],
  [
    'ndappx image with shell separator',
    'ndappx',
    { image: 'ghcr.io/tinyrange/glass:latest;id' }
  ],
  [
    'ndappx registry with tag',
    'ndappx',
    { registry: 'ghcr.io/tinyrange/glass:latest' }
  ]
];

const REQUIRED = [
  'title',
  'description',
  'registry',
  'defaultVersion',
  'containerName',
  'volumeMount',
  'defaultStorageMount'
];

// A domains.json document giving each domain the launch fields shown.
const document = (containers: Record<string, unknown>) => ({
  schemaVersion: 1,
  domains: Object.fromEntries(
    Object.entries(containers).map(([id, container]) => [
      id,
      {
        source_repositories: ['NeuroDesk/neurocontainers'],
        eessi_stacks: ['2025.06'],
        ...(container as object)
      }
    ])
  )
});

// The deployment schema and the app should agree on these launch fields.
// Provide valid pipeline metadata as well, so a missing unrelated dependency
// cannot make a rejection test pass by accident.
describe('catalog entries in the app and the deployment schema', () => {
  it('accepts a complete entry and returns its fields', () => {
    const entry = validEntry();
    expect(ajvValidate(document({ neuroimaging: entry }))).toBe(true);
    expect(validateCatalogEntry('neuroimaging', entry)).toEqual({
      ok: true,
      entry
    });
  });

  it('accepts an entry with only the required fields', () => {
    const entry: Record<string, unknown> = validEntry();
    for (const key of Object.keys(entry)) {
      if (!REQUIRED.includes(key)) delete entry[key];
    }
    expect(ajvValidate(document({ neuroimaging: entry }))).toBe(true);
    expect(validateCatalogEntry('neuroimaging', entry)).toEqual({
      ok: true,
      entry
    });
  });

  it.each([
    'vnmd/neurodesktop',
    'neurodesktop',
    'ghcr.io/neurodesk/neuro_desktop',
    'localhost:5000/neurodesktop',
    'vnmd/neuro__desktop',
    'vnmd/neuro--desktop'
  ])('accepts registry %s', registry => {
    const entry = { ...validEntry(), registry };
    expect(validateCatalogEntry('neuroimaging', entry).ok).toBe(true);
    expect(ajvValidate(document({ neuroimaging: entry }))).toBe(true);
  });

  it('accepts boundary lengths for a domain ID, a custom tag and the list of remote sites', () => {
    const id = 'n2-' + 'a'.repeat(61);
    const entry = {
      ...validEntry(),
      defaultVersion: '_v1.2.3-' + 'x'.repeat(120),
      remoteUrl: Array.from(
        { length: 10 },
        (_, i) => `https://site${i}.example.org/`
      )
    };
    expect(ajvValidate(document({ [id]: entry }))).toBe(true);
    expect(validateCatalogEntry(id, entry)).toEqual({ ok: true, entry });
  });

  it.each(INVALID)('rejects %s', (_label, field, value) => {
    const entry = { ...validEntry(), [field]: value };
    expect(validateCatalogEntry('neuroimaging', entry)).toMatchObject({
      ok: false,
      errors: [expect.stringContaining(`neuroimaging.${field}`)]
    });
    expect(ajvValidate(document({ neuroimaging: entry }))).toBe(false);
  });

  it.each(REQUIRED)('rejects an entry missing %s', field => {
    const entry: Record<string, unknown> = validEntry();
    delete entry[field];
    expect(validateCatalogEntry('neuroimaging', entry).ok).toBe(false);
    expect(ajvValidate(document({ neuroimaging: entry }))).toBe(false);
  });

  it.each([
    'Neuroimaging',
    'neuro--imaging',
    'neuro-',
    '-neuro',
    '2d',
    'neuro_imaging',
    'neuro desk',
    '../etc',
    'a;b',
    '',
    'x'.repeat(65)
  ])('rejects container ID %j', id => {
    expect(validateCatalogEntry(id, validEntry()).ok).toBe(false);
    expect(ajvValidate(document({ [id]: validEntry() }))).toBe(false);
  });

  it('drops future fields in the app but catches typos before deployment', () => {
    const entry = { ...validEntry(), futureField: 'x' };
    expect(validateCatalogEntry('neuroimaging', entry)).toEqual({
      ok: true,
      entry: validEntry()
    });
    expect(ajvValidate(document({ neuroimaging: entry }))).toBe(false);
  });

  it('reports all invalid fields, including URL credentials and malformed hosts', () => {
    const result = validateCatalogEntry('neuroimaging', {
      ...validEntry(),
      registry: 'a;b',
      title: '<x>',
      releaseHistoryUrl: 'https://user:password@example.org/history',
      remoteUrl: ['https://good.org', 'https://bad.org:invalid/']
    });
    expect(result).toEqual({
      ok: false,
      errors: expect.arrayContaining(
        ['registry', 'title', 'releaseHistoryUrl', 'remoteUrl'].map(field =>
          expect.stringContaining(`neuroimaging.${field}:`)
        )
      )
    });
  });

  it('agrees with the launch validator on single-directory storage names', () => {
    for (const mount of [
      'neurodesktop-storage',
      'a.b_c',
      '..',
      '.hidden',
      'a/b',
      ''
    ]) {
      let expected = true;
      try {
        validateStorageMount(mount);
      } catch {
        expected = false;
      }
      const result = validateCatalogEntry('neuroimaging', {
        ...validEntry(),
        defaultStorageMount: mount
      });
      expect(result.ok).toBe(expected);
    }
  });
});

describe('isEntryCompatible', () => {
  const entry = (minAppVersion?: string) => ({
    ...validEntry(),
    minAppVersion
  });

  it.each([
    ['2.1.0', '2.1.0', true],
    ['2.9.0', '2.10.0', true],
    ['2.2.0', '2.1.0', false],
    ['2.2.0', '2.2.0-beta.1', true],
    ['2.2.0', 'not-a-version', false]
  ])('min %s with app %s → %s', (min, app, expected) => {
    expect(isEntryCompatible(entry(min), app)).toBe(expected);
  });
});

describe('parseCatalogDocument', () => {
  it('extracts launchable domains without treating pipeline-only domains as broken images', () => {
    const desktop = {
      ...validEntry(),
      source_repositories: ['Example/images'],
      eessi_stacks: ['2025.06']
    };
    const raw = {
      schemaVersion: 1,
      domains: {
        microscopy: { source_repositories: ['Example/microcontainers'] },
        hpc: { source_repositories: [], eessi_stacks: ['2025.06'] },
        neuroimaging: desktop,
        preclinical: {
          source_repositories: ['Example/preclinical'],
          eessi_stacks: ['2025.06'],
          eessiCatalogUrl: 'https://example.org/preclinical/eessi.json'
        }
      }
    };
    expect(ajvValidate(raw)).toBe(true);
    expect(parseCatalogDocument(raw)).toEqual({
      ok: true,
      entries: { neuroimaging: desktop }
    });
  });

  it.each([
    [
      'missing schemaVersion',
      { domains: document({ test: validEntry() }).domains }
    ],
    [
      'future schemaVersion',
      { ...document({ test: validEntry() }), schemaVersion: 2 }
    ],
    [
      'string schemaVersion',
      { ...document({ test: validEntry() }), schemaVersion: '1' }
    ],
    ['domains as list', { schemaVersion: 1, domains: [] }],
    ['the old containers.json shape', { schemaVersion: 1, containers: {} }]
  ])('rejects %s', (_label, raw) => {
    expect(parseCatalogDocument(raw).ok).toBe(false);
    expect(ajvValidate(raw)).toBe(false);
  });
});

describe('deployment rules for catalog metadata', () => {
  it.each([
    [
      'empty source_repositories without eessi_stacks',
      { empty: { source_repositories: [] } }
    ],
    [
      'empty eessi_stacks',
      {
        neuroimaging: {
          source_repositories: ['NeuroDesk/neurocontainers'],
          eessi_stacks: []
        }
      }
    ],
    [
      'duplicate eessi_stacks',
      {
        neuroimaging: {
          source_repositories: ['NeuroDesk/neurocontainers'],
          eessi_stacks: ['2025.06', '2025.06']
        }
      }
    ],
    [
      'malformed eessi_stacks entry',
      {
        neuroimaging: {
          source_repositories: ['NeuroDesk/neurocontainers'],
          eessi_stacks: ['2025.6']
        }
      }
    ],
    [
      'eessiCatalogUrl without eessi_stacks',
      {
        neuroimaging: {
          source_repositories: ['NeuroDesk/neurocontainers'],
          eessiCatalogUrl:
            'https://apps-catalog.scigetorg.workers.dev/neuroimaging/eessi.json'
        }
      }
    ],
    [
      'non-https eessiCatalogUrl with eessi_stacks',
      {
        neuroimaging: {
          source_repositories: ['NeuroDesk/neurocontainers'],
          eessi_stacks: ['2025.06'],
          eessiCatalogUrl:
            'http://apps-catalog.scigetorg.workers.dev/neuroimaging/eessi.json'
        }
      }
    ],
    [
      'reserved domain ID eessi',
      {
        eessi: {
          source_repositories: ['NeuroDesk/neurocontainers']
        }
      }
    ],
    [
      'partial launch fields alongside EESSI fields',
      {
        preclinical: {
          source_repositories: ['NeuroDesk/neurocontainers'],
          eessi_stacks: ['2025.06'],
          tags: ['preclinical']
        }
      }
    ]
  ])('rejects %s', (_label, domains) => {
    expect(ajvValidate({ schemaVersion: 1, domains })).toBe(false);
  });

  it('rejects a domain with no source repositories', () => {
    expect(
      ajvValidate({
        schemaVersion: 1,
        domains: {
          neuroimaging: { ...validEntry(), eessi_stacks: ['2025.06'] }
        }
      })
    ).toBe(false);
  });
});

describe('bundled container configs', () => {
  it('every bundled yml passes the catalog validator', () => {
    const { ContainerCatalog } = require('../config/containerCatalog');
    const bundledDir = path.join(__dirname, '../../../container_installer');
    const ids = fs
      .readdirSync(bundledDir)
      .filter(f => /\.ya?ml$/.test(f))
      .map(f => f.replace(/\.ya?ml$/, ''))
      .sort();
    const catalog = new ContainerCatalog({
      url: '',
      bundledDir,
      appVersion: '999.0.0'
    });
    expect(ids).toContain('neurodesk');
    expect(catalog.getIds()).toEqual(ids);
  });
});

describe('isTrustedRegistry', () => {
  it.each([
    'docker.io/vnmd/neurodesktop',
    'ghcr.io/neurodesk/neurodesktop',
    'ghcr.io/scigetorg/microdesktop',
    'ghcr.io/scigetorg/desktops/microdesktop'
  ])('trusts %s', registry => {
    expect(isTrustedRegistry(registry)).toBe(true);
  });

  it.each([
    'vnmd/neurodesktop',
    'docker.io/vnmd/..',
    'docker.io/vnmd/x;id',
    'docker.io/vnmd',
    'docker.io/vnmd2/neurodesktop',
    'docker.io/vnmd-evil/neurodesktop',
    'docker.io/library/vnmd',
    'docker.io/scigetorg/microdesktop',
    'docker.io.example.org/vnmd/neurodesktop',
    'docker.io:5000/vnmd/neurodesktop',
    'example.org/docker.io/vnmd/neurodesktop',
    'ghcr.io/vnmd/neurodesktop',
    'ghcr.io/scigetorg-evil/microdesktop',
    'ghcr.io/evil/scigetorg/microdesktop',
    'ghcr.io.example.org/scigetorg/microdesktop',
    'myghcr.io/scigetorg/microdesktop',
    'localhost:5000/vnmd/neurodesktop',
    'neurodesktop',
    'constructor/vnmd/neurodesktop'
  ])('refuses "%s"', registry => {
    expect(isTrustedRegistry(registry)).toBe(false);
  });

  it.each([
    'docker.io/vnmd/neurodesktop',
    'ghcr.io/neurodesk/neurodesktop',
    'ghcr.io/scigetorg/microdesktop',
    'ghcr.io/tinyrange/neurodesktop-glass'
  ])('trusts %s for ndappx', registry => {
    expect(isTrustedNdappxRegistry(registry)).toBe(true);
  });

  it('refuses untrusted registries for ndappx', () => {
    expect(isTrustedNdappxRegistry('ghcr.io/evil/neurodesktop-glass')).toBe(
      false
    );
  });
});
