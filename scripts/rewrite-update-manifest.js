const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');

/**
 * Rewrite `files[].url` and legacy `path` entries in an electron-builder
 * update manifest (latest.yml / latest-mac.yml / latest-linux*.yml) so that
 * they match the final filenames uploaded to GitHub Releases.
 *
 * SHA-512 hashes and file sizes are preserved verbatim.
 */
function rewriteManifestContent(rawYaml, renameMap, options = {}) {
  const { keepOnlyMapped = false, requireAllMappings = false } = options;
  const parsed = yaml.load(rawYaml);
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Invalid update manifest YAML');
  }

  const matchedKeys = new Set();
  if (Array.isArray(parsed.files)) {
    const rewritten = [];
    for (const entry of parsed.files) {
      if (!entry || typeof entry !== 'object') {
        continue;
      }
      const mapped = renameMap[entry.url];
      if (mapped) {
        matchedKeys.add(entry.url);
        rewritten.push({ ...entry, url: mapped });
      } else if (!keepOnlyMapped) {
        rewritten.push(entry);
      }
    }
    parsed.files = rewritten;
  }

  if (requireAllMappings) {
    const missing = Object.keys(renameMap).filter(key => !matchedKeys.has(key));
    if (missing.length > 0) {
      throw new Error(
        `Manifest is missing expected entries: ${missing.join(', ')}`
      );
    }
  }

  if (typeof parsed.path === 'string') {
    if (renameMap[parsed.path]) {
      parsed.path = renameMap[parsed.path];
    } else if (
      keepOnlyMapped &&
      Array.isArray(parsed.files) &&
      parsed.files.length > 0
    ) {
      parsed.path = parsed.files[0].url;
      if (parsed.files[0].sha512) {
        parsed.sha512 = parsed.files[0].sha512;
      }
    }
  }

  return yaml.dump(parsed, { lineWidth: -1, noRefs: true });
}

function rewriteManifestFile(inputPath, outputPath, renameMap, options = {}) {
  const raw = fs.readFileSync(inputPath, 'utf8');
  const rewritten = rewriteManifestContent(raw, renameMap, options);
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, rewritten, 'utf8');
  return rewritten;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  let inputPath = '';
  let outputPath = '';
  let keepOnlyMapped = false;
  let requireAllMappings = false;
  const renameMap = {};

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--input' && args[i + 1]) {
      inputPath = args[++i];
    } else if (arg === '--output' && args[i + 1]) {
      outputPath = args[++i];
    } else if (arg === '--keep-only-mapped') {
      keepOnlyMapped = true;
    } else if (arg === '--require-all-mappings') {
      requireAllMappings = true;
    } else if (arg === '--map' && args[i + 1]) {
      const pair = args[++i];
      const eqIndex = pair.indexOf('=');
      if (eqIndex <= 0 || eqIndex === pair.length - 1) {
        console.error(`Invalid --map argument (expected old=new): ${pair}`);
        process.exit(1);
      }
      renameMap[pair.slice(0, eqIndex)] = pair.slice(eqIndex + 1);
    } else {
      console.error(`Unknown argument: ${arg}`);
      process.exit(1);
    }
  }

  if (!inputPath) {
    console.error(
      'Usage: node scripts/rewrite-update-manifest.js --input <yml> [--output <yml>] [--keep-only-mapped] --map old=new ...'
    );
    process.exit(1);
  }

  rewriteManifestFile(inputPath, outputPath || inputPath, renameMap, {
    keepOnlyMapped,
    requireAllMappings
  });
}

module.exports = {
  rewriteManifestContent,
  rewriteManifestFile
};
