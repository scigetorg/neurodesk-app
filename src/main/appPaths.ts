import * as fs from 'fs';
import * as path from 'path';

/**
 * Centralized runtime path resolution that works identically whether the main
 * process is bundled into `build/out/main/main.js`, compiled with `tsc`, or
 * executed directly from `src/main/` under Jest.
 */

export function getMainDir(): string {
  return __dirname;
}

export function getPreloadPath(viewDir: string): string {
  return path.join(__dirname, viewDir, 'preload.js');
}

export function getDialogTitlebarScriptPath(): string {
  return path.join(__dirname, 'dialog', 'dialogtitlebar.js');
}

export function getAppAssetsDir(): string {
  const built = path.join(__dirname, '..', '..', 'app-assets');
  if (fs.existsSync(built)) {
    return built;
  }
  return path.join(__dirname, '..', 'assets');
}

export function getTitlebarHtmlPath(): string {
  const built = path.join(getAppAssetsDir(), 'titlebarview', 'titlebar.html');
  if (fs.existsSync(built)) {
    return built;
  }
  return path.join(__dirname, 'titlebarview', 'titlebar.html');
}

export function getToolkitMinPath(): string {
  const built = path.join(
    __dirname,
    '..',
    '..',
    'jupyter-ui-toolkit',
    'toolkit.min.js'
  );
  if (fs.existsSync(built)) {
    return built;
  }
  return path.join(
    __dirname,
    '..',
    '..',
    'node_modules',
    '@jupyter-notebook',
    'web-components',
    'dist',
    'toolkit.min.js'
  );
}

export function getBaseContainerConfigPath(): string {
  return path.join(__dirname, 'config', 'baseContainerConfig.yml');
}

export function getContainerInstallerDir(): string {
  const built = path.join(__dirname, '..', 'container_installer');
  if (fs.existsSync(built)) {
    return built;
  }
  return path.join(__dirname, '..', '..', 'container_installer');
}

export function getTelemetryConfigPath(): string {
  return path.join(__dirname, 'telemetry-config.json');
}

export function getTinyrangeBinaryPath(isWin: boolean): string {
  const isDev = process.env.NODE_ENV === 'development';
  const binary = isWin ? 'tinyrange.exe' : 'tinyrange';
  return (isDev
    ? path.join(__dirname, '..', '..', '..', 'tinyrange', binary)
    : path.join(process.resourcesPath, 'app', 'tinyrange', binary)
  ).replace(/\\/g, '/');
}
