const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');
const {
  buildBlockMap
} = require('app-builder-lib/out/targets/blockmap/blockmap');

function loadElectronUpdaterParseDn() {
  try {
    const updaterDir = path.dirname(
      require.resolve('electron-updater/package.json')
    );
    const runtimePath = require.resolve('builder-util-runtime', {
      paths: [updaterDir]
    });
    const runtime = require(runtimePath);
    if (runtime && typeof runtime.parseDn === 'function') {
      return runtime.parseDn;
    }
  } catch {
    // Fall back to direct builder-util-runtime resolution below.
  }
  const { parseDn } = require('builder-util-runtime');
  return parseDn;
}

const parseElectronUpdaterDn = loadElectronUpdaterParseDn();

/**
 * Regenerate a standalone gzip `.blockmap` and update `latest.yml` for a
 * Windows NSIS installer that was code-signed after `electron-builder` ran
 * (for example via SignPath Foundation).
 *
 * The signed executable is never modified on disk, preserving its Authenticode
 * signature.
 */
async function finalizeSignedWindowsRelease(options) {
  const {
    signedExePath,
    blockmapOutputPath,
    manifestInputPath,
    manifestOutputPath,
    releaseFileName = 'ScigetApp-Setup-Windows.exe'
  } = options;

  if (!signedExePath || !fs.existsSync(signedExePath)) {
    throw new Error(`Signed installer not found: ${signedExePath}`);
  }
  const stat = fs.statSync(signedExePath);
  if (!stat.isFile() || stat.size === 0) {
    throw new Error(
      `Signed installer is empty or not a file: ${signedExePath}`
    );
  }

  const rawManifest = fs.readFileSync(manifestInputPath, 'utf8');
  const parsed = yaml.load(rawManifest);
  if (!parsed || typeof parsed !== 'object') {
    throw new Error(`Invalid update manifest YAML: ${manifestInputPath}`);
  }

  const resolvedBlockmapPath =
    blockmapOutputPath || `${signedExePath}.blockmap`;
  fs.mkdirSync(path.dirname(resolvedBlockmapPath), { recursive: true });

  const blockMapResult = await buildBlockMap(
    signedExePath,
    'gzip',
    resolvedBlockmapPath
  );

  if (
    !blockMapResult ||
    typeof blockMapResult.sha512 !== 'string' ||
    typeof blockMapResult.size !== 'number'
  ) {
    throw new Error('Failed to compute blockmap metadata for signed installer');
  }

  parsed.files = [
    {
      url: releaseFileName,
      sha512: blockMapResult.sha512,
      size: blockMapResult.size
    }
  ];
  parsed.path = releaseFileName;
  parsed.sha512 = blockMapResult.sha512;

  const updatedYaml = yaml.dump(parsed, { lineWidth: -1, noRefs: true });
  const resolvedManifestOutput = manifestOutputPath || manifestInputPath;
  fs.mkdirSync(path.dirname(resolvedManifestOutput), { recursive: true });
  fs.writeFileSync(resolvedManifestOutput, updatedYaml, 'utf8');

  return {
    sha512: blockMapResult.sha512,
    size: blockMapResult.size,
    blockmapOutputPath: resolvedBlockmapPath,
    manifestOutputPath: resolvedManifestOutput,
    manifestYaml: updatedYaml
  };
}

const HEX_PAIR_RE = /^[0-9a-fA-F]{2}$/;
const DN_KEY_RE = /^(?:[A-Za-z][A-Za-z0-9.-]*|\d+(?:\.\d+)+)$/;

function decodeHexEscapes(str, startIndex) {
  const bytes = [];
  let i = startIndex;
  while (
    i + 2 < str.length &&
    str[i] === '\\' &&
    HEX_PAIR_RE.test(str.slice(i + 1, i + 3))
  ) {
    bytes.push(parseInt(str.slice(i + 1, i + 3), 16));
    i += 3;
  }
  return {
    text: Buffer.from(bytes).toString('utf8'),
    nextIndex: i
  };
}

/**
 * Parse an X.500 / RFC 2253 / Windows X509Certificate2.Subject Distinguished
 * Name into a Map from attribute key (e.g. "CN", "O", "L", "S", "ST", "C")
 * to an array of exact unescaped attribute values.
 *
 * Handles:
 * - Quoted attribute values containing commas, semicolons, pluses, or equals
 * - Escaped quotes inside quoted values (`""` from Windows CertNameToStr and
 *   `\"` from RFC-style escaping)
 * - Backslash-escaped characters (`\,`, `\"`, `\\`, `\ `, etc.) and RFC 2253
 *   UTF-8 hex escapes (`\2C`, `\C3\A9`)
 * - Multi-valued RDNs (`+`) and semicolon separators (`;`)
 */
