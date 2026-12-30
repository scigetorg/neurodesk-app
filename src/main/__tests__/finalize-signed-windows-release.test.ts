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
  matchesElectronUpdaterPublisher,
  parseDistinguishedName,
  verifySignerSubject
} = require('../../../scripts/finalize-signed-windows-release');

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { parseDn } = require('builder-util-runtime');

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

    // Deterministic synthetic binary larger than one Rabin chunk (>32 KB).
    const payload = crypto.randomBytes(96 * 1024);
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

    // Signed executable bytes must remain untouched so Authenticode stays valid.
    expect(fs.readFileSync(signedExePath).equals(payload)).toBe(true);

    // Returned metadata matches exact SHA-512 and byte size.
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

    // Rewritten manifest references final release filename and updated hash/size.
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

  it('rejects missing or empty signed installers', async () => {
    const manifestInputPath = path.join(tmpDir, 'latest.yml');
    fs.writeFileSync(manifestInputPath, 'version: 2.2.4\n', 'utf8');

    await expect(
      finalizeSignedWindowsRelease({
        signedExePath: path.join(tmpDir, 'missing.exe'),
        manifestInputPath
      })
    ).rejects.toThrow(/Signed installer not found/);

    const emptyExe = path.join(tmpDir, 'empty.exe');
    fs.writeFileSync(emptyExe, '');
    await expect(
      finalizeSignedWindowsRelease({
        signedExePath: emptyExe,
        manifestInputPath
      })
    ).rejects.toThrow(/empty or not a file/);
  });
});

