import * as childProcess from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';
import * as yaml from 'js-yaml';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const {
  finalizeSignedWindowsRelease,
  verifySignerSubject
} = require('../../../scripts/finalize-signed-windows-release');

// eslint-disable-next-line @typescript-eslint/no-var-requires
const {
  verifySignature: verifyElectronUpdaterSignature
} = require('electron-updater/out/windowsExecutableCodeSignatureVerifier');

async function verifyWithElectronUpdater(
  subject: string,
  expectedPublisher: string
): Promise<boolean> {
  const dummyPath = path.join(os.tmpdir(), 'ScigetApp-Setup.exe');
  const payload = JSON.stringify({
    Status: 0,
    Path: dummyPath,
    SignerCertificate: {
      Subject: subject
    }
  });
  const logger = {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn()
  };
  const nodeChildProcess = require('child_process');
  const spy = jest
    .spyOn(nodeChildProcess, 'execFile')
    .mockImplementation((...args: any[]) => {
      const cb = args[args.length - 1];
      cb(null, payload, '');
      return {} as any;
    });
  try {
    const result = await verifyElectronUpdaterSignature(
      [expectedPublisher],
      dummyPath,
      logger
    );
    return result === null;
  } finally {
    spy.mockRestore();
  }
}

const scriptPath = path.resolve(
  __dirname,
  '../../../scripts/finalize-signed-windows-release.js'
);

describe('finalize-signed-windows-release script', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sciget-signpath-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('regenerates blockmap and updates latest.yml without modifying the signed installer', async () => {
    const signedExePath = path.join(tmpDir, 'ScigetApp-Setup.exe');
    const blockmapOutputPath = path.join(
      tmpDir,
      'ScigetApp-Setup.exe.blockmap'
    );
    const manifestInputPath = path.join(tmpDir, 'latest.yml');
    const manifestOutputPath = path.join(tmpDir, 'latest.release.yml');

    // Cover more than one block and end with a partial block.
    const payload = Buffer.concat([
      Buffer.alloc(48 * 1024, 0x41),
      Buffer.alloc(48 * 1024, 0x42),
      Buffer.from('signed')
    ]);
    fs.writeFileSync(signedExePath, payload);
    const expectedSha512 = crypto
      .createHash('sha512')
      .update(payload)
      .digest('base64');

    fs.writeFileSync(
      manifestInputPath,
      [
        'version: 2.2.4',
        'files:',
        '  - url: ScigetApp-Setup.exe',
        '    sha512: staleUnsignedHash==',
        '    size: 1234',
        'path: ScigetApp-Setup.exe',
        'sha512: staleUnsignedHash==',
        "releaseDate: '2026-12-26T00:00:00.000Z'",
        ''
      ].join('\n'),
      'utf8'
    );

    const result = await finalizeSignedWindowsRelease({
      signedExePath,
      blockmapOutputPath,
      manifestInputPath,
      manifestOutputPath,
      releaseFileName: 'ScigetApp-Setup-Windows.exe'
    });

    expect(fs.readFileSync(signedExePath).equals(payload)).toBe(true);

    expect(result.sha512).toBe(expectedSha512);
    expect(result.size).toBe(payload.length);

    // Blockmap is valid gzipped blockmap v2 JSON covering the entire binary.
    const rawBlockmap = zlib
      .gunzipSync(fs.readFileSync(blockmapOutputPath))
      .toString('utf8');
    const parsedBlockmap = JSON.parse(rawBlockmap);
    expect(parsedBlockmap.version).toBe('2');
    expect(parsedBlockmap.files).toHaveLength(1);
    expect(parsedBlockmap.files[0].offset).toBe(0);
    const totalChunkBytes = parsedBlockmap.files[0].sizes.reduce(
      (sum: number, n: number) => sum + n,
      0
    );
    expect(totalChunkBytes).toBe(payload.length);
    expect(parsedBlockmap.files[0].checksums).toHaveLength(
      parsedBlockmap.files[0].sizes.length
    );

    const manifest = yaml.load(
      fs.readFileSync(manifestOutputPath, 'utf8')
    ) as any;
    expect(manifest.version).toBe('2.2.4');
    expect(manifest.path).toBe('ScigetApp-Setup-Windows.exe');
    expect(manifest.sha512).toBe(expectedSha512);
    expect(manifest.files).toEqual([
      {
        url: 'ScigetApp-Setup-Windows.exe',
        sha512: expectedSha512,
        size: payload.length
      }
    ]);
    expect(manifest.releaseDate).toBe('2026-12-26T00:00:00.000Z');
  });

  it('keeps the previous release intact when the signing service returns an empty file', async () => {
    const signedExePath = path.join(tmpDir, 'ScigetApp-Setup.exe');
    const manifestInputPath = path.join(tmpDir, 'latest.yml');
    const previousManifest = 'version: 2.2.3\nsha512: published\n';
    fs.writeFileSync(manifestInputPath, previousManifest);
    fs.writeFileSync(`${signedExePath}.blockmap`, 'published blockmap');
    fs.writeFileSync(signedExePath, '');

    await expect(
      finalizeSignedWindowsRelease({ signedExePath, manifestInputPath })
    ).rejects.toThrow(/empty/i);
    expect(fs.readFileSync(manifestInputPath, 'utf8')).toBe(previousManifest);
    expect(fs.readFileSync(`${signedExePath}.blockmap`, 'utf8')).toBe(
      'published blockmap'
    );
  });
});

