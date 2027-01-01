import { app, dialog, Menu, MenuItem } from 'electron';
import log, { LevelOption } from 'electron-log';
import * as fs from 'fs';
import * as path from 'path';
import {
  getAppDir,
  getLogFilePath,
  ignoreProgramsInCurrentFolder,
  isDevMode
} from './utils';
import { JupyterApplication } from './app';
import { parseArgs } from './cliargs';
import { ICLIArguments } from './tokens';
import { appData } from './config/appdata';
import { SessionConfig } from './config/sessionconfig';
import { SettingType, userSettings } from './config/settings';
import { startShellEnvDiscovery } from './shellEnv';
import { registerUiProtocol, registerUiSchemePrivileges } from './protocol';
import {
  captureAppStarted,
  captureAppStartupFailed,
  captureProcessGone,
  closeTelemetry,
  getWebContentsViewType,
  initTelemetry,
  installProcessExceptionHandlers
} from './telemetry';

ignoreProgramsInCurrentFolder();

const release = app.getVersion();

// Register privileged custom UI scheme synchronously before app ready.
registerUiSchemePrivileges();

function setDisplayNamePreservingUserData(displayName: string): void {
  const userDataPath = app.getPath('userData');
  app.setName(displayName);
  app.setPath('userData', userDataPath);
}

setDisplayNamePreservingUserData('Sciget App');

/** Move settings from a stale config directory (e.g. an interim rename) into
 *  the current userData path so users don't lose their settings. */
function migrateStaleConfigDir(): void {
  const currentDir = app.getPath('userData');
  const staleNames = ['scigetapp', 'Sciget', 'Sciget App', 'ScigetApp'];
  const homeDir = app.getPath('home');
  let candidates: string[] = [];

  if (process.platform === 'linux') {
    const configBase =
      process.env.XDG_CONFIG_HOME || path.join(homeDir, '.config');
    candidates = staleNames.map(n => path.join(configBase, n));
  } else if (process.platform === 'darwin') {
    candidates = staleNames.map(n =>
      path.join(homeDir, 'Library', 'Application Support', n)
    );
  } else if (process.platform === 'win32') {
    const appData =
      process.env.APPDATA || path.join(homeDir, 'AppData', 'Roaming');
    candidates = staleNames.map(n => path.join(appData, n));
  }

  for (const staleDir of candidates) {
    if (
      staleDir !== currentDir &&
      fs.existsSync(staleDir) &&
      fs.existsSync(path.join(staleDir, 'settings.json'))
    ) {
      try {
        // Only migrate if the current dir has no settings yet
        if (!fs.existsSync(path.join(currentDir, 'settings.json'))) {
          if (!fs.existsSync(currentDir)) {
            fs.mkdirSync(currentDir, { recursive: true });
          }
          for (const file of fs.readdirSync(staleDir)) {
            const src = path.join(staleDir, file);
            const dest = path.join(currentDir, file);
            if (!fs.existsSync(dest)) {
              const stat = fs.statSync(src);
              if (stat.isDirectory()) {
                fs.mkdirSync(dest, { recursive: true });
                for (const child of fs.readdirSync(src)) {
                  fs.copyFileSync(
                    path.join(src, child),
                    path.join(dest, child)
                  );
                }
              } else {
                fs.copyFileSync(src, dest);
              }
            }
          }
          // Both singletons loaded before migration. The first quit saves
          // their in-memory values over the files we just copied.
          userSettings.read();
          appData.read();
        }
        // Remove the stale directory after migration
        fs.rmSync(staleDir, { recursive: true, force: true });
      } catch {
        // Best-effort: don't block startup
      }
    }
  }
}

migrateStaleConfigDir();

interface IQueuedSecondInstance {
  cwd: string;
  additionalData: any;
}

let jupyterApp: JupyterApplication;
const queuedSecondInstances: IQueuedSecondInstance[] = [];

function getLogLevel(): LevelOption {
  if (isDevMode()) {
    return 'debug';
  }

  const cliLogLevelSet = process.argv?.indexOf('--log-level') > -1;
  if (cliLogLevelSet) {
    return argv.logLevel as LevelOption;
  }

  return userSettings.getValue(SettingType.logLevel);
}

const argv = parseArgs(process.argv.slice(isDevMode() ? 2 : 1));
const logLevel = getLogLevel();

if (isDevMode()) {
  log.transports.console.level = logLevel;
  log.transports.file.level = logLevel;

  log.info('In development mode');
  log.info(`Logging to console at '${log.transports.console.level}' level`);
} else {
  log.transports.file.level = logLevel;
  log.transports.console.level = false;

  log.info('In production mode');
  log.info(
    `Logging to file (${log.transports.file.getFile().path}) at '${
      log.transports.file.level
    }' level`
  );
}

console.log = log.log;
console.error = log.error;
console.warn = log.warn;
console.info = log.info;
console.debug = log.debug;

const thisYear = new Date().getFullYear();

app.setAboutPanelOptions({
  applicationName: 'Sciget App',
  applicationVersion: release,
  version: release,
  website: 'https://github.com/scigetorg/neurodesk-app',
  copyright: `© MIT License ${thisYear}`
});

function handleSecondInstancePayload(cwd: string, additionalData: any): void {
  if (!jupyterApp) {
    queuedSecondInstances.push({ cwd, additionalData });
    return;
  }

  // second instance created by double clicking a file
  if (additionalData?.fileToOpenInMainInstance) {
    jupyterApp.handleOpenFilesOrFolders([
      additionalData.fileToOpenInMainInstance
    ]);
  } else if (additionalData?.cliArgs) {
    // second instance created using CLI
    const cliArgs = additionalData.cliArgs;
    cliArgs.cwd = cwd;
    const sessionConfig = SessionConfig.createFromArgs(
      (cliArgs as unknown) as ICLIArguments
    );

    if (sessionConfig) {
      jupyterApp.openSession(sessionConfig);
    } else {
      console.warn(`[SECOND-INSTANCE] No files found in cliArgs`);
    }
  }
}