function parseDistinguishedName(dn) {
  if (typeof dn !== 'string') {
    throw new Error('Distinguished Name must be a string');
  }

  const len = dn.length;
  const result = new Map();
  let i = 0;

  while (i < len && (dn[i] === ' ' || dn[i] === '\t')) {
    i++;
  }
  if (i === len) {
    return result;
  }

  while (i < len) {
    while (i < len && (dn[i] === ' ' || dn[i] === '\t')) {
      i++;
    }

    const keyStart = i;
    while (
      i < len &&
      dn[i] !== '=' &&
      dn[i] !== ',' &&
      dn[i] !== ';' &&
      dn[i] !== '+' &&
      dn[i] !== '"' &&
      dn[i] !== '\\'
    ) {
      i++;
    }

    if (i >= len || dn[i] !== '=') {
      throw new Error(
        `Malformed Distinguished Name near '${dn.slice(keyStart)}'`
      );
    }

    const key = dn.slice(keyStart, i).trim();
    if (!DN_KEY_RE.test(key)) {
      throw new Error(`Invalid Distinguished Name attribute key '${key}'`);
    }
    i++; // consume '='

    while (i < len && (dn[i] === ' ' || dn[i] === '\t')) {
      i++;
    }

    let value = '';
    let trailingSpaces = '';
    let inQuotes = false;
    let sawClosingQuote = false;
    let hasDelimiterAfter = false;

    while (i < len) {
      const ch = dn[i];

      if (inQuotes) {
        if (ch === '\\') {
          if (i + 1 >= len) {
            throw new Error(
              'Malformed Distinguished Name: trailing backslash inside quotes'
            );
          }
          if (i + 2 < len && HEX_PAIR_RE.test(dn.slice(i + 1, i + 3))) {
            const decoded = decodeHexEscapes(dn, i);
            value += decoded.text;
            i = decoded.nextIndex;
          } else {
            value += dn[i + 1];
            i += 2;
          }
        } else if (ch === '"') {
          if (i + 1 < len && dn[i + 1] === '"') {
            value += '"';
            i += 2;
          } else {
            inQuotes = false;
            sawClosingQuote = true;
            i++;
          }
        } else {
          value += ch;
          i++;
        }
        continue;
      }

      if (ch === ',' || ch === ';' || ch === '+') {
        hasDelimiterAfter = true;
        i++;
        break;
      }

      if (ch === ' ' || ch === '\t') {
        trailingSpaces += ch;
        i++;
        continue;
      }

      if (sawClosingQuote) {
        throw new Error(
          `Malformed Distinguished Name: unexpected character '${ch}' after closing quote`
        );
      }

      if (ch === '"') {
        if (value.length > 0 || trailingSpaces.length > 0) {
          throw new Error(
            'Malformed Distinguished Name: unexpected quote in unquoted value'
          );
        }
        inQuotes = true;
        i++;
        continue;
      }

      if (trailingSpaces.length > 0) {
        value += trailingSpaces;
        trailingSpaces = '';
      }

      if (ch === '\\') {
        if (i + 1 >= len) {
          throw new Error('Malformed Distinguished Name: trailing backslash');
        }
        if (i + 2 < len && HEX_PAIR_RE.test(dn.slice(i + 1, i + 3))) {
          const decoded = decodeHexEscapes(dn, i);
          value += decoded.text;
          i = decoded.nextIndex;
        } else {
          value += dn[i + 1];
          i += 2;
        }
        continue;
      }

      value += ch;
      i++;
    }

    if (inQuotes) {
      throw new Error('Malformed Distinguished Name: unclosed quote');
    }

    const existing = result.get(key);
    if (existing) {
      existing.push(value);
    } else {
      result.set(key, [value]);
    }

    if (hasDelimiterAfter) {
      while (i < len && (dn[i] === ' ' || dn[i] === '\t')) {
        i++;
      }
      if (i >= len) {
        throw new Error('Malformed Distinguished Name: trailing delimiter');
      }
    }
  }

  return result;
}

function hasUnquotedEquals(str) {
  let inQuotes = false;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === '\\') {
      i++;
      continue;
    }
    if (ch === '"') {
      if (inQuotes && i + 1 < str.length && str[i + 1] === '"') {
        i++;
        continue;
      }
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes && ch === '=') {
      return true;
    }
  }
  return false;
}

/**
 * Mirror electron-updater's Windows signature verifier subject matching
 * (`windowsExecutableCodeSignatureVerifier.ts` + `builder-util-runtime`'s
 * `parseDn`) so CI never accepts a signer subject / expected publisher pair
 * that electron-updater would reject on end-user auto-updates.
 */
