const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');
const {
  buildBlockMap
} = require('app-builder-lib/out/targets/blockmap/blockmap');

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

function parseCliArgs(args) {
  const opts = {
    signedExePath: '',
    blockmapOutputPath: '',
    manifestInputPath: '',
    manifestOutputPath: '',
    releaseFileName: 'ScigetApp-Setup-Windows.exe'
  };

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--signed-exe' && args[i + 1]) {
      opts.signedExePath = args[++i];
    } else if (arg === '--blockmap-output' && args[i + 1]) {
      opts.blockmapOutputPath = args[++i];
    } else if (arg === '--manifest-input' && args[i + 1]) {
      opts.manifestInputPath = args[++i];
    } else if (arg === '--manifest-output' && args[i + 1]) {
      opts.manifestOutputPath = args[++i];
    } else if (arg === '--release-filename' && args[i + 1]) {
      opts.releaseFileName = args[++i];
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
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
    .then(opts => finalizeSignedWindowsRelease(opts))
    .then(result => {
      console.log(
        `[finalize-signed-windows-release] Updated ${result.manifestOutputPath} and ${result.blockmapOutputPath} (size=${result.size})`
      );
    })
    .catch(error => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exit(1);
    });
}

module.exports = {
  finalizeSignedWindowsRelease,
  parseCliArgs
};