describe('Authenticode publisher compatibility with electron-updater', () => {
  const publisher = 'SignPath Foundation';
  const standard =
    'CN=SignPath Foundation, O=SignPath Foundation, L=Lewes, S=Delaware, C=US';
  const quoted =
    'CN="SignPath Foundation, Inc.", O="SignPath Foundation, Inc.", C=US';
  const doubledQuotes =
    'CN="SignPath ""Open"", Inc.", O="SignPath Foundation", C=US';
  const escapedQuotes = String.raw`CN="SignPath \"Open\", Inc.", O="SignPath Foundation", C=US`;

  // Only PowerShell's certificate lookup is stubbed. The updater used by
  // installed clients independently checks each identity against its allowlist.
  it.each([
    ['plain publisher', standard, publisher, { CN: [publisher] }],
    [
      'attribute subset',
      standard,
      'O=SignPath Foundation, S=Delaware',
      { O: [publisher], S: ['Delaware'] }
    ],
    [
      'quoted comma in CN',
      quoted,
      'SignPath Foundation, Inc.',
      { CN: ['SignPath Foundation, Inc.'] }
    ],
    [
      'escaped comma in a DN',
      quoted,
      'CN=SignPath Foundation\\, Inc., C=US',
      { CN: ['SignPath Foundation, Inc.'], C: ['US'] }
    ],
    [
      'Windows doubled quotes',
      doubledQuotes,
      doubledQuotes,
      { CN: ['SignPath "Open", Inc.'], O: [publisher], C: ['US'] }
    ]
  ] as const)(
    'accepts a compatible %s',
    async (_name, subject, expected, attributes) => {
      expect(await verifyWithElectronUpdater(subject, expected)).toBe(true);
      expect(verifySignerSubject(subject, expected).matchedAttributes).toEqual(
        attributes
      );
    }
  );

  it.each([
    ['a literal quote in a plain CN', doubledQuotes, 'SignPath "Open", Inc.'],
    ['UTF-8 hex escapes', 'CN=Café, C=US', 'CN=Caf\\C3\\A9, C=US'],
    [
      'an escaped space followed by a hex digit',
      'CN=SignPath a, C=US',
      'CN=SignPath\\ a, C=US'
    ],
    ['different state keys', standard, 'CN=SignPath Foundation, ST=Delaware']
  ])(
    'blocks a release that the updater would reject for %s',
    async (_name, subject, expected) => {
      expect(await verifyWithElectronUpdater(subject, expected)).toBe(false);
      expect(() => verifySignerSubject(subject, expected)).toThrow(
        /electron-updater/
      );
    }
  );

  it.each([
    [
      'duplicate common names',
      'CN=Attacker, CN=SignPath Foundation, C=US',
      publisher,
      /exact CN/
    ],
    ['a stripped quote', doubledQuotes, 'SignPath Open, Inc.', /exact CN/],
    [
      'omitted attributes after an escaped quote',
      escapedQuotes,
      escapedQuotes,
      /drops expected attribute/
    ],
    [
      'a malformed attribute after a valid one',
      standard,
      'CN=SignPath Foundation, bogus',
      /Malformed/
    ],
    [
      'an unclosed quoted value',
      standard,
      'CN=SignPath Foundation, O="SignPath Foundation',
      /unclosed quote/
    ]
  ] as const)(
    'rejects %s even when the updater accepts the identity',
    async (_name, subject, expected, reason) => {
      expect(await verifyWithElectronUpdater(subject, expected)).toBe(true);
      expect(() => verifySignerSubject(subject, expected)).toThrow(reason);
    }
  );

  it.each([
    ['a publisher suffix', 'CN=Evil SignPath Foundation, C=US', publisher],
    [
      'a CN embedded in a different attribute',
      'CN=Other, OU="CN=SignPath Foundation", C=US',
      publisher
    ],
    ['a partial organization', standard, 'CN=SignPath Foundation, O=SignPath'],
    [
      'a missing organization',
      'CN=SignPath Foundation, C=US',
      'CN=SignPath Foundation, O=SignPath Foundation'
    ]
  ])('does not sign off on %s', (_name, subject, expected) => {
    expect(() => verifySignerSubject(subject, expected)).toThrow(
      /Unexpected Authenticode signer subject/
    );
  });

  it('uses the CI publisher setting and returns a failing exit code for a lookalike signer', () => {
    const verify = (subject: string) =>
      childProcess.spawnSync(
        process.execPath,
        [scriptPath, '--verify-signer-only'],
        {
          env: {
            ...process.env,
            SIGNER_SUBJECT: subject,
            EXPECTED_PUBLISHER: publisher
          },
          encoding: 'utf8'
        }
      );
    const signed = verify(standard);
    expect(signed.status).toBe(0);
    expect(signed.stdout).toContain('Verified signer identity');

    const lookalike = verify(
      'CN=SignPath Foundation Evil LLC, O=SignPath Foundation, C=US'
    );
    expect(lookalike.status).toBe(1);
    expect(lookalike.stderr).toContain(
      'Unexpected Authenticode signer subject'
    );
  });
});