describe('Authenticode signer DN parsing and exact identity verification', () => {
  const standardSubject =
    'CN=SignPath Foundation, O=SignPath Foundation, L=Lewes, S=Delaware, C=US';

  it('parses standard, quoted, escaped, and multi-valued DNs accurately', () => {
    const standard = parseDistinguishedName(standardSubject);
    expect(Object.fromEntries(standard.entries())).toEqual({
      CN: ['SignPath Foundation'],
      O: ['SignPath Foundation'],
      L: ['Lewes'],
      S: ['Delaware'],
      C: ['US']
    });

    const quotedWithCommasAndEquals = parseDistinguishedName(
      'CN="SignPath Foundation, Inc.", O="Open = Source; Org+Team", L=Lewes, ST=Delaware, C=US'
    );
    expect(Object.fromEntries(quotedWithCommasAndEquals.entries())).toEqual({
      CN: ['SignPath Foundation, Inc.'],
      O: ['Open = Source; Org+Team'],
      L: ['Lewes'],
      ST: ['Delaware'],
      C: ['US']
    });

    // Windows CertNameToStr doubled-quote escaping inside quotes.
    const doubledQuotes = parseDistinguishedName(
      'CN="SignPath ""Foundation"", Inc.", O="Test ""Quoted""", C=US'
    );
    expect(Object.fromEntries(doubledQuotes.entries())).toEqual({
      CN: ['SignPath "Foundation", Inc.'],
      O: ['Test "Quoted"'],
      C: ['US']
    });

    // Backslash-escaped quotes and backslashes inside quotes.
    const backslashInQuotes = parseDistinguishedName(
      'CN="SignPath \\"Foundation\\", Inc.", O="Back\\\\Slash", C=US'
    );
    expect(Object.fromEntries(backslashInQuotes.entries())).toEqual({
      CN: ['SignPath "Foundation", Inc.'],
      O: ['Back\\Slash'],
      C: ['US']
    });

    // RFC 2253 backslash-escaped commas, trailing space, and UTF-8 hex escapes.
    const rfc2253Escapes = parseDistinguishedName(
      'CN=SignPath\\, Inc., O=Caf\\C3\\A9\\2C Ltd.\\ , L=Lewes+S=Delaware; C=US'
    );
    expect(Object.fromEntries(rfc2253Escapes.entries())).toEqual({
      CN: ['SignPath, Inc.'],
      O: ['Café, Ltd. '],
      L: ['Lewes'],
      S: ['Delaware'],
      C: ['US']
    });
  });

  it('accepts exact plain CN and exact DN matches (including S and ST)', () => {
    expect(verifySignerSubject(standardSubject, 'SignPath Foundation')).toEqual(
      expect.objectContaining({
        mode: 'cn',
        matchedAttributes: { CN: ['SignPath Foundation'] }
      })
    );

    expect(verifySignerSubject(standardSubject, standardSubject)).toEqual(
      expect.objectContaining({
        mode: 'dn',
        matchedAttributes: {
          CN: ['SignPath Foundation'],
          O: ['SignPath Foundation'],
          L: ['Lewes'],
          S: ['Delaware'],
          C: ['US']
        }
      })
    );

    // Exact subset of DN attributes matches (mirrors electron-updater).
    expect(
      verifySignerSubject(
        standardSubject,
        'CN=SignPath Foundation, O=SignPath Foundation'
      ).mode
    ).toBe('dn');

    // Exact ST attribute match when certificate uses ST.
    const stSubject =
      'CN=SignPath Foundation, O=SignPath Foundation, L=Lewes, ST=Delaware, C=US';
    expect(verifySignerSubject(stSubject, stSubject).mode).toBe('dn');
  });

  it('accepts updater-compatible quoted DN values and escaped commas', async () => {
    const quotedSubject =
      'CN="SignPath Foundation, Inc.", O="SignPath Foundation, Inc.", L=Lewes, S=Delaware, C=US';

    // Plain publisher name containing a comma matches quoted CN in both validators.
    expect(
      verifySignerSubject(quotedSubject, 'SignPath Foundation, Inc.').mode
    ).toBe('cn');
    expect(
      await verifyWithElectronUpdater(
        quotedSubject,
        'SignPath Foundation, Inc.'
      )
    ).toBe(true);

    // Quoted expected DN matches quoted subject DN in both validators.
    expect(verifySignerSubject(quotedSubject, quotedSubject).mode).toBe('dn');
    expect(await verifyWithElectronUpdater(quotedSubject, quotedSubject)).toBe(
      true
    );

    // RFC 2253 backslash-escaped comma DN matches quoted subject DN in both validators.
    const escapedCommaDn =
      'CN=SignPath Foundation\\, Inc., O=SignPath Foundation\\, Inc., L=Lewes, S=Delaware, C=US';
    expect(verifySignerSubject(quotedSubject, escapedCommaDn).mode).toBe('dn');
    expect(await verifyWithElectronUpdater(quotedSubject, escapedCommaDn)).toBe(
      true
    );

    // Identical Windows doubled-quote DN is accepted by both strict DN and electron-updater.
    const doubledQuoteSubject =
      'CN="SignPath ""Open"", Inc.", O="SignPath Foundation", C=US';
    expect(
      verifySignerSubject(doubledQuoteSubject, doubledQuoteSubject).mode
    ).toBe('dn');
    expect(
      await verifyWithElectronUpdater(doubledQuoteSubject, doubledQuoteSubject)
    ).toBe(true);
  });

  it('rejects quoted and escaped identities that electron-updater@6.8.11 rejects at runtime', async () => {
    const doubledQuoteSubject =
      'CN="SignPath ""Open"", Inc.", O="SignPath Foundation", C=US';
    const backslashQuoteSubject =
      'CN="SignPath \\"Open\\", Inc.", O="SignPath Foundation", C=US';

    // builder-util-runtime parseDn strips "" inside quotes ("SignPath Open, Inc."),
    // so electron-updater@6.8.11 rejects plain CN 'SignPath "Open", Inc.'.
    expect(
      await verifyWithElectronUpdater(
        doubledQuoteSubject,
        'SignPath "Open", Inc.'
      )
    ).toBe(false);
    expect(() =>
      verifySignerSubject(doubledQuoteSubject, 'SignPath "Open", Inc.')
    ).toThrow(/rejected by electron-updater CN verification/);

    // builder-util-runtime parseDn does not unescape \" inside quotes, so it
    // misparses the DN and drops subsequent attributes (O, C).
    expect(
      await verifyWithElectronUpdater(
        doubledQuoteSubject,
        backslashQuoteSubject
      )
    ).toBe(false);
    expect(() =>
      verifySignerSubject(doubledQuoteSubject, backslashQuoteSubject)
    ).toThrow(/electron-updater's DN parser drops expected attribute/);

    // Even when both sides use \" inside quotes, parseDn silently drops O and C,
    // which would weaken runtime checks; CI must reject it.
    expect(() =>
      verifySignerSubject(backslashQuoteSubject, backslashQuoteSubject)
    ).toThrow(/electron-updater's DN parser drops expected attribute/);

    // Plain CN against a backslash-escaped quoted subject is also rejected by updater.
    expect(
      await verifyWithElectronUpdater(
        backslashQuoteSubject,
        'SignPath "Open", Inc.'
      )
    ).toBe(false);
    expect(() =>
      verifySignerSubject(backslashQuoteSubject, 'SignPath "Open", Inc.')
    ).toThrow(/rejected by electron-updater CN verification/);

    // Quote-stripped plain CN that updater would accept loosely must still be
    // rejected by strict DN validation (prevents accepting wrong CN).
    expect(
      await verifyWithElectronUpdater(
        doubledQuoteSubject,
        'SignPath Open, Inc.'
      )
    ).toBe(true);
    expect(() =>
      verifySignerSubject(doubledQuoteSubject, 'SignPath Open, Inc.')
    ).toThrow(/Unexpected Authenticode signer subject/);

    // RFC 2253 multi-byte UTF-8 hex escapes (\C3\A9) are decoded as Latin-1 by
    // parseDn, so electron-updater rejects them against UTF-8 subjects.
    const utf8Subject = 'CN=Café, O=SignPath Foundation, C=US';
    const utf8HexExpected = 'CN=Caf\\C3\\A9, O=SignPath Foundation, C=US';
    expect(await verifyWithElectronUpdater(utf8Subject, utf8HexExpected)).toBe(
      false
    );
    expect(() => verifySignerSubject(utf8Subject, utf8HexExpected)).toThrow(
      /rejected by electron-updater DN verification/
    );

    // Backslash-space followed by a hex digit (\ a) is misparsed as 0x0a by parseDn.
    const spaceHexSubject = 'CN=SignPath a, O=SignPath Foundation, C=US';
    const spaceHexExpected = 'CN=SignPath\\ a, O=SignPath Foundation, C=US';
    expect(
      await verifyWithElectronUpdater(spaceHexSubject, spaceHexExpected)
    ).toBe(false);
    expect(() =>
      verifySignerSubject(spaceHexSubject, spaceHexExpected)
    ).toThrow(/rejected by electron-updater DN verification/);
  });

  it('rejects partial, prefix, suffix, and superstring CN or DN matches', () => {
    // Prefix, suffix, and partial CN matches must fail.
    for (const badExpected of [
      'SignPath',
      'Foundation',
      'SignPath Found',
      'SignPath Foundation Inc',
      'Evil SignPath Foundation'
    ]) {
      expect(() => verifySignerSubject(standardSubject, badExpected)).toThrow(
        /Unexpected Authenticode signer subject/
      );
    }

    // Longer certificate CN must not match shorter expected publisher name.
    const longerCnSubject =
      'CN=SignPath Foundation Evil LLC, O=SignPath Foundation, L=Lewes, S=Delaware, C=US';
    expect(() =>
      verifySignerSubject(longerCnSubject, 'SignPath Foundation')
    ).toThrow(/Unexpected Authenticode signer subject/);

    // Prefix of certificate CN must not match.
    const prefixedCnSubject =
      'CN=Evil SignPath Foundation, O=SignPath Foundation, L=Lewes, S=Delaware, C=US';
    expect(() =>
      verifySignerSubject(prefixedCnSubject, 'SignPath Foundation')
    ).toThrow(/Unexpected Authenticode signer subject/);

    // Partial match against quoted CN must fail.
    const quotedSubject =
      'CN="SignPath Foundation, Inc.", O="SignPath Foundation, Inc.", L=Lewes, S=Delaware, C=US';
    expect(() =>
      verifySignerSubject(quotedSubject, 'SignPath Foundation')
    ).toThrow(/Unexpected Authenticode signer subject/);

    // Partial/prefix/suffix matches on individual DN attributes (O, L, S, C) must fail.
    for (const badDn of [
      'CN=SignPath Foundation, O=SignPath',
      'CN=SignPath Foundation, O=Foundation',
      'CN=SignPath Foundation, O=SignPath Foundation, L=Lew',
      'CN=SignPath Foundation, O=SignPath Foundation, L=Lewes, S=Del',
      'CN=SignPath Foundation, O=SignPath Foundation, L=Lewes, S=Delaware, C=U'
    ]) {
      expect(() => verifySignerSubject(standardSubject, badDn)).toThrow(
        /Unexpected Authenticode signer subject/
      );
    }

    // Longer DN attribute in certificate must not match shorter expected attribute.
    const longerOrgSubject =
      'CN=SignPath Foundation, O=SignPath Foundation LLC, L=Lewes, S=Delaware, C=US';
    expect(() =>
      verifySignerSubject(
        longerOrgSubject,
        'CN=SignPath Foundation, O=SignPath Foundation'
      )
    ).toThrow(/Unexpected Authenticode signer subject/);

    // Substring injection inside another attribute (e.g. OU=CN=SignPath Foundation) must fail.
    const injectedCnSubject =
      'CN=Attacker Corp, OU="CN=SignPath Foundation", O=Attacker Corp, C=US';
    expect(() =>
      verifySignerSubject(injectedCnSubject, 'SignPath Foundation')
    ).toThrow(/Unexpected Authenticode signer subject/);

    // Duplicate CN attributes must not bypass exact single-CN check.
    const duplicateCnSubject =
      'CN=Attacker Corp, CN=SignPath Foundation, O=Attacker Corp, C=US';
    expect(() =>
      verifySignerSubject(duplicateCnSubject, 'SignPath Foundation')
    ).toThrow(/Unexpected Authenticode signer subject/);
  });

  it('rejects S vs ST key mismatches and malformed or empty DNs', () => {
    // electron-updater matches exact DN keys (S vs ST), so CI must reject mismatches.
    expect(() =>
      verifySignerSubject(
        standardSubject,
        'CN=SignPath Foundation, O=SignPath Foundation, L=Lewes, ST=Delaware, C=US'
      )
    ).toThrow(/S vs ST/);

    // Missing required attribute in certificate.
    expect(() =>
      verifySignerSubject(
        'CN=SignPath Foundation, C=US',
        'CN=SignPath Foundation, O=SignPath Foundation'
      )
    ).toThrow(/attribute 'O' expected 'SignPath Foundation', got '<missing>'/);

    // Empty inputs and malformed DNs.
    expect(() => verifySignerSubject('', 'SignPath Foundation')).toThrow(
      /subject is empty/
    );
    expect(() => verifySignerSubject(standardSubject, '   ')).toThrow(
      /publisher name is empty/
    );
    expect(() => parseDistinguishedName('CN="Unclosed Quote, O=Test')).toThrow(
      /unclosed quote/
    );
    expect(() => parseDistinguishedName('CN=Trailing\\')).toThrow(
      /trailing backslash/
    );
    expect(() => parseDistinguishedName('CN=SignPath Foundation, ')).toThrow(
      /trailing delimiter/
    );
    expect(() => parseDistinguishedName('CN="Quoted"extra, C=US')).toThrow(
      /unexpected character/
    );
    expect(() =>
      verifySignerSubject(standardSubject, 'CN=SignPath Foundation, bogus')
    ).toThrow(/Malformed Distinguished Name/);
    expect(() => verifySignerSubject(standardSubject, 'CN=')).toThrow(
      /empty 'CN' attribute/
    );
  });

  it('maintains exact parity with electron-updater@6.8.11 verifier and never accepts what updater rejects', async () => {
    const samples = [
      standardSubject,
      'CN="SignPath Foundation, Inc.", O="SignPath Foundation, Inc.", L=Lewes, S=Delaware, C=US',
      'CN=SignPath Foundation\\, Inc., O=SignPath Foundation, C=US'
    ];
    for (const sample of samples) {
      const ours = parseDistinguishedName(sample);
      const theirs = parseDn(sample);
      for (const [key, value] of theirs.entries()) {
        expect(ours.get(key)).toEqual([value]);
      }
    }

    const matrix: Array<{
      subject: string;
      expected: string;
      updaterAccepts: boolean;
      strictAndUpdaterAccepts: boolean;
    }> = [
      {
        subject: standardSubject,
        expected: 'SignPath Foundation',
        updaterAccepts: true,
        strictAndUpdaterAccepts: true
      },
      {
        subject: standardSubject,
        expected: standardSubject,
        updaterAccepts: true,
        strictAndUpdaterAccepts: true
      },
      {
        subject:
          'CN="SignPath Foundation, Inc.", O="SignPath Foundation, Inc.", L=Lewes, S=Delaware, C=US',
        expected: 'SignPath Foundation, Inc.',
        updaterAccepts: true,
        strictAndUpdaterAccepts: true
      },
      {
        subject:
          'CN="SignPath Foundation, Inc.", O="SignPath Foundation, Inc.", L=Lewes, S=Delaware, C=US',
        expected:
          'CN=SignPath Foundation\\, Inc., O=SignPath Foundation\\, Inc., L=Lewes, S=Delaware, C=US',
        updaterAccepts: true,
        strictAndUpdaterAccepts: true
      },
      {
        subject: 'CN="SignPath ""Open"", Inc.", O="SignPath Foundation", C=US',
        expected: 'SignPath "Open", Inc.',
        updaterAccepts: false,
        strictAndUpdaterAccepts: false
      },
      {
        subject: 'CN="SignPath ""Open"", Inc.", O="SignPath Foundation", C=US',
        expected:
          'CN="SignPath \\"Open\\", Inc.", O="SignPath Foundation", C=US',
        updaterAccepts: false,
        strictAndUpdaterAccepts: false
      },
      {
        subject: 'CN=Attacker Corp, CN=SignPath Foundation, O=Attacker, C=US',
        expected: 'SignPath Foundation',
        updaterAccepts: true,
        strictAndUpdaterAccepts: false
      },
      {
        subject: standardSubject,
        expected: 'CN=SignPath Foundation, bogus',
        updaterAccepts: true,
        strictAndUpdaterAccepts: false
      },
      {
        subject: standardSubject,
        expected: 'SignPath',
        updaterAccepts: false,
        strictAndUpdaterAccepts: false
      }
    ];

    for (const row of matrix) {
      const actualUpdater = await verifyWithElectronUpdater(
        row.subject,
        row.expected
      );
      expect(actualUpdater).toBe(row.updaterAccepts);
      expect(
        matchesElectronUpdaterPublisher(row.subject, row.expected).matches
      ).toBe(actualUpdater);

      let verifierAccepted = false;
      try {
        verifySignerSubject(row.subject, row.expected);
        verifierAccepted = true;
      } catch {
        verifierAccepted = false;
      }
      expect(verifierAccepted).toBe(row.strictAndUpdaterAccepts);
      // Critical invariant: CI verifier must NEVER accept what electron-updater rejects.
      if (verifierAccepted) {
        expect(actualUpdater).toBe(true);
      }
    }
  });

  it('supports --verify-signer-only CLI mode via environment variables', () => {
    const quotedSubject =
      'CN="SignPath Foundation, Inc.", O="SignPath Foundation, Inc.", L=Lewes, S=Delaware, C=US';

    const ok = childProcess.spawnSync(
      process.execPath,
      [scriptPath, '--verify-signer-only'],
      {
        env: {
          ...process.env,
          SIGNER_SUBJECT: quotedSubject,
          EXPECTED_PUBLISHER:
            'CN=SignPath Foundation\\, Inc., O=SignPath Foundation\\, Inc., L=Lewes, S=Delaware, C=US'
        },
        encoding: 'utf8'
      }
    );
    expect(ok.status).toBe(0);

    const failIncompatibleQuotes = childProcess.spawnSync(
      process.execPath,
      [scriptPath, '--verify-signer-only'],
      {
        env: {
          ...process.env,
          SIGNER_SUBJECT:
            'CN="SignPath ""Foundation"", Inc.", O="SignPath Foundation, Inc.", L=Lewes, S=Delaware, C=US',
          EXPECTED_PUBLISHER:
            'CN="SignPath \\"Foundation\\", Inc.", O="SignPath Foundation, Inc.", L=Lewes, S=Delaware, C=US'
        },
        encoding: 'utf8'
      }
    );
    expect(failIncompatibleQuotes.status).not.toBe(0);
    expect(failIncompatibleQuotes.stderr).toContain('electron-updater');

    const fail = childProcess.spawnSync(
      process.execPath,
      [scriptPath, '--verify-signer-only'],
      {
        env: {
          ...process.env,
          SIGNER_SUBJECT:
            'CN=SignPath Foundation Evil, O=SignPath Foundation, L=Lewes, S=Delaware, C=US',
          EXPECTED_PUBLISHER: 'SignPath Foundation'
        },
        encoding: 'utf8'
      }
    );
    expect(fail.status).not.toBe(0);
    expect(fail.stderr).toContain('Unexpected Authenticode signer subject');
  });
});
