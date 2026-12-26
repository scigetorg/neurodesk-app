const fs = require('fs');
const path = require('path');

/**
 * Strip world-writable permission bits (o+w) without touching group, owner,
 * setuid (e.g. chrome-sandbox), or executable bits.
 *
 * Electron's upstream Linux zip archives can ship 0777 binaries that
 * electron-builder copies verbatim into .deb and .rpm packages.
 */
function stripWorldWritableBits(targetPath) {
  const stats = fs.lstatSync(targetPath);
  if (stats.isSymbolicLink()) {
    return;
  }
  if ((stats.mode & 0o002) !== 0) {
    fs.chmodSync(targetPath, stats.mode & ~0o002);
  }
  if (!stats.isDirectory()) {
    return;
  }
  for (const entry of fs.readdirSync(targetPath)) {
    stripWorldWritableBits(path.join(targetPath, entry));
  }
}

/**
 * TinyRange v0.4.0 publishes only darwin-arm64 (no darwin-x64 binary).
 * Remove the arm64 TinyRange directory from macOS x64 app bundles so Intel
 * Mac packages never ship wrong-architecture binaries.
 */
function pruneUnsupportedMacTinyRange(context) {
  if (context.electronPlatformName !== 'darwin') {
    return;
  }
  // electron-builder Arch enum: ia32=0, x64=1, armv7l=2, arm64=3, universal=4
  const isX64 = context.arch === 1 || context.arch === 'x64';
  if (!isX64) {
    return;
  }
  const appName = context.packager.appInfo.productFilename;
  const tinyrangeDir = path.join(
    context.appOutDir,
    `${appName}.app`,
    'Contents',
    'Resources',
    'app',
    'tinyrange'
  );
  if (fs.existsSync(tinyrangeDir)) {
    fs.rmSync(tinyrangeDir, { recursive: true, force: true });
    console.log(
      `[afterPack] Removed unsupported arm64 tinyrange from macOS x64 bundle: ${tinyrangeDir}`
    );
  }
}

async function afterPack(context) {
  if (context.electronPlatformName === 'linux') {
    stripWorldWritableBits(context.appOutDir);
  }
  pruneUnsupportedMacTinyRange(context);
}

module.exports = afterPack;
module.exports.stripWorldWritableBits = stripWorldWritableBits;
module.exports.pruneUnsupportedMacTinyRange = pruneUnsupportedMacTinyRange;