function matchesElectronUpdaterPublisher(subject, expectedPublisher) {
  const updaterSubject = parseElectronUpdaterDn(subject);
  const updaterExpected = parseElectronUpdaterDn(expectedPublisher);

  if (updaterExpected.size > 0) {
    const mismatched = [];
    for (const [key, expectedValue] of updaterExpected.entries()) {
      const actualValue = updaterSubject.get(key);
      if (actualValue !== expectedValue) {
        mismatched.push(
          `attribute '${key}' expected '${expectedValue}', got '${
            actualValue === undefined ? '<missing>' : actualValue
          }'`
        );
      }
    }
    return {
      matches: mismatched.length === 0,
      mode: 'dn',
      reason: mismatched.join('; '),
      updaterExpected,
      updaterSubject
    };
  }

  const actualCn = updaterSubject.get('CN');
  const matches = expectedPublisher === actualCn;
  return {
    matches,
    mode: 'cn',
    reason: matches
      ? ''
      : `expected exact CN='${expectedPublisher}', got '${
          actualCn === undefined ? '<missing>' : actualCn
        }'`,
    updaterExpected,
    updaterSubject
  };
}

/**
 * Verify that an Authenticode certificate Subject DN matches the expected
 * publisher identity using BOTH:
 * 1. Strict X.500 / RFC 2253 / Windows DN exact attribute comparison
 *    (rejecting partial, prefix, suffix, duplicate, and malformed DNs), AND
 * 2. Exact `electron-updater` / `builder-util-runtime` `parseDn` runtime
 *    compatibility (ensuring CI never accepts a subject/publisher pair that
 *    `electron-updater` would reject during auto-update).
 *
 * `expectedPublisher` may be either:
 * - A plain Common Name (e.g. "SignPath Foundation"), matched strictly against
 *   the certificate's single CN attribute value.
 * - A Distinguished Name (e.g. "CN=SignPath Foundation, O=SignPath Foundation,
 *   L=Lewes, S=Delaware, C=US"), where every specified attribute key must match
 *   the certificate's exact attribute value(s).
 */
function verifySignerSubject(subject, expectedPublisher) {
  if (typeof subject !== 'string' || subject.trim().length === 0) {
    throw new Error('Authenticode signer certificate subject is empty');
  }
  if (
    typeof expectedPublisher !== 'string' ||
    expectedPublisher.trim().length === 0
  ) {
    throw new Error('Expected Authenticode publisher name is empty');
  }

  const subjectAttrs = parseDistinguishedName(subject);
  if (subjectAttrs.size === 0) {
    throw new Error(`Unable to parse Authenticode signer subject '${subject}'`);
  }

  if (hasUnquotedEquals(expectedPublisher)) {
    const expectedAttrs = parseDistinguishedName(expectedPublisher);
    if (expectedAttrs.size === 0) {
      throw new Error(
        `Unable to parse expected Authenticode publisher DN '${expectedPublisher}'`
      );
    }

    for (const [key, expectedValues] of expectedAttrs.entries()) {
      if (expectedValues.some(v => v.length === 0)) {
        throw new Error(
          `Expected Authenticode publisher DN '${expectedPublisher}' has an empty '${key}' attribute`
        );
      }
      const actualValues = subjectAttrs.get(key);
      if (
        !actualValues ||
        actualValues.length !== expectedValues.length ||
        actualValues.some((v, idx) => v !== expectedValues[idx])
      ) {
        const gotDesc = actualValues ? actualValues.join(', ') : '<missing>';
        const keyHint =
          !actualValues &&
          ((key === 'ST' && subjectAttrs.has('S')) ||
            (key === 'S' && subjectAttrs.has('ST')))
            ? '; note Windows and electron-updater require exact DN attribute keys (e.g. S vs ST)'
            : '';
        throw new Error(
          `Unexpected Authenticode signer subject '${subject}': attribute '${key}' expected '${expectedValues.join(
            ', '
          )}', got '${gotDesc}'${keyHint}`
        );
      }
    }

    const updaterCheck = matchesElectronUpdaterPublisher(
      subject,
      expectedPublisher
    );
    if (updaterCheck.mode !== 'dn') {
      throw new Error(
        `Unexpected Authenticode signer subject '${subject}': expected publisher DN '${expectedPublisher}' is not parsed as a DN by electron-updater`
      );
    }
    const droppedKeys = Array.from(expectedAttrs.keys()).filter(
      key => !updaterCheck.updaterExpected.has(key)
    );
    if (droppedKeys.length > 0) {
      throw new Error(
        `Unexpected Authenticode signer subject '${subject}': electron-updater's DN parser drops expected attribute(s) [${droppedKeys.join(
          ', '
        )}] from publisher '${expectedPublisher}'`
      );
    }
    if (!updaterCheck.matches) {
      throw new Error(
        `Unexpected Authenticode signer subject '${subject}': rejected by electron-updater DN verification for publisher '${expectedPublisher}' (${updaterCheck.reason})`
      );
    }

    return {
      mode: 'dn',
      matchedAttributes: Object.fromEntries(expectedAttrs.entries()),
      subjectAttributes: Object.fromEntries(subjectAttrs.entries())
    };
  }

  const cnValues = subjectAttrs.get('CN');
  if (!cnValues || cnValues.length !== 1 || cnValues[0] !== expectedPublisher) {
    const gotDesc = cnValues ? cnValues.join(', ') : '<missing>';
    throw new Error(
      `Unexpected Authenticode signer subject '${subject}': expected exact CN='${expectedPublisher}', got '${gotDesc}'`
    );
  }

  const updaterCheck = matchesElectronUpdaterPublisher(
    subject,
    expectedPublisher
  );
  if (updaterCheck.mode !== 'cn' || !updaterCheck.matches) {
    const detail =
      updaterCheck.mode !== 'cn'
        ? 'parsed as DN instead of plain CN'
        : updaterCheck.reason;
    throw new Error(
      `Unexpected Authenticode signer subject '${subject}': rejected by electron-updater CN verification for publisher '${expectedPublisher}' (${detail})`
    );
  }

  return {
    mode: 'cn',
    matchedAttributes: { CN: [expectedPublisher] },
    subjectAttributes: Object.fromEntries(subjectAttrs.entries())
  };
}