// Acquire single-instance lock BEFORE app ready so duplicate launches exit
// immediately without initializing Chromium.
const gotSingleInstanceLock = app.requestSingleInstanceLock({
  cliArgs: argv
});

if (!gotSingleInstanceLock) {
  app.quit();
} else {
  let isQuitting = false;
  app.on('before-quit', () => {
    isQuitting = true;
  });

  installProcessExceptionHandlers();
  initTelemetry();

  app.on('render-process-gone', (_event, webContents, details) => {
    if (isQuitting || details.reason === 'clean-exit') {
      return;
    }
    log.error(
      `Renderer process gone: reason=${details.reason} exitCode=${details.exitCode}`
    );
    captureProcessGone({
      processType: 'renderer',
      viewType: getWebContentsViewType(webContents),
      reason: details.reason,
      exitCode: details.exitCode
    });
  });

  app.on('child-process-gone', (_event, details) => {
    if (isQuitting || details.reason === 'clean-exit') {
      return;
    }
    log.error(
      `Child process gone: type=${details.type} reason=${details.reason} exitCode=${details.exitCode}`
    );
    captureProcessGone({
      processType: details.type || 'unknown',
      viewType: 'other',
      reason: details.reason,
      exitCode: details.exitCode
    });
  });

  // Probe login-shell PATH asynchronously so macOS/Linux startup never blocks
  // on slow shell profiles (conda/nvm/oh-my-zsh).
  void startShellEnvDiscovery();

  app.on('second-instance', (_event, _argv, cwd, additionalData: any) => {
    handleSecondInstancePayload(cwd, additionalData);
  });

  // when a file is double clicked or dropped on the app icon on OS,
  // this method is called
  app.on('open-file', (event: Electron.Event, filePath: string) => {
    event.preventDefault();

    if (jupyterApp) {
      jupyterApp.handleOpenFilesOrFolders([filePath]);
      return;
    }

    // The event can come before the app has started. It then starts with the
    // file, as from the command line, and not with another desktop.
    argv._.push(filePath);
  });

  // Ensure SIGINT/SIGTERM/SIGHUP trigger Electron's will-quit flow so that
  // dispose() -> killAllServers() -> docker rm runs before the process exits.
  // Without this, sending kill -TERM to the app leaves the container running.
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.on(sig, () => {
      console.log(`Received ${sig}, quitting app…`);
      app.quit();
    });
  }

  /**
   * Load all services when the electron app is ready.
   */
  app.on('ready', () => {
    try {
      captureAppStarted();
      registerUiProtocol();
      setApplicationMenu();
      void setupJLabCommand();
      argv.cwd = process.cwd();
      jupyterApp = new JupyterApplication((argv as unknown) as ICLIArguments);

      while (queuedSecondInstances.length > 0) {
        const queued = queuedSecondInstances.shift()!;
        handleSecondInstancePayload(queued.cwd, queued.additionalData);
      }
    } catch (e) {
      log.error(e);
      captureAppStartupFailed('app_ready', e);
      try {
        dialog.showErrorBox(
          'Sciget App failed to start',
          `An unexpected error prevented Sciget App from starting. See logs at:\n${getLogFilePath()}`
        );
      } catch {
        // Ignore dialog failures during fatal startup exit.
      }
      void closeTelemetry(2000).finally(() => {
        app.quit();
      });
    }
  });
}

async function setupJLabCommand(): Promise<void> {
  if (process.platform !== 'darwin') {
    return;
  }

  const symlinkPath = '/usr/local/bin/scigetapp';
  const legacyPath = '/usr/local/bin/neurodeskapp';
  const targetPath = `${getAppDir()}/app/scigetapp`;

  try {
    await fs.promises.access(targetPath);
  } catch {
    return;
  }

  try {
    try {
      await fs.promises.lstat(symlinkPath);
    } catch {
      await fs.promises.symlink(targetPath, symlinkPath);
      await fs.promises.chmod(symlinkPath, 0o755);
    }

    // Backward-compatible alias so "neurodeskapp" still works
    try {
      await fs.promises.lstat(legacyPath);
    } catch {
      await fs.promises.symlink(symlinkPath, legacyPath);
    }

    // after a DMG install, mode resets
    await fs.promises.chmod(targetPath, 0o755);
  } catch (error) {
    log.error(error);
  }
}

function setApplicationMenu() {
  if (process.platform !== 'darwin') {
    return;
  }

  // hide Help menu
  const menu = Menu.getApplicationMenu();
  let viewMenu: MenuItem | undefined;
  menu?.items.forEach(item => {
    // eslint-disable-next-line @typescript-eslint/ban-ts-comment
    // @ts-ignore
    if (item.role === 'help') {
      item.visible = false;
    }

    // eslint-disable-next-line @typescript-eslint/ban-ts-comment
    // @ts-ignore
    if (item.role === 'viewmenu') {
      viewMenu = item;
    }
  });
  // hide Reload and Force Reload menu items
  viewMenu?.submenu?.items.forEach(item => {
    // eslint-disable-next-line @typescript-eslint/ban-ts-comment
    // @ts-ignore
    if (item.role === 'reload' || item.role === 'forcereload') {
      item.visible = true;
      item.enabled = true;
    }
  });
  Menu.setApplicationMenu(menu);
}
