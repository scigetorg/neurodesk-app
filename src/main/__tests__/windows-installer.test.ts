import * as fs from 'fs';
import * as path from 'path';

const rootDir = path.resolve(__dirname, '../../..');
const wininstallPath = path.join(
  rootDir,
  'electron-builder-scripts/wininstall.nsh'
);
const packageJsonPath = path.join(rootDir, 'package.json');

describe('Windows NSIS per-user installer hardening', () => {
  const nsh = fs.readFileSync(wininstallPath, 'utf8');
  const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));

  it('configures a per-user one-click NSIS installer with wininstall.nsh', () => {
    expect(pkg.name).toBe('neurodeskapp');
    expect(pkg.build.appId).toBe('org.neurodesk.neurodeskapp');
    expect(pkg.build.fileAssociations).toMatchObject({ ext: 'ipynb' });
    expect(pkg.build.nsis).toMatchObject({
      oneClick: true,
      perMachine: false,
      include: 'electron-builder-scripts/wininstall.nsh'
    });
  });

  it('never writes legacy shared install roots or deletes old install folders', () => {
    expect(nsh).not.toMatch(/!macro\s+preInit\b/i);
    expect(nsh).not.toMatch(
      /WriteReg\w+.*C:\\(ScigetApp|NeurodeskApp|JupyterLab)/i
    );
    expect(nsh).not.toMatch(/RMDir\s+\/r\b/i);
    expect(nsh).not.toMatch(
      /RMDir\s+.*C:\\(ScigetApp|NeurodeskApp|JupyterLab)/i
    );
  });

  it('redirects legacy C:\\ScigetApp, C:\\NeurodeskApp, and C:\\JupyterLab installs using StrLen', () => {
    const fnStart = nsh.indexOf('Function IsLegacyInstallPath');
    const fnEnd = nsh.indexOf('FunctionEnd', fnStart);
    expect(fnStart).toBeGreaterThan(-1);
    const fnBody = nsh.slice(fnStart, fnEnd);

    expect(nsh).toContain('!macro _CheckLegacyRoot ROOT CODE');
    expect(nsh).toContain('StrLen $R3 "${ROOT}"');
    expect(nsh).toContain('StrCpy $R1 $R0 $R3');
    expect(nsh).toContain('StrCpy $R1 $R0 1 $R3');
    expect(fnBody).toContain(
      '!insertmacro _CheckLegacyRoot "C:\\ScigetApp" "1"'
    );
    expect(fnBody).toContain(
      '!insertmacro _CheckLegacyRoot "C:\\NeurodeskApp" "1"'
    );
    expect(fnBody).toContain(
      '!insertmacro _CheckLegacyRoot "C:\\JupyterLab" "2"'
    );
    // No hand-counted root prefix lengths in IsLegacyInstallPath (only 1-char trim and 4-char \\?\ strip).
    expect(fnBody).not.toMatch(/StrCpy\s+\$R1\s+\$R0\s+(?!1\b|4\b)\d+/);
    expect(nsh).toContain('!macro customInit');
    expect(nsh).toContain('${FOLDERID_UserProgramFiles}');
    expect(nsh).toContain('StrCpy $INSTDIR "$0\\${APP_FILENAME}"');
    expect(nsh).toContain('SetOutPath "$TEMP"');
  });

  it('clears and verifies legacy HKCU uninstall values before uninstallOldVersion', () => {
    const hookStart = nsh.indexOf('!macro customCheckAppRunning');
    const hookEnd = nsh.indexOf('!macroend', hookStart);
    expect(hookStart).toBeGreaterThan(-1);
    const hook = nsh.slice(hookStart, hookEnd);

    expect(hook).toContain('!insertmacro IS_POWERSHELL_AVAILABLE');
    expect(hook).toContain('!insertmacro _CHECK_APP_RUNNING');
    expect(hook).toContain('Call IsLegacyInstallPath');
    expect(hook).toContain(
      'DeleteRegValue HKCU "${INSTALL_REGISTRY_KEY}" "InstallLocation"'
    );
    expect(hook).toContain(
      'DeleteRegValue HKCU "${INSTALL_REGISTRY_KEY}" "KeepShortcuts"'
    );
    expect(hook).toContain(
      'DeleteRegValue HKCU "${UNINSTALL_REGISTRY_KEY}" "UninstallString"'
    );
    expect(hook).toContain(
      'DeleteRegValue HKCU "${UNINSTALL_REGISTRY_KEY}" "QuietUninstallString"'
    );
    expect(hook).toContain('UNINSTALL_REGISTRY_KEY_2');
    // Re-reads UninstallString after deletion and aborts if a legacy path remains.
    expect(hook).toContain(
      'ERROR: Legacy UninstallString could not be removed'
    );
    expect(hook).toContain('SetErrorLevel 2');
    expect(hook).toContain('Quit');
  });

  it('removes legacy PATH entries, shortcuts and Open With handlers in customInstall', () => {
    const installStart = nsh.indexOf('!macro customInstall');
    const installEnd = nsh.indexOf('!macroend', installStart);
    expect(installStart).toBeGreaterThan(-1);
    const install = nsh.slice(installStart, installEnd);

    for (const legacy of [
      '"C:\\ScigetApp"',
      '"C:\\ScigetApp\\"',
      '\'$\\"C:\\ScigetApp$\\"\'',
      '\'$\\"C:\\ScigetApp\\$\\"\'',
      '"C:\\NeurodeskApp"',
      '"C:\\NeurodeskApp\\"',
      '\'$\\"C:\\NeurodeskApp$\\"\'',
      '\'$\\"C:\\NeurodeskApp\\$\\"\''
    ]) {
      expect(install).toContain(
        `\${EnvVarUpdate} $0 "PATH" "R" "HKCU" ${legacy}`
      );
    }
    const jlabBlockStart = install.indexOf(
      '${If} $migratedFromJupyterLab == "1"'
    );
    const jlabBlockEnd = install.indexOf('${EndIf}', jlabBlockStart);
    expect(jlabBlockStart).toBeGreaterThan(-1);
    const jlabBlock = install.slice(jlabBlockStart, jlabBlockEnd);
    for (const legacy of [
      '"C:\\JupyterLab"',
      '"C:\\JupyterLab\\"',
      '\'$\\"C:\\JupyterLab$\\"\'',
      '\'$\\"C:\\JupyterLab\\$\\"\''
    ]) {
      expect(jlabBlock).toContain(
        `\${EnvVarUpdate} $0 "PATH" "R" "HKCU" ${legacy}`
      );
    }
    expect(install).toContain(
      '${EnvVarUpdate} $0 "PATH" "A" "HKCU" "$INSTDIR"'
    );

    expect(install).toContain(
      '!insertmacro RemoveLegacyShortcut "$oldDesktopLink" "$newDesktopLink"'
    );
    expect(install).toContain(
      '!insertmacro RemoveLegacyShortcut "$oldStartMenuLink" "$newStartMenuLink"'
    );
    expect(install).toContain(
      '!insertmacro RemoveLegacyShortcut "$DESKTOP\\NeurodeskApp.lnk" "$newDesktopLink"'
    );
    expect(install).toContain(
      '!insertmacro RemoveLegacyShortcut "$SMPROGRAMS\\NeurodeskApp.lnk" "$newStartMenuLink"'
    );
    expect(install).toContain(
      '!insertmacro RemoveLegacyFileHandler "Software\\Classes\\Applications\\ScigetApp.exe"'
    );
    expect(install).toContain(
      '!insertmacro RemoveLegacyFileHandler "Software\\Classes\\Applications\\NeurodeskApp.exe"'
    );
    expect(install).toContain('!insertmacro UPDATEFILEASSOC');
  });

  it('removes $INSTDIR from HKCU PATH on uninstall and guards oversized PATH values', () => {
    const uninstallStart = nsh.indexOf('!macro customUnInstall');
    const uninstallEnd = nsh.indexOf('!macroend', uninstallStart);
    expect(uninstallStart).toBeGreaterThan(-1);
    const uninstall = nsh.slice(uninstallStart, uninstallEnd);
    expect(uninstall).toContain(
      '${un.EnvVarUpdate} $0 "PATH" "R" "HKCU" "$INSTDIR"'
    );

    // Win32 existence check distinguishes missing value (ERROR_FILE_NOT_FOUND = 2)
    // from oversized/unreadable values returned as empty+Errors by NSIS ReadRegStr.
    expect(nsh).toContain('ADVAPI32::RegOpenKeyExW');
    expect(nsh).toContain('ADVAPI32::RegQueryValueExW');
    expect(nsh).toContain('ADVAPI32::RegCloseKey');
    expect(nsh).toContain('${If} $9 != 2');
    // Write-side NSIS_MAX_STRLEN guard and silent-safe dialog.
    expect(nsh).toContain('${If} $7 > ${NSIS_MAX_STRLEN}');
    expect(nsh).toContain('/SD IDOK');
    // Separate installer and uninstaller EnvVarUpdate definitions so -WX stays clean.
    expect(nsh).toContain('!ifdef BUILD_UNINSTALLER');
    expect(nsh).toContain('!insertmacro EnvVarUpdate "un."');
    expect(nsh).toContain('!insertmacro EnvVarUpdate ""');
  });
});
