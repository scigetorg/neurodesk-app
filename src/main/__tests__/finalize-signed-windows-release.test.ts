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
  parseDistinguishedName,
  verifySignerSubject
} = require('../../../scripts/finalize-signed-windows-release');

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { parseDn } = require('builder-util-runtime');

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

  it('accepts quoted DN values and cross-representation escaped DNs', () => {
    const quotedSubject =
      'CN="SignPath Foundation, Inc.", O="SignPath Foundation, Inc.", L=Lewes, S=Delaware, C=US';

    // Plain publisher name containing a comma matches quoted CN.
    expect(
      verifySignerSubject(quotedSubject, 'SignPath Foundation, Inc.').mode
    ).toBe('cn');

    // Quoted expected DN matches quoted subject DN.
    expect(verifySignerSubject(quotedSubject, quotedSubject).mode).toBe('dn');

    // RFC 2253 backslash-escaped expected DN matches quoted subject DN.
    expect(
      verifySignerSubject(
        quotedSubject,
        'CN=SignPath Foundation\\, Inc., O=SignPath Foundation\\, Inc., L=Lewes, S=Delaware, C=US'
      ).mode
    ).toBe('dn');

    // Windows doubled quotes and backslash-escaped quotes represent the same value.
    const doubledQuoteSubject =
      'CN="SignPath ""Open"", Inc.", O="SignPath Foundation", C=US';
    expect(
      verifySignerSubject(doubledQuoteSubject, 'SignPath "Open", Inc.').mode
    ).toBe('cn');
    expect(
      verifySignerSubject(
        doubledQuoteSubject,
        'CN="SignPath \\"Open\\", Inc.", O="SignPath Foundation", C=US'
      ).mode
    ).toBe('dn');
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

  it('agrees with builder-util-runtime parseDn used by electron-updater', () => {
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
  });

  it('supports --verify-signer-only CLI mode via environment variables', () => {
    const quotedSubject =
      'CN="SignPath ""Foundation"", Inc.", O="SignPath Foundation, Inc.", L=Lewes, S=Delaware, C=US';

    const ok = childProcess.spawnSync(
      process.execPath,
      [scriptPath, '--verify-signer-only'],
      {
        env: {
          ...process.env,
          SIGNER_SUBJECT: quotedSubject,
          EXPECTED_PUBLISHER:
            'CN="SignPath \\"Foundation\\", Inc.", O="SignPath Foundation, Inc.", L=Lewes, S=Delaware, C=US'
        },
        encoding: 'utf8'
      }
    );
    expect(ok.status).toBe(0);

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