function parseCliArgs(args, env = process.env) {
  const opts = {
    verifySignerOnly: false,
    signerSubject: env.SIGNER_SUBJECT || '',
    expectedPublisher: env.EXPECTED_PUBLISHER || '',
    signedExePath: '',
    blockmapOutputPath: '',
    manifestInputPath: '',
    manifestOutputPath: '',
    releaseFileName: 'ScigetApp-Setup-Windows.exe'
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--verify-signer-only') {
      opts.verifySignerOnly = true;
    } else if (arg === '--signer-subject' && i + 1 < args.length) {
      opts.signerSubject = args[++i];
    } else if (arg === '--expected-publisher' && i + 1 < args.length) {
      opts.expectedPublisher = args[++i];
    } else if (arg === '--signed-exe' && i + 1 < args.length) {
      opts.signedExePath = args[++i];
    } else if (arg === '--blockmap-output' && i + 1 < args.length) {
      opts.blockmapOutputPath = args[++i];
    } else if (arg === '--manifest-input' && i + 1 < args.length) {
      opts.manifestInputPath = args[++i];
    } else if (arg === '--manifest-output' && i + 1 < args.length) {
      opts.manifestOutputPath = args[++i];
    } else if (arg === '--release-filename' && i + 1 < args.length) {
      opts.releaseFileName = args[++i];
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (opts.verifySignerOnly) {
    if (!opts.signerSubject || !opts.expectedPublisher) {
      throw new Error(
        'Usage: node scripts/finalize-signed-windows-release.js --verify-signer-only [--signer-subject <dn>] [--expected-publisher <name-or-dn>] (or set SIGNER_SUBJECT and EXPECTED_PUBLISHER)'
      );
    }
    return opts;
  }

  if (!opts.signedExePath || !opts.manifestInputPath) {
    throw new Error(
      'Usage: node scripts/finalize-signed-windows-release.js --signed-exe <exe> --manifest-input <yml> [--manifest-output <yml>] [--blockmap-output <blockmap>] [--release-filename <name>]'
    );
  }

  return opts;
}

if (require.main === module) {
  Promise.resolve()
    .then(() => parseCliArgs(process.argv.slice(2)))
    .then(opts => {
      if (opts.verifySignerOnly) {
        const verified = verifySignerSubject(
          opts.signerSubject,
          opts.expectedPublisher
        );
        console.log(
          `[finalize-signed-windows-release] Verified signer identity (mode=${verified.mode})`
        );
        return;
      }
      return finalizeSignedWindowsRelease(opts).then(result => {
        console.log(
          `[finalize-signed-windows-release] Updated ${result.manifestOutputPath} and ${result.blockmapOutputPath} (size=${result.size})`
        );
      });
    })
    .catch(error => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    });
}

module.exports = {
  finalizeSignedWindowsRelease,
  matchesElectronUpdaterPublisher,
  parseCliArgs,
  parseDistinguishedName,
  verifySignerSubject
};
