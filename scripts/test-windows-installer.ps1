<#
.SYNOPSIS
  End-to-end real-Windows verification of the per-user NSIS installer
  (ScigetApp-Setup.exe) for SciGet App 2.2.4 / 2.3.3.

.DESCRIPTION
  Runs as an Administrator on a Windows CI runner (windows-latest), creates
  isolated standard (non-admin) local Windows user accounts, and verifies:
    1. Built installer exists and targets the expected APP_GUID/version.
    2. ACL isolation: %LOCALAPPDATA%\Programs\neurodeskapp excludes
       Users/Everyone/Authenticated Users (icacls) AND denies another standard
       user both read and write access via real secondary logon.
    3. Fresh install (missing PATH), deliberately empty PATH, two standard users
       coexisting on one machine, second upgrade (/S --updated) that runs the
       normal per-user uninstaller while preserving settings without duplicating
       PATH, and clean uninstall.
    4. Safe migration from C:\ScigetApp (2.2.3/2.3.2), C:\NeurodeskApp
       (2.1.0/2.2.0), and C:\JupyterLab (v1.8.0 HKCU-only and with
       UninstallString): compiled decoy uninstaller (self-verified as the
       standard user) NEVER runs, user files in old folders stay untouched,
       shortcuts (even with KeepShortcuts=true and pre-existing new exe), PATH,
       and Open With / .ipynb file handlers update cleanly.
    5. Standalone C:\JupyterLab in HKCU PATH is preserved on fresh install and
       on migration from C:\ScigetApp, while removed when migrating our own
       APP_GUID from C:\JupyterLab.
    6. /D=C:\ScigetApp and /D=C:\JupyterLab redirect to per-user Programs.
    7. Oversized (> 8192 chars) and near-limit (~8170 chars) HKCU PATH values
       are left byte-for-byte unchanged on install and uninstall.
    8. Read-back abort: if HKCU legacy UninstallString cannot be deleted
       (Deny SetValue ACL), installer exits with code 2, leaves the registry
       unchanged, does not extract files, and never runs the decoy.
    9. Similar folder names:
       - Non-space (C:\ScigetApp2, C:\NeurodeskAppBackup, C:\JupyterLab2) are
         NOT redirected and non-legacy Open With handlers are kept.
       - Space-separated (C:\JupyterLab Desktop, C:\ScigetApp Beta) redirect to
         per-user Programs without running the decoy or deleting user files
         (documented intended behavior of the approved wininstall.nsh).
   10. Special characters in username (space + accent) and install path
       (space, &, !, accent) plus real scigetapp.cmd CWD-hijack resistance
       under both default cmd and cmd /e:off.

  Pure 7-bit ASCII source (accented characters constructed via [char]0x00E9) so
  behavior is identical across Windows PowerShell 5.1 and PowerShell 7.
#>

[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$InstallerPath,

  [string]$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# Hard CI-only safety guard: this script creates/deletes local Windows accounts
# and legacy C:\ test folders and MUST NEVER run on a user's Windows PC.
if ($env:GITHUB_ACTIONS -ne 'true' -or [string]::IsNullOrWhiteSpace($env:RUNNER_TEMP)) {
  throw 'Refusing to run test-windows-installer.ps1 outside a GitHub Actions CI runner (requires GITHUB_ACTIONS=true and RUNNER_TEMP). This script is for disposable GitHub CI runners only.'
}

if (-not [Environment]::Is64BitProcess) {
  throw 'test-windows-installer.ps1 must run in a 64-bit PowerShell process so HKCU matches NSIS SetRegView 64.'
}

$InstallerPath = (Resolve-Path $InstallerPath).Path
if (-not (Test-Path -LiteralPath $InstallerPath -PathType Leaf)) {
  throw "Installer not found: $InstallerPath"
}

$pkgPath = Join-Path $RepoRoot 'package.json'
$pkg = Get-Content -LiteralPath $pkgPath -Raw | ConvertFrom-Json
$AppId = [string]$pkg.build.appId
$AppVersion = [string]$pkg.version
if ($AppId -ne 'org.neurodesk.neurodeskapp') {
  throw "Unexpected package.json build.appId: $AppId"
}

# Compute electron-builder RFC 4122 UUIDv5 APP_GUID from appId in pure .NET
# (no external python dependency) and cross-check against the known GUID.
function Get-ElectronBuilderGuid {
  param([string]$AppIdValue)
  $ns = [Guid]'50e065bc-3134-11e6-9bab-38c9862bdaf3'
  $nsBytes = $ns.ToByteArray()
  foreach ($pair in @(@(0, 3), @(1, 2), @(4, 5), @(6, 7))) {
    $tmp = $nsBytes[$pair[0]]
    $nsBytes[$pair[0]] = $nsBytes[$pair[1]]
    $nsBytes[$pair[1]] = $tmp
  }
  $nameBytes = [System.Text.Encoding]::UTF8.GetBytes($AppIdValue)
  $buf = New-Object byte[] ($nsBytes.Length + $nameBytes.Length)
  [Array]::Copy($nsBytes, 0, $buf, 0, $nsBytes.Length)
  [Array]::Copy($nameBytes, 0, $buf, $nsBytes.Length, $nameBytes.Length)
  $sha1 = [System.Security.Cryptography.SHA1]::Create()
  try {
    $hash = $sha1.ComputeHash($buf)
  } finally {
    $sha1.Dispose()
  }
  $out = New-Object byte[] 16
  [Array]::Copy($hash, 0, $out, 0, 16)
  $out[6] = ($out[6] -band 0x0F) -bor 0x50
  $out[8] = ($out[8] -band 0x3F) -bor 0x80
  foreach ($pair in @(@(0, 3), @(1, 2), @(4, 5), @(6, 7))) {
    $tmp = $out[$pair[0]]
    $out[$pair[0]] = $out[$pair[1]]
    $out[$pair[1]] = $tmp
  }
  return ([Guid]::new($out)).ToString('D').ToLowerInvariant()
}

$AppGuid = Get-ElectronBuilderGuid $AppId
if ($AppGuid -ne 'cb534ed1-381a-53a0-8209-d2d9f455bef5') {
  throw "Unexpected computed APP_GUID for '$AppId': '$AppGuid'"
}
Write-Host "Testing installer: $InstallerPath (version=$AppVersion, appId=$AppId, guid=$AppGuid)"

$Ps51Path = Join-Path $env:WINDIR 'System32\WindowsPowerShell\v1.0\powershell.exe'
if (-not (Test-Path -LiteralPath $Ps51Path)) {
  throw "64-bit Windows PowerShell not found at $Ps51Path"
}

$CscPath = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
if (-not (Test-Path -LiteralPath $CscPath)) {
  throw ".NET Framework C# compiler not found at $CscPath"
}

$AccentE = [char]0x00E9
$TestRoot = 'C:\sciget-win-test'
$BinDir = Join-Path $TestRoot 'bin'
$MarkerDir = Join-Path $TestRoot 'markers'
$RunDir = Join-Path $TestRoot 'run'
$LogDir = Join-Path $TestRoot 'logs'
$DecoyLog = Join-Path $MarkerDir 'decoy.log'
$SharedInstaller = Join-Path $BinDir 'ScigetApp-Setup.exe'
$DecoyExe = Join-Path $BinDir 'decoy-uninstaller.exe'
$StubAppExe = Join-Path $BinDir 'stub-app.exe'
$GrantRightExe = Join-Path $BinDir 'grant-logon-right.exe'

$TestPassPlain = 'Scig3t!WinT3st#2026aZ'
$TestPassSec = ConvertTo-SecureString $TestPassPlain -AsPlainText -Force
$User1 = 'sciget_u1'
$User2 = 'sciget_u2'
$UserAccent = "Sciget ${AccentE} 1"
$CreatedUsers = @()
$LegacyDirsToClean = @(
  'C:\ScigetApp',
  'C:\NeurodeskApp',
  'C:\JupyterLab',
  'C:\ScigetApp2',
  'C:\NeurodeskAppBackup',
  'C:\JupyterLab2',
  'C:\JupyterLab Desktop',
  'C:\ScigetApp Beta'
)

function Assert-True {
  param(
    [bool]$Condition,
    [string]$Message
  )
  if (-not $Condition) {
    throw "ASSERTION FAILED: $Message"
  }
}

function Assert-DecoyNotRun {
  param([string]$Context)
  if (Test-Path -LiteralPath $DecoyLog) {
    $content = Get-Content -LiteralPath $DecoyLog -Raw
    throw "SECURITY FAILURE ($Context): decoy executable ran! Log:`n$content"
  }
}

function Reset-Directory {
  param([string]$Path)
  if (Test-Path -LiteralPath $Path) {
    Remove-Item -LiteralPath $Path -Recurse -Force
  }
}

function Format-PsSingleQuoted {
  param([string]$Value)
  return "'" + ($Value -replace "'", "''") + "'"
}

function Invoke-IcaclsChecked {
  param(
    [Parameter(Mandatory = $true)]
    [string[]]$Arguments,
    [Parameter(Mandatory = $true)]
    [string]$Context
  )
  $out = (& icacls @Arguments) -join "`n"
  Assert-True ($LASTEXITCODE -eq 0 -and -not [string]::IsNullOrWhiteSpace($out)) "icacls failed ($Context, exit=$LASTEXITCODE):`n$out"
  return $out
}

function Ensure-StandardLocalUser {
  param([string]$Name)
  $existing = Get-LocalUser -Name $Name -ErrorAction SilentlyContinue
  if ($existing) {
    throw "Refusing to overwrite pre-existing local user '$Name'."
  }
  $userObj = New-LocalUser -Name $Name -Password $TestPassSec -PasswordNeverExpires -UserMayNotChangePassword
  $sidStr = $userObj.SID.Value
  # Record immediately after creation so finally cleans up even if a later setup step fails.
  $script:CreatedUsers += @{ Name = $Name; Sid = $sidStr }

  Add-LocalGroupMember -Group 'Users' -Member $Name
  $admins = (Get-LocalGroupMember -Group 'Administrators' -ErrorAction Stop).Name
  $isAdmin = $admins | Where-Object { $_ -like "*\$Name" -or $_ -eq $Name }
  Assert-True (-not $isAdmin) "Test user '$Name' must NOT be an Administrator"

  # On Windows Server (windows-latest), BUILTIN\Users may not have
  # SeInteractiveLogonRight by default, which CreateProcessWithLogonW needs.
  # Granting ONLY SeInteractiveLogonRight matches Windows 10/11 standard users
  # without conferring any Administrator or write privileges.
  & $GrantRightExe add $sidStr 'SeInteractiveLogonRight'
  Assert-True ($LASTEXITCODE -eq 0) "Failed to grant SeInteractiveLogonRight to '$Name' ($sidStr)"

  return (New-Object System.Management.Automation.PSCredential("$env:COMPUTERNAME\$Name", $TestPassSec))
}

$ChildHelpers = @'
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$AccentE = [char]0x00E9
$InstallRegSubKey = "Software\$AppGuid"
$UninstallRegSubKey = "Software\Microsoft\Windows\CurrentVersion\Uninstall\$AppGuid"

function Get-RawUserPath {
  $k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment', $false)
  if ($null -eq $k) { return $null }
  try {
    return $k.GetValue('PATH', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
  } finally {
    $k.Close()
  }
}

function Set-RawUserPath {
  param([AllowNull()][object]$Value)
  $k = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
  try {
    if ($null -eq $Value) {
      $k.DeleteValue('PATH', $false)
    } else {
      $k.SetValue('PATH', [string]$Value, [Microsoft.Win32.RegistryValueKind]::ExpandString)
    }
  } finally {
    $k.Close()
  }
}

function Get-RegDefault {
  param([string]$SubKey)
  $k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey($SubKey, $false)
  if ($null -eq $k) { return $null }
  try {
    return $k.GetValue('', $null)
  } finally {
    $k.Close()
  }
}

function New-ShortcutFile {
  param([string]$LinkPath, [string]$TargetPath)
  $dir = Split-Path -Parent $LinkPath
  if (-not (Test-Path -LiteralPath $dir)) {
    New-Item -ItemType Directory -Path $dir -Force | Out-Null
  }
  $ws = New-Object -ComObject WScript.Shell
  $sc = $ws.CreateShortcut($LinkPath)
  $sc.TargetPath = $TargetPath
  $sc.Save()
}

function Get-ShortcutTarget {
  param([string]$LinkPath)
  if (-not (Test-Path -LiteralPath $LinkPath)) { return $null }
  $ws = New-Object -ComObject WScript.Shell
  return $ws.CreateShortcut($LinkPath).TargetPath
}

function Run-Installer {
  param([string]$Arguments = '/S')
  $p = Start-Process -FilePath $SharedInstaller -ArgumentList $Arguments -Wait -PassThru
  return $p.ExitCode
}

function Wait-UninstallComplete {
  param([string]$InstDir)
  $uninst = Join-Path $InstDir 'Uninstall ScigetApp.exe'
  if (-not (Test-Path -LiteralPath $uninst)) {
    throw "Uninstaller missing at $uninst"
  }
  $p = Start-Process -FilePath $uninst -ArgumentList '/S /currentuser' -Wait -PassThru
  if ($p.ExitCode -ne 0) {
    throw "Uninstaller returned exit code $($p.ExitCode)"
  }
  # NSIS uninstaller copies itself to %TEMP% and deletes $InstDir asynchronously.
  $deadline = (Get-Date).AddSeconds(60)
  while ((Get-Date) -lt $deadline) {
    $dirGone = -not (Test-Path -LiteralPath $InstDir)
    $regGone = -not (Test-Path -LiteralPath "HKCU:\$InstallRegSubKey")
    $unRegGone = -not (Test-Path -LiteralPath "HKCU:\$UninstallRegSubKey")
    if ($dirGone -and $regGone -and $unRegGone) {
      Start-Sleep -Milliseconds 500
      return
    }
    Start-Sleep -Milliseconds 500
  }
  $dExists = Test-Path -LiteralPath $InstDir
  $rExists = Test-Path -LiteralPath "HKCU:\$InstallRegSubKey"
  throw "Timed out waiting for uninstall of $InstDir to complete (dirExists=$dExists, regExists=$rExists)"
}

function Clear-AppRegistryAndShortcuts {
  foreach ($sub in @(
    $InstallRegSubKey,
    $UninstallRegSubKey,
    'Software\Classes\.ipynb',
    'Software\Classes\ipynb',
    'Software\Classes\Applications\ScigetApp.exe',
    'Software\Classes\Applications\NeurodeskApp.exe',
    'Software\Classes\ScigetApp.ipynb',
    'Software\Classes\NeurodeskApp.ipynb'
  )) {
    if (Test-Path -LiteralPath "HKCU:\$sub") {
      Remove-Item -LiteralPath "HKCU:\$sub" -Recurse -Force
    }
  }
  $desk = [Environment]::GetFolderPath('Desktop')
  $sm = [Environment]::GetFolderPath('Programs')
  foreach ($lnk in @(
    (Join-Path $desk 'Sciget App.lnk'),
    (Join-Path $desk 'ScigetApp.lnk'),
    (Join-Path $desk 'NeurodeskApp.lnk'),
    (Join-Path $sm 'Sciget App.lnk'),
    (Join-Path $sm 'ScigetApp.lnk'),
    (Join-Path $sm 'NeurodeskApp.lnk'),
    (Join-Path $sm 'NeurodeskApp')
  )) {
    if (Test-Path -LiteralPath $lnk) {
      Remove-Item -LiteralPath $lnk -Recurse -Force
    }
  }
}

function Assert-Eq {
  param($Actual, $Expected, [string]$Message)
  if ($Actual -ne $Expected) {
    throw "ASSERTION FAILED ($Message): expected '$Expected', got '$Actual'"
  }
}

function Assert-Cond {
  param([bool]$Cond, [string]$Message)
  if (-not $Cond) {
    throw "ASSERTION FAILED: $Message"
  }
}
'@

$script:RunSeq = 0

function Invoke-AsUser {
  param(
    [Parameter(Mandatory = $true)]
    [System.Management.Automation.PSCredential]$Credential,
    [Parameter(Mandatory = $true)]
    [string]$Label,
    [Parameter(Mandatory = $true)]
    [string]$ScriptBody,
    [hashtable]$Vars = @{},
    [switch]$AllowNonZero
  )

  $script:RunSeq++
  $id = '{0:D3}-{1}' -f $script:RunSeq, ($Label -replace '[^A-Za-z0-9_-]', '_')
  $childScript = Join-Path $RunDir "$id.ps1"
  $childLog = Join-Path $LogDir "$id.log"

  $allVars = @{
    AppGuid         = $AppGuid
    AppVersion      = $AppVersion
    SharedInstaller = $SharedInstaller
    DecoyExe        = $DecoyExe
    StubAppExe      = $StubAppExe
    DecoyLog        = $DecoyLog
    ChildLogPath    = $childLog
  }
  foreach ($k in $Vars.Keys) {
    $allVars[$k] = [string]$Vars[$k]
  }

  $sb = New-Object System.Text.StringBuilder
  foreach ($k in ($allVars.Keys | Sort-Object)) {
    [void]$sb.AppendLine('$' + $k + ' = ' + (Format-PsSingleQuoted $allVars[$k]))
  }
  [void]$sb.AppendLine($ChildHelpers)
  [void]$sb.AppendLine('$__exitCode = 0')
  [void]$sb.AppendLine('try {')
  [void]$sb.AppendLine('  Start-Transcript -Path $ChildLogPath -Force | Out-Null')
  [void]$sb.AppendLine($ScriptBody)
  [void]$sb.AppendLine('} catch {')
  [void]$sb.AppendLine('  Write-Output ("CHILD ERROR: " + $_.Exception.ToString())')
  [void]$sb.AppendLine('  $__exitCode = 1')
  [void]$sb.AppendLine('} finally {')
  [void]$sb.AppendLine('  try { Stop-Transcript | Out-Null } catch {}')
  [void]$sb.AppendLine('}')
  [void]$sb.AppendLine('exit $__exitCode')

  [System.IO.File]::WriteAllText($childScript, $sb.ToString(), [System.Text.Encoding]::ASCII)

  $proc = Start-Process -FilePath $Ps51Path `
    -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $childScript) `
    -Credential $Credential `
    -LoadUserProfile `
    -WorkingDirectory $TestRoot `
    -WindowStyle Hidden `
    -Wait `
    -PassThru

  $logText = if (Test-Path -LiteralPath $childLog) {
    Get-Content -LiteralPath $childLog -Raw
  } else {
    '(no child log written)'
  }

  Write-Host "=== [$Label] (user=$($Credential.UserName), exit=$($proc.ExitCode)) ==="
  Write-Host $logText

  if (-not $AllowNonZero -and $proc.ExitCode -ne 0) {
    throw "Step '$Label' failed with exit code $($proc.ExitCode)"
  }
  return @{ ExitCode = $proc.ExitCode; Log = $logText }
}

$script:AllPassed = $false

# Preflight before try/finally: refuse to touch any pre-existing test folders,
# local accounts, or profile directories (so cleanup can never delete pre-existing state).
foreach ($d in @($TestRoot) + $LegacyDirsToClean) {
  if (Test-Path -LiteralPath $d) {
    throw "Refusing to run with pre-existing directory '$d'."
  }
}
foreach ($uName in @($User1, $User2, $UserAccent)) {
  if (Get-LocalUser -Name $uName -ErrorAction SilentlyContinue) {
    throw "Refusing to run with pre-existing local user '$uName'."
  }
  $profDir = Join-Path 'C:\Users' $uName
  if (Test-Path -LiteralPath $profDir) {
    throw "Refusing to run with pre-existing user profile directory '$profDir'."
  }
}

try {
  # ---------------------------------------------------------------------------
  # 0. Setup shared test workspace, compile helpers, start seclogon, add users
  # ---------------------------------------------------------------------------
  foreach ($d in @($TestRoot) + $LegacyDirsToClean) {
    Reset-Directory $d
  }
  foreach ($d in @($TestRoot, $BinDir, $MarkerDir, $RunDir, $LogDir)) {
    New-Item -ItemType Directory -Path $d -Force | Out-Null
  }

  Copy-Item -LiteralPath $InstallerPath -Destination $SharedInstaller -Force

  # Compile real standalone decoy-uninstaller.exe
  $decoyCs = Join-Path $TestRoot 'decoy.cs'
  $decoySource = @'
using System;
using System.IO;
class Decoy {
  static int Main(string[] args) {
    File.AppendAllText(@"C:\sciget-win-test\markers\decoy.log",
      "RAN:" + Environment.CommandLine + "|CWD=" + Environment.CurrentDirectory + "\r\n");
    return 0;
  }
}
'@
  [System.IO.File]::WriteAllText($decoyCs, $decoySource, [System.Text.Encoding]::ASCII)
  & $CscPath /nologo /target:exe "/out:$DecoyExe" $decoyCs
  Assert-True ($LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath $DecoyExe)) 'Failed to compile decoy-uninstaller.exe'

  # Compile real standalone stub-app.exe (for isolated scigetapp.cmd verification)
  $stubCs = Join-Path $TestRoot 'stub.cs'
  $stubSource = @'
using System;
using System.IO;
using System.Reflection;
class StubApp {
  static int Main(string[] args) {
    string outFile = Environment.GetEnvironmentVariable("SCIGET_STUB_OUT");
    if (string.IsNullOrEmpty(outFile)) return 3;
    string exe = Assembly.GetExecutingAssembly().Location;
    File.WriteAllText(outFile, "EXE=" + exe + "\nARGS=" + string.Join("|", args) + "\n");
    return 0;
  }
}
'@
  [System.IO.File]::WriteAllText($stubCs, $stubSource, [System.Text.Encoding]::ASCII)
  & $CscPath /nologo /target:exe "/out:$StubAppExe" $stubCs
  Assert-True ($LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath $StubAppExe)) 'Failed to compile stub-app.exe'

  # Compile LSA account-right helper (grants/removes ONLY SeInteractiveLogonRight)
  $grantCs = Join-Path $TestRoot 'grant_right.cs'
  $grantSource = @'
using System;
using System.Runtime.InteropServices;
using System.Security.Principal;

class GrantLogonRight {
  [StructLayout(LayoutKind.Sequential)]
  struct LSA_UNICODE_STRING {
    public ushort Length;
    public ushort MaximumLength;
    public IntPtr Buffer;
  }

  [StructLayout(LayoutKind.Sequential)]
  struct LSA_OBJECT_ATTRIBUTES {
    public int Length;
    public IntPtr RootDirectory;
    public IntPtr ObjectName;
    public uint Attributes;
    public IntPtr SecurityDescriptor;
    public IntPtr SecurityQualityOfService;
  }

  [DllImport("advapi32.dll", SetLastError = true)]
  static extern uint LsaOpenPolicy(
    IntPtr SystemName,
    ref LSA_OBJECT_ATTRIBUTES ObjectAttributes,
    uint DesiredAccess,
    out IntPtr PolicyHandle);

  [DllImport("advapi32.dll", SetLastError = true)]
  static extern uint LsaAddAccountRights(
    IntPtr PolicyHandle,
    IntPtr AccountSid,
    LSA_UNICODE_STRING[] UserRights,
    uint CountOfRights);

  [DllImport("advapi32.dll", SetLastError = true)]
  static extern uint LsaRemoveAccountRights(
    IntPtr PolicyHandle,
    IntPtr AccountSid,
    [MarshalAs(UnmanagedType.U1)] bool AllRights,
    LSA_UNICODE_STRING[] UserRights,
    uint CountOfRights);

  [DllImport("advapi32.dll")]
  static extern uint LsaClose(IntPtr ObjectHandle);

  [DllImport("advapi32.dll")]
  static extern uint LsaNtStatusToWinError(uint status);

  static int Main(string[] args) {
    if (args.Length != 3) {
      Console.Error.WriteLine("Usage: grant-logon-right.exe <add|remove> <sid> <rightName>");
      return 2;
    }
    var sid = new SecurityIdentifier(args[1]);
    byte[] sidBytes = new byte[sid.BinaryLength];
    sid.GetBinaryForm(sidBytes, 0);

    var attr = new LSA_OBJECT_ATTRIBUTES();
    attr.Length = Marshal.SizeOf(typeof(LSA_OBJECT_ATTRIBUTES));
    IntPtr policy;
    uint st = LsaOpenPolicy(IntPtr.Zero, ref attr, 0x00000810u, out policy);
    if (st != 0) {
      Console.Error.WriteLine("LsaOpenPolicy failed: win32=" + LsaNtStatusToWinError(st));
      return 1;
    }

    GCHandle sidHandle = GCHandle.Alloc(sidBytes, GCHandleType.Pinned);
    IntPtr rightBuf = Marshal.StringToHGlobalUni(args[2]);
    try {
      var right = new LSA_UNICODE_STRING {
        Length = (ushort)(args[2].Length * 2),
        MaximumLength = (ushort)((args[2].Length + 1) * 2),
        Buffer = rightBuf
      };
      if (args[0] == "add") {
        st = LsaAddAccountRights(policy, sidHandle.AddrOfPinnedObject(), new[] { right }, 1);
      } else if (args[0] == "remove") {
        st = LsaRemoveAccountRights(policy, sidHandle.AddrOfPinnedObject(), false, new[] { right }, 1);
      } else {
        Console.Error.WriteLine("Unknown action: " + args[0]);
        return 2;
      }
      if (st != 0) {
        Console.Error.WriteLine("LSA call failed: win32=" + LsaNtStatusToWinError(st));
        return 1;
      }
      return 0;
    } finally {
      Marshal.FreeHGlobal(rightBuf);
      sidHandle.Free();
      LsaClose(policy);
    }
  }
}
'@
  [System.IO.File]::WriteAllText($grantCs, $grantSource, [System.Text.Encoding]::ASCII)
  & $CscPath /nologo /target:exe "/out:$GrantRightExe" $grantCs
  Assert-True ($LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath $GrantRightExe)) 'Failed to compile grant-logon-right.exe'

  # Grant standard Users read/execute on TestRoot/bin/run and modify on markers/logs
  Invoke-IcaclsChecked -Arguments @($TestRoot, '/grant', 'BUILTIN\Users:(OI)(CI)RX') -Context 'grant Users RX on TestRoot' | Out-Null
  Invoke-IcaclsChecked -Arguments @($MarkerDir, '/grant', 'BUILTIN\Users:(OI)(CI)M') -Context 'grant Users M on MarkerDir' | Out-Null
  Invoke-IcaclsChecked -Arguments @($LogDir, '/grant', 'BUILTIN\Users:(OI)(CI)M') -Context 'grant Users M on LogDir' | Out-Null

  # Enable Secondary Logon service so Start-Process -Credential works
  Set-Service -Name seclogon -StartupType Manual
  $seclogon = Get-Service -Name seclogon
  if ($seclogon.Status -ne 'Running') {
    Start-Service -Name seclogon
  }

  $Cred1 = Ensure-StandardLocalUser $User1
  $Cred2 = Ensure-StandardLocalUser $User2
  $CredAccent = Ensure-StandardLocalUser $UserAccent

  # Warm up user profiles, verify NONE are Administrator, and record real LOCALAPPDATA
  $warmupBody = @'
$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
Assert-Cond (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) 'Child process MUST run as a non-admin standard user'
Write-Output "LOCALAPPDATA_VALUE=$env:LOCALAPPDATA"
'@
  $w1 = Invoke-AsUser -Credential $Cred1 -Label 'warmup-u1' -ScriptBody $warmupBody
  $w2 = Invoke-AsUser -Credential $Cred2 -Label 'warmup-u2' -ScriptBody $warmupBody
  $wA = Invoke-AsUser -Credential $CredAccent -Label 'warmup-accent' -ScriptBody $warmupBody

  Assert-True ($w1.Log -match 'LOCALAPPDATA_VALUE=([^\r\n]+)') 'Could not determine u1 LOCALAPPDATA'
  $U1InstDir = Join-Path $Matches[1].Trim() 'Programs\neurodeskapp'
  Assert-True ($w2.Log -match 'LOCALAPPDATA_VALUE=([^\r\n]+)') 'Could not determine u2 LOCALAPPDATA'
  $U2InstDir = Join-Path $Matches[1].Trim() 'Programs\neurodeskapp'
  Assert-True ($wA.Log -match 'LOCALAPPDATA_VALUE=([^\r\n]+)') 'Could not determine accent user LOCALAPPDATA'
  Write-Host "Resolved install targets: u1=$U1InstDir, u2=$U2InstDir"

  # Self-verify decoy-uninstaller.exe AS STANDARD USER u1 so we know for certain
  # a non-admin child process can run it and trip Assert-DecoyNotRun.
  Invoke-AsUser -Credential $Cred1 -Label 'test0-decoy-self-check-as-u1' -ScriptBody @'
$p = Start-Process -FilePath $DecoyExe -ArgumentList '--self-check' -Wait -PassThru
Assert-Eq $p.ExitCode 0 'decoy self-check exit code'
'@ | Out-Null
  Assert-True (Test-Path -LiteralPath $DecoyLog) 'Decoy self-check failed: decoy-uninstaller.exe did not write marker as standard user u1'
  $selfContent = Get-Content -LiteralPath $DecoyLog -Raw
  Assert-True ($selfContent -like '*RAN:*--self-check*') "Unexpected decoy self-check output: $selfContent"
  Remove-Item -LiteralPath $DecoyLog -Force
  Write-Host 'PASS [0]: Compiled helpers, verified non-admin standard users, and self-verified decoy as u1'

  # ---------------------------------------------------------------------------
  # 1. Baseline ACL probe on legacy C:\ScigetApp
  # ---------------------------------------------------------------------------
  $rootAclOut = (& icacls 'C:\') -join "`n"
  Write-Host "icacls C:\:`n$rootAclOut"
  $u1CreatedLegacy = Invoke-AsUser -Credential $Cred1 -Label 'test1-create-legacy-root' -AllowNonZero -ScriptBody @'
New-Item -ItemType Directory -Path 'C:\ScigetApp' -Force | Out-Null
[System.IO.File]::WriteAllText('C:\ScigetApp\u1-file.txt', 'created-by-u1')
'@
  if ($u1CreatedLegacy.ExitCode -eq 0) {
    $legacyAclOut = Invoke-IcaclsChecked -Arguments @('C:\ScigetApp') -Context 'inspect C:\ScigetApp ACLs'
    Write-Host "icacls C:\ScigetApp:`n$legacyAclOut"
    if ($legacyAclOut -match 'BUILTIN\\Users:.*(WD|AD|W|M|F)') {
      $u2LegacyWrite = Invoke-AsUser -Credential $Cred2 -Label 'test1-u2-writes-legacy-root' -AllowNonZero -ScriptBody @'
[System.IO.File]::WriteAllText('C:\ScigetApp\u2-tamper.txt', 'written-by-second-user')
Assert-Cond (Test-Path -LiteralPath 'C:\ScigetApp\u2-tamper.txt') 'Expected second standard user to be able to create files in C:\ScigetApp'
'@
      if ($u2LegacyWrite.ExitCode -eq 0) {
        Write-Host 'PASS [1]: Confirmed C:\ScigetApp allows cross-user file creation on real Windows'
      } else {
        Write-Host 'INFO [1]: Runner C:\ScigetApp did not allow cross-user file creation; Test 2 strictly enforces per-user ACL isolation'
      }
    } else {
      Write-Host 'INFO [1]: Runner C:\ScigetApp did not inherit BUILTIN\Users write ACEs; Test 2 strictly enforces per-user ACL isolation'
    }
  } else {
    Write-Host 'INFO [1]: Runner C:\ blocks standard-user top-level mkdir; Test 2 strictly enforces per-user ACL isolation'
  }
  Reset-Directory 'C:\ScigetApp'

  # ---------------------------------------------------------------------------
  # 2. Fresh install as standard user u1 (missing PATH) + ACL / u2 write-denial
  # ---------------------------------------------------------------------------
  Invoke-AsUser -Credential $Cred1 -Label 'test2-fresh-install-u1' -ScriptBody @'
Clear-AppRegistryAndShortcuts
Set-RawUserPath $null
Assert-Cond ($null -eq (Get-RawUserPath)) 'HKCU PATH must start missing'

$rc = Run-Installer '/S'
Assert-Eq $rc 0 'fresh install exit code'

$expectedDir = Join-Path $env:LOCALAPPDATA 'Programs\neurodeskapp'
$expectedExe = Join-Path $expectedDir 'ScigetApp.exe'
$expectedCmd = Join-Path $expectedDir 'scigetapp.cmd'
$expectedUninst = Join-Path $expectedDir 'Uninstall ScigetApp.exe'

Assert-Cond (Test-Path -LiteralPath $expectedExe) "ScigetApp.exe missing at $expectedExe"
Assert-Cond (Test-Path -LiteralPath $expectedCmd) "scigetapp.cmd missing at $expectedCmd"
Assert-Cond (Test-Path -LiteralPath $expectedUninst) "Uninstaller missing at $expectedUninst"
Assert-Cond (-not (Test-Path -LiteralPath 'C:\ScigetApp')) 'Fresh install must NOT create C:\ScigetApp'

$instLoc = (Get-ItemProperty -LiteralPath "HKCU:\$InstallRegSubKey").InstallLocation
Assert-Eq $instLoc $expectedDir 'HKCU InstallLocation'

$uninstProps = Get-ItemProperty -LiteralPath "HKCU:\$UninstallRegSubKey"
$uninstStr = $uninstProps.UninstallString
Assert-Cond ($uninstStr -like "*$expectedUninst*") "HKCU UninstallString should point to new uninstaller, got: $uninstStr"
Assert-Eq ([string]$uninstProps.DisplayVersion) $AppVersion 'HKCU Uninstall DisplayVersion'

$deskLnk = Join-Path ([Environment]::GetFolderPath('Desktop')) 'Sciget App.lnk'
$smLnk = Join-Path ([Environment]::GetFolderPath('Programs')) 'Sciget App.lnk'
Assert-Eq (Get-ShortcutTarget $deskLnk) $expectedExe 'Desktop shortcut target'
Assert-Eq (Get-ShortcutTarget $smLnk) $expectedExe 'Start Menu shortcut target'

Assert-Eq (Get-RawUserPath) $expectedDir 'HKCU PATH after fresh install from missing PATH'

$extProgId = Get-RegDefault 'Software\Classes\.ipynb'
Assert-Eq $extProgId 'ipynb' '.ipynb ProgID'
$openCmd = Get-RegDefault 'Software\Classes\ipynb\shell\open\command'
Assert-Cond ($openCmd -like "*$expectedExe*") ".ipynb open command should point to new exe, got: $openCmd"
'@ | Out-Null

  # Check icacls on u1's install directory: NO Users / Everyone / Authenticated Users!
  $u1AclOut = Invoke-IcaclsChecked -Arguments @($U1InstDir) -Context 'inspect u1 install dir ACLs'
  Write-Host "icacls ${U1InstDir}:`n$u1AclOut"
  Assert-True ($u1AclOut -notmatch 'BUILTIN\\Users|Everyone|Authenticated Users') "Per-user install dir must NOT grant access to Users/Everyone/Authenticated Users:`n$u1AclOut"

  # Second standard user u2 MUST be denied both write and read to u1's install dir!
  Invoke-AsUser -Credential $Cred2 -Label 'test2-u2-denied-u1-install' -Vars @{ TargetDir = $U1InstDir } -ScriptBody @'
$probeFile = Join-Path $TargetDir 'pwn-from-u2.txt'
$writeBlocked = $false
try {
  [System.IO.File]::WriteAllText($probeFile, 'tamper')
} catch [System.UnauthorizedAccessException] {
  $writeBlocked = $true
}
Assert-Cond $writeBlocked 'Second standard user MUST be denied write access to u1 install dir'

$readBlocked = $false
try {
  [void][System.IO.File]::ReadAllBytes((Join-Path $TargetDir 'ScigetApp.exe'))
} catch [System.UnauthorizedAccessException] {
  $readBlocked = $true
}
Assert-Cond $readBlocked 'Second standard user MUST be denied read access to u1 install dir'
'@ | Out-Null
  Assert-True (-not (Test-Path -LiteralPath (Join-Path $U1InstDir 'pwn-from-u2.txt'))) 'Probe file from u2 must not exist'
  Write-Host 'PASS [2]: Fresh install, ACLs, and second-user read/write denial verified'

  # ---------------------------------------------------------------------------
  # 3. Two standard users install independent copies on the same machine
  # ---------------------------------------------------------------------------
  Invoke-AsUser -Credential $Cred2 -Label 'test3-second-user-install' -ScriptBody @'
Clear-AppRegistryAndShortcuts
$rc = Run-Installer '/S'
Assert-Eq $rc 0 'u2 fresh install exit code'
$expectedDir = Join-Path $env:LOCALAPPDATA 'Programs\neurodeskapp'
Assert-Cond (Test-Path -LiteralPath (Join-Path $expectedDir 'ScigetApp.exe')) 'u2 ScigetApp.exe missing'
'@ | Out-Null

  Assert-True (Test-Path -LiteralPath (Join-Path $U1InstDir 'ScigetApp.exe')) 'u1 install must stay intact after u2 installs'
  Assert-True (Test-Path -LiteralPath (Join-Path $U2InstDir 'ScigetApp.exe')) 'u2 install must exist independently'

  Invoke-AsUser -Credential $Cred1 -Label 'test3-u1-denied-u2-install' -Vars @{ TargetDir = $U2InstDir } -ScriptBody @'
$writeBlocked = $false
try {
  [System.IO.File]::WriteAllText((Join-Path $TargetDir 'pwn-from-u1.txt'), 'tamper')
} catch [System.UnauthorizedAccessException] {
  $writeBlocked = $true
}
Assert-Cond $writeBlocked 'u1 MUST be denied write access to u2 install dir'
'@ | Out-Null

  # Cleanly uninstall u2's copy
  Invoke-AsUser -Credential $Cred2 -Label 'test3-uninstall-u2' -ScriptBody @'
$instDir = Join-Path $env:LOCALAPPDATA 'Programs\neurodeskapp'
Wait-UninstallComplete $instDir
Assert-Cond (-not (Test-Path -LiteralPath $instDir)) 'u2 install dir must be removed'
'@ | Out-Null
  Assert-True (Test-Path -LiteralPath (Join-Path $U1InstDir 'ScigetApp.exe')) 'Uninstalling u2 must not affect u1'
  Write-Host 'PASS [3]: Multi-user independent install and cross-user isolation verified'

  # ---------------------------------------------------------------------------
  # 4. Second upgrade (/S --updated), old per-user uninstaller runs, settings
  #    kept, no PATH duplicate, and clean uninstall
  # ---------------------------------------------------------------------------
  Invoke-AsUser -Credential $Cred1 -Label 'test4-second-upgrade-and-uninstall' -ScriptBody @'
$instDir = Join-Path $env:LOCALAPPDATA 'Programs\neurodeskapp'
$appDataDir = Join-Path $env:APPDATA 'neurodeskapp'
New-Item -ItemType Directory -Path $appDataDir -Force | Out-Null
$settingsPath = Join-Path $appDataDir 'settings.json'
[System.IO.File]::WriteAllText($settingsPath, '{"sentinel":"keep-me-123"}')

# Plant a stale file inside the per-user install dir: a normal non-legacy
# upgrade MUST run uninstallOldVersion, which removes this stale file.
$staleFile = Join-Path $instDir 'stale-from-previous-install.txt'
[System.IO.File]::WriteAllText($staleFile, 'should-be-removed-by-normal-upgrade')

Set-RawUserPath "C:\KeepMeInPath;$instDir"

$rc = Run-Installer '/S --updated'
Assert-Eq $rc 0 'second upgrade exit code'

Assert-Cond (-not (Test-Path -LiteralPath $staleFile)) 'Normal non-legacy upgrade must run old per-user uninstaller and clean old files'
Assert-Eq ([System.IO.File]::ReadAllText($settingsPath)) '{"sentinel":"keep-me-123"}' 'settings.json preserved across upgrade'
$rawPath = Get-RawUserPath
$entries = $rawPath -split ';' | Where-Object { $_ -ne '' }
$matches = @($entries | Where-Object { $_ -ieq $instDir })
Assert-Eq $matches.Count 1 "Expected $instDir once in PATH, got: $rawPath"
Assert-Cond ($entries -contains 'C:\KeepMeInPath') "C:\KeepMeInPath must stay in PATH, got: $rawPath"

# Clean uninstall
Wait-UninstallComplete $instDir
Assert-Cond (-not (Test-Path -LiteralPath $instDir)) 'Install dir removed on uninstall'
$deskLnk = Join-Path ([Environment]::GetFolderPath('Desktop')) 'Sciget App.lnk'
$smLnk = Join-Path ([Environment]::GetFolderPath('Programs')) 'Sciget App.lnk'
Assert-Cond (-not (Test-Path -LiteralPath $deskLnk)) 'Desktop shortcut removed on uninstall'
Assert-Cond (-not (Test-Path -LiteralPath $smLnk)) 'Start Menu shortcut removed on uninstall'
$afterUninstPath = Get-RawUserPath
$afterEntries = $afterUninstPath -split ';' | Where-Object { $_ -ne '' }
Assert-Cond (-not ($afterEntries | Where-Object { $_ -ieq $instDir })) "Install dir must be removed from PATH on uninstall, got: $afterUninstPath"
Assert-Cond ($afterEntries -contains 'C:\KeepMeInPath') "C:\KeepMeInPath must remain after uninstall, got: $afterUninstPath"
Assert-Eq ([System.IO.File]::ReadAllText($settingsPath)) '{"sentinel":"keep-me-123"}' 'User settings preserved on standard uninstall'
'@ | Out-Null
  Write-Host 'PASS [4]: Second upgrade (normal uninstaller ran), settings preservation, PATH dedup, and clean uninstall verified'

  # ---------------------------------------------------------------------------
  # 5. Deliberately empty "" HKCU PATH
  # ---------------------------------------------------------------------------
  Invoke-AsUser -Credential $Cred1 -Label 'test5-empty-path' -ScriptBody @'
Clear-AppRegistryAndShortcuts
Set-RawUserPath ''
Assert-Eq (Get-RawUserPath) '' 'PATH must start as empty string'
$rc = Run-Installer '/S'
Assert-Eq $rc 0 'install with empty PATH exit code'
$instDir = Join-Path $env:LOCALAPPDATA 'Programs\neurodeskapp'
Assert-Eq (Get-RawUserPath) $instDir 'PATH after install over deliberately empty PATH'
Wait-UninstallComplete $instDir
'@ | Out-Null
  Write-Host 'PASS [5]: Deliberately empty HKCU PATH handled cleanly'

  # ---------------------------------------------------------------------------
  # 6. Upgrade from C:\ScigetApp (2.2.3/2.3.2): decoy NEVER runs, files stay,
  #    KeepShortcuts is cleared, legacy PATH/shortcuts/Open-With cleaned,
  #    standalone C:\JupyterLab PATH kept
  # ---------------------------------------------------------------------------
  Reset-Directory 'C:\ScigetApp'
  New-Item -ItemType Directory -Path 'C:\ScigetApp' -Force | Out-Null
  [System.IO.File]::WriteAllText('C:\ScigetApp\my-data.txt', 'important-user-data')
  Copy-Item -LiteralPath $DecoyExe -Destination 'C:\ScigetApp\ScigetApp.exe' -Force
  Copy-Item -LiteralPath $DecoyExe -Destination 'C:\ScigetApp\Uninstall ScigetApp.exe' -Force
  Invoke-IcaclsChecked -Arguments @('C:\ScigetApp', '/grant', 'BUILTIN\Users:(OI)(CI)RX') -Context 'grant Users RX on C:\ScigetApp' | Out-Null

  Invoke-AsUser -Credential $Cred1 -Label 'test6-upgrade-from-scigetapp' -ScriptBody @'
Clear-AppRegistryAndShortcuts
$expectedDir = Join-Path $env:LOCALAPPDATA 'Programs\neurodeskapp'
$expectedExe = Join-Path $expectedDir 'ScigetApp.exe'

# Pre-create a tiny placeholder at $expectedExe so NSIS ${FileExists} "$appExe"
# is true; only DeleteRegValue KeepShortcuts ensures shortcuts are rewritten!
New-Item -ItemType Directory -Path $expectedDir -Force | Out-Null
[System.IO.File]::WriteAllText($expectedExe, 'stub!')

New-Item -Path "HKCU:\$InstallRegSubKey" -Force | Out-Null
Set-ItemProperty -LiteralPath "HKCU:\$InstallRegSubKey" -Name 'InstallLocation' -Value 'C:\ScigetApp'
Set-ItemProperty -LiteralPath "HKCU:\$InstallRegSubKey" -Name 'KeepShortcuts' -Value 'true'
Set-ItemProperty -LiteralPath "HKCU:\$InstallRegSubKey" -Name 'ShortcutName' -Value 'Sciget App'

New-Item -Path "HKCU:\$UninstallRegSubKey" -Force | Out-Null
Set-ItemProperty -LiteralPath "HKCU:\$UninstallRegSubKey" -Name 'UninstallString' -Value '"C:\ScigetApp\Uninstall ScigetApp.exe" /currentuser'
Set-ItemProperty -LiteralPath "HKCU:\$UninstallRegSubKey" -Name 'QuietUninstallString' -Value '"C:\ScigetApp\Uninstall ScigetApp.exe" /currentuser /S'

Set-RawUserPath 'C:\KeepMeInPath;C:\JupyterLab;C:\ScigetApp;C:\ScigetApp\;"C:\ScigetApp";"C:\ScigetApp\"'

$desk = [Environment]::GetFolderPath('Desktop')
$sm = [Environment]::GetFolderPath('Programs')
New-ShortcutFile (Join-Path $desk 'Sciget App.lnk') 'C:\ScigetApp\ScigetApp.exe'
New-ShortcutFile (Join-Path $sm 'Sciget App.lnk') 'C:\ScigetApp\ScigetApp.exe'
New-ShortcutFile (Join-Path $desk 'ScigetApp.lnk') 'C:\ScigetApp\ScigetApp.exe'
New-ShortcutFile (Join-Path $sm 'ScigetApp.lnk') 'C:\ScigetApp\ScigetApp.exe'

foreach ($k in @(
  'HKCU:\Software\Classes\Applications\ScigetApp.exe\shell\open\command',
  'HKCU:\Software\Classes\ScigetApp.ipynb\shell\open\command',
  'HKCU:\Software\Classes\ipynb\shell\open\command'
)) {
  New-Item -Path $k -Force | Out-Null
  Set-ItemProperty -LiteralPath $k -Name '(default)' -Value '"C:\ScigetApp\ScigetApp.exe" "%1"'
}

$settingsPath = Join-Path $env:APPDATA 'neurodeskapp\settings.json'
New-Item -ItemType Directory -Path (Split-Path -Parent $settingsPath) -Force | Out-Null
[System.IO.File]::WriteAllText($settingsPath, '{"upgradedFrom":"2.2.3"}')

$rc = Run-Installer '/S'
Assert-Eq $rc 0 'upgrade from C:\ScigetApp exit code'

Assert-Cond ((Get-Item -LiteralPath $expectedExe).Length -gt 1024) 'Real ScigetApp.exe must overwrite placeholder'
Assert-Eq ((Get-ItemProperty -LiteralPath "HKCU:\$InstallRegSubKey").InstallLocation) $expectedDir 'InstallLocation migrated'
Assert-Cond ((Get-ItemProperty -LiteralPath "HKCU:\$UninstallRegSubKey").UninstallString -like "*$expectedDir*") 'UninstallString migrated'
Assert-Cond ((Get-ItemProperty -LiteralPath "HKCU:\$UninstallRegSubKey").QuietUninstallString -like "*$expectedDir*") 'QuietUninstallString migrated'

$rawPath = Get-RawUserPath
$entries = $rawPath -split ';' | Where-Object { $_ -ne '' }
foreach ($bad in @('C:\ScigetApp', 'C:\ScigetApp\', '"C:\ScigetApp"', '"C:\ScigetApp\"')) {
  Assert-Cond (-not ($entries | Where-Object { $_ -ieq $bad })) "Legacy PATH entry '$bad' still present in: $rawPath"
}
Assert-Cond ($entries -contains 'C:\KeepMeInPath') "C:\KeepMeInPath lost: $rawPath"
Assert-Cond ($entries -contains 'C:\JupyterLab') "Standalone C:\JupyterLab PATH must be kept when migrating from C:\ScigetApp: $rawPath"
Assert-Cond ($entries -contains $expectedDir) "New install dir missing from PATH: $rawPath"

Assert-Eq (Get-ShortcutTarget (Join-Path $desk 'Sciget App.lnk')) $expectedExe 'Desktop Sciget App.lnk updated despite KeepShortcuts=true'
Assert-Eq (Get-ShortcutTarget (Join-Path $sm 'Sciget App.lnk')) $expectedExe 'Start Menu Sciget App.lnk updated despite KeepShortcuts=true'
Assert-Cond (-not (Test-Path -LiteralPath (Join-Path $desk 'ScigetApp.lnk'))) 'Stale Desktop ScigetApp.lnk removed'
Assert-Cond (-not (Test-Path -LiteralPath (Join-Path $sm 'ScigetApp.lnk'))) 'Stale Start Menu ScigetApp.lnk removed'

Assert-Cond (-not (Test-Path -LiteralPath 'HKCU:\Software\Classes\Applications\ScigetApp.exe')) 'Legacy Applications\ScigetApp.exe removed'
Assert-Cond (-not (Test-Path -LiteralPath 'HKCU:\Software\Classes\ScigetApp.ipynb')) 'Legacy ScigetApp.ipynb removed'
$openCmd = Get-RegDefault 'Software\Classes\ipynb\shell\open\command'
Assert-Cond ($openCmd -like "*$expectedExe*") ".ipynb open command updated, got: $openCmd"
Assert-Eq ([System.IO.File]::ReadAllText($settingsPath)) '{"upgradedFrom":"2.2.3"}' 'settings preserved'

Wait-UninstallComplete $expectedDir
'@ | Out-Null

  Assert-DecoyNotRun 'test6-upgrade-from-scigetapp'
  Assert-True ((Test-Path -LiteralPath 'C:\ScigetApp\my-data.txt') -and ([System.IO.File]::ReadAllText('C:\ScigetApp\my-data.txt') -eq 'important-user-data')) 'C:\ScigetApp user files must remain untouched'
  Write-Host 'PASS [6]: Upgrade from C:\ScigetApp skipped decoy, kept user files & standalone C:\JupyterLab PATH, cleaned legacy entries'

  # ---------------------------------------------------------------------------
  # 7. Upgrade from C:\NeurodeskApp (2.1.0/2.2.0): decoy NEVER runs, files stay
  # ---------------------------------------------------------------------------
  Reset-Directory 'C:\NeurodeskApp'
  New-Item -ItemType Directory -Path 'C:\NeurodeskApp' -Force | Out-Null
  [System.IO.File]::WriteAllText('C:\NeurodeskApp\user-notes.txt', 'keep-neurodesk-file')
  Copy-Item -LiteralPath $DecoyExe -Destination 'C:\NeurodeskApp\NeurodeskApp.exe' -Force
  Copy-Item -LiteralPath $DecoyExe -Destination 'C:\NeurodeskApp\Uninstall NeurodeskApp.exe' -Force
  Invoke-IcaclsChecked -Arguments @('C:\NeurodeskApp', '/grant', 'BUILTIN\Users:(OI)(CI)RX') -Context 'grant Users RX on C:\NeurodeskApp' | Out-Null

  Invoke-AsUser -Credential $Cred1 -Label 'test7-upgrade-from-neurodeskapp' -ScriptBody @'
Clear-AppRegistryAndShortcuts
New-Item -Path "HKCU:\$InstallRegSubKey" -Force | Out-Null
Set-ItemProperty -LiteralPath "HKCU:\$InstallRegSubKey" -Name 'InstallLocation' -Value 'C:\NeurodeskApp'
Set-ItemProperty -LiteralPath "HKCU:\$InstallRegSubKey" -Name 'KeepShortcuts' -Value 'true'
Set-ItemProperty -LiteralPath "HKCU:\$InstallRegSubKey" -Name 'ShortcutName' -Value 'NeurodeskApp'
Set-ItemProperty -LiteralPath "HKCU:\$InstallRegSubKey" -Name 'MenuDirectory' -Value 'NeurodeskApp'

New-Item -Path "HKCU:\$UninstallRegSubKey" -Force | Out-Null
Set-ItemProperty -LiteralPath "HKCU:\$UninstallRegSubKey" -Name 'UninstallString' -Value '"C:\NeurodeskApp\Uninstall NeurodeskApp.exe" /currentuser'

Set-RawUserPath 'C:\KeepMeInPath;C:\NeurodeskApp;C:\NeurodeskApp\;"C:\NeurodeskApp";"C:\NeurodeskApp\"'

$desk = [Environment]::GetFolderPath('Desktop')
$sm = [Environment]::GetFolderPath('Programs')
New-ShortcutFile (Join-Path $desk 'NeurodeskApp.lnk') 'C:\NeurodeskApp\NeurodeskApp.exe'
New-ShortcutFile (Join-Path $sm 'NeurodeskApp.lnk') 'C:\NeurodeskApp\NeurodeskApp.exe'
New-ShortcutFile (Join-Path $sm 'NeurodeskApp\NeurodeskApp.lnk') 'C:\NeurodeskApp\NeurodeskApp.exe'

foreach ($k in @(
  'HKCU:\Software\Classes\Applications\NeurodeskApp.exe\shell\open\command',
  'HKCU:\Software\Classes\NeurodeskApp.ipynb\shell\open\command'
)) {
  New-Item -Path $k -Force | Out-Null
  Set-ItemProperty -LiteralPath $k -Name '(default)' -Value '"C:\NeurodeskApp\NeurodeskApp.exe" "%1"'
}

$rc = Run-Installer '/S'
Assert-Eq $rc 0 'upgrade from C:\NeurodeskApp exit code'

$expectedDir = Join-Path $env:LOCALAPPDATA 'Programs\neurodeskapp'
$expectedExe = Join-Path $expectedDir 'ScigetApp.exe'
Assert-Eq ((Get-ItemProperty -LiteralPath "HKCU:\$InstallRegSubKey").InstallLocation) $expectedDir 'InstallLocation migrated from C:\NeurodeskApp'
Assert-Cond ((Get-ItemProperty -LiteralPath "HKCU:\$UninstallRegSubKey").UninstallString -like "*$expectedDir*") 'UninstallString migrated from C:\NeurodeskApp'

$rawPath = Get-RawUserPath
$entries = $rawPath -split ';' | Where-Object { $_ -ne '' }
foreach ($bad in @('C:\NeurodeskApp', 'C:\NeurodeskApp\', '"C:\NeurodeskApp"', '"C:\NeurodeskApp\"')) {
  Assert-Cond (-not ($entries | Where-Object { $_ -ieq $bad })) "Legacy PATH entry '$bad' still present in: $rawPath"
}
Assert-Cond ($entries -contains 'C:\KeepMeInPath') "C:\KeepMeInPath lost: $rawPath"
Assert-Cond ($entries -contains $expectedDir) "New install dir missing from PATH: $rawPath"

Assert-Cond (-not (Test-Path -LiteralPath (Join-Path $desk 'NeurodeskApp.lnk'))) 'Stale Desktop NeurodeskApp.lnk removed'
Assert-Cond (-not (Test-Path -LiteralPath (Join-Path $sm 'NeurodeskApp.lnk'))) 'Stale Start Menu NeurodeskApp.lnk removed'
Assert-Cond (-not (Test-Path -LiteralPath (Join-Path $sm 'NeurodeskApp'))) 'Empty Start Menu NeurodeskApp folder removed'
Assert-Eq (Get-ShortcutTarget (Join-Path $desk 'Sciget App.lnk')) $expectedExe 'New Desktop shortcut target'
Assert-Cond (-not (Test-Path -LiteralPath 'HKCU:\Software\Classes\Applications\NeurodeskApp.exe')) 'Legacy Applications\NeurodeskApp.exe removed'
Assert-Cond (-not (Test-Path -LiteralPath 'HKCU:\Software\Classes\NeurodeskApp.ipynb')) 'Legacy NeurodeskApp.ipynb removed'

Wait-UninstallComplete $expectedDir
'@ | Out-Null

  Assert-DecoyNotRun 'test7-upgrade-from-neurodeskapp'
  Assert-True ((Test-Path -LiteralPath 'C:\NeurodeskApp\user-notes.txt') -and ([System.IO.File]::ReadAllText('C:\NeurodeskApp\user-notes.txt') -eq 'keep-neurodesk-file')) 'C:\NeurodeskApp user files must remain untouched'
  Write-Host 'PASS [7]: Upgrade from C:\NeurodeskApp skipped decoy, kept user files, cleaned shortcuts/PATH/Open-With'

  # ---------------------------------------------------------------------------
  # 8. Upgrade from C:\JupyterLab (v1.8.0 HKCU-only shape AND with UninstallString)
  # ---------------------------------------------------------------------------
  Reset-Directory 'C:\JupyterLab'
  New-Item -ItemType Directory -Path 'C:\JupyterLab' -Force | Out-Null
  [System.IO.File]::WriteAllText('C:\JupyterLab\jlab-user.txt', 'keep-jlab-file')
  Copy-Item -LiteralPath $DecoyExe -Destination 'C:\JupyterLab\NeurodeskApp.exe' -Force
  Copy-Item -LiteralPath $DecoyExe -Destination 'C:\JupyterLab\Uninstall NeurodeskApp.exe' -Force
  Invoke-IcaclsChecked -Arguments @('C:\JupyterLab', '/grant', 'BUILTIN\Users:(OI)(CI)RX') -Context 'grant Users RX on C:\JupyterLab' | Out-Null

  Invoke-AsUser -Credential $Cred1 -Label 'test8a-upgrade-from-jupyterlab-v180-shape' -ScriptBody @'
Clear-AppRegistryAndShortcuts
# Exact v1.8.0 per-machine shape: HKCU InstallLocation = C:\JupyterLab, NO HKCU UninstallString.
New-Item -Path "HKCU:\$InstallRegSubKey" -Force | Out-Null
Set-ItemProperty -LiteralPath "HKCU:\$InstallRegSubKey" -Name 'InstallLocation' -Value 'C:\JupyterLab'
Set-RawUserPath 'C:\KeepMeInPath;C:\JupyterLab;C:\JupyterLab\;"C:\JupyterLab";"C:\JupyterLab\"'

$rc = Run-Installer '/S'
Assert-Eq $rc 0 'upgrade from v1.8.0 C:\JupyterLab exit code'

$expectedDir = Join-Path $env:LOCALAPPDATA 'Programs\neurodeskapp'
Assert-Eq ((Get-ItemProperty -LiteralPath "HKCU:\$InstallRegSubKey").InstallLocation) $expectedDir 'InstallLocation redirected from C:\JupyterLab'
Assert-Cond ((Get-ItemProperty -LiteralPath "HKCU:\$UninstallRegSubKey").UninstallString -like "*$expectedDir*") 'UninstallString points to per-user dir'
Assert-Cond (Test-Path -LiteralPath (Join-Path $expectedDir 'ScigetApp.exe')) 'Installed in per-user dir'
Assert-Cond (-not (Test-Path -LiteralPath 'C:\JupyterLab\ScigetApp.exe')) 'Must NOT install into C:\JupyterLab'

$rawPath = Get-RawUserPath
$entries = $rawPath -split ';' | Where-Object { $_ -ne '' }
foreach ($bad in @('C:\JupyterLab', 'C:\JupyterLab\', '"C:\JupyterLab"', '"C:\JupyterLab\"')) {
  Assert-Cond (-not ($entries | Where-Object { $_ -ieq $bad })) "Owned C:\JupyterLab PATH entry '$bad' should be removed on migration: $rawPath"
}
Assert-Cond ($entries -contains 'C:\KeepMeInPath') "C:\KeepMeInPath lost: $rawPath"
Assert-Cond ($entries -contains $expectedDir) "New install dir missing from PATH: $rawPath"

Wait-UninstallComplete $expectedDir
'@ | Out-Null
  Assert-DecoyNotRun 'test8a-upgrade-from-jupyterlab-v180'
  Assert-True ((Test-Path -LiteralPath 'C:\JupyterLab\jlab-user.txt') -and ([System.IO.File]::ReadAllText('C:\JupyterLab\jlab-user.txt') -eq 'keep-jlab-file')) 'C:\JupyterLab user file untouched'

  Invoke-AsUser -Credential $Cred1 -Label 'test8b-upgrade-from-jupyterlab-with-uninst' -ScriptBody @'
Clear-AppRegistryAndShortcuts
New-Item -Path "HKCU:\$UninstallRegSubKey" -Force | Out-Null
Set-ItemProperty -LiteralPath "HKCU:\$UninstallRegSubKey" -Name 'UninstallString' -Value '"C:\JupyterLab\Uninstall NeurodeskApp.exe" /allusers'
Set-RawUserPath 'C:\KeepMeInPath;C:\JupyterLab'

$rc = Run-Installer '/S'
Assert-Eq $rc 0 'upgrade from C:\JupyterLab with UninstallString exit code'
$expectedDir = Join-Path $env:LOCALAPPDATA 'Programs\neurodeskapp'
Assert-Eq ((Get-ItemProperty -LiteralPath "HKCU:\$InstallRegSubKey").InstallLocation) $expectedDir 'InstallLocation after C:\JupyterLab UninstallString migration'
Assert-Cond ((Get-ItemProperty -LiteralPath "HKCU:\$UninstallRegSubKey").UninstallString -like "*$expectedDir*") 'UninstallString updated after C:\JupyterLab migration'
$entries = (Get-RawUserPath) -split ';' | Where-Object { $_ -ne '' }
Assert-Cond (-not ($entries | Where-Object { $_ -ieq 'C:\JupyterLab' })) 'C:\JupyterLab removed from PATH when UninstallString belonged to our GUID'
Wait-UninstallComplete $expectedDir
'@ | Out-Null
  Assert-DecoyNotRun 'test8b-upgrade-from-jupyterlab-with-uninst'
  Assert-True ([System.IO.File]::ReadAllText('C:\JupyterLab\jlab-user.txt') -eq 'keep-jlab-file') 'C:\JupyterLab user file still untouched'
  Write-Host 'PASS [8]: C:\JupyterLab (v1.8.0 shape + UninstallString decoy) migrated safely'

  # ---------------------------------------------------------------------------
  # 9. Standalone C:\JupyterLab in HKCU PATH preserved on fresh install
  # ---------------------------------------------------------------------------
  Invoke-AsUser -Credential $Cred1 -Label 'test9-standalone-jupyterlab-path-kept' -ScriptBody @'
Clear-AppRegistryAndShortcuts
Set-RawUserPath 'C:\KeepMeInPath;C:\JupyterLab'
$rc = Run-Installer '/S'
Assert-Eq $rc 0 'fresh install with standalone C:\JupyterLab PATH exit code'
$expectedDir = Join-Path $env:LOCALAPPDATA 'Programs\neurodeskapp'
$rawPath = Get-RawUserPath
$entries = $rawPath -split ';' | Where-Object { $_ -ne '' }
Assert-Cond ($entries -contains 'C:\JupyterLab') "Standalone C:\JupyterLab MUST be kept on fresh install, got: $rawPath"
Assert-Cond ($entries -contains $expectedDir) "New install dir missing from PATH: $rawPath"
Wait-UninstallComplete $expectedDir
'@ | Out-Null
  Write-Host 'PASS [9]: Standalone C:\JupyterLab in HKCU PATH preserved on fresh install'

  # ---------------------------------------------------------------------------
  # 10. /D=C:\ScigetApp and /D=C:\JupyterLab redirect to per-user Programs
  # ---------------------------------------------------------------------------
  Invoke-AsUser -Credential $Cred1 -Label 'test10-slash-d-legacy-redirect' -ScriptBody @'
$expectedDir = Join-Path $env:LOCALAPPDATA 'Programs\neurodeskapp'
foreach ($legacy in @('C:\ScigetApp', 'C:\JupyterLab')) {
  Clear-AppRegistryAndShortcuts
  $rc = Run-Installer "/S /D=$legacy"
  Assert-Eq $rc 0 "/D=$legacy exit code"
  Assert-Eq ((Get-ItemProperty -LiteralPath "HKCU:\$InstallRegSubKey").InstallLocation) $expectedDir "/D=$legacy must redirect to $expectedDir"
  Assert-Cond (Test-Path -LiteralPath (Join-Path $expectedDir 'ScigetApp.exe')) "/D=$legacy installed into per-user dir"
  Wait-UninstallComplete $expectedDir
}
'@ | Out-Null
  Assert-DecoyNotRun 'test10-slash-d-legacy-redirect'
  Write-Host 'PASS [10]: /D=C:\ScigetApp and /D=C:\JupyterLab redirected to per-user folder'

  # ---------------------------------------------------------------------------
  # 11. Oversized (> 8192) AND near-limit (~8170) HKCU PATH preserved verbatim
  # ---------------------------------------------------------------------------
  Invoke-AsUser -Credential $Cred1 -Label 'test11-oversized-and-nearlimit-path' -ScriptBody @'
$expectedDir = Join-Path $env:LOCALAPPDATA 'Programs\neurodeskapp'

# 11a: Oversized (~10,000 chars > NSIS_MAX_STRLEN=8192)
Clear-AppRegistryAndShortcuts
$chunks = @('C:\KeepOversizedStart', 'C:\ScigetApp')
$i = 0
while ((($chunks -join ';').Length) -lt 9900) {
  $chunks += ('C:\VeryLongPathSegmentForOverflowTesting_{0:D4}' -f $i)
  $i++
}
$chunks += 'C:\KeepOversizedEnd'
$oversizedPath = $chunks -join ';'
Assert-Cond ($oversizedPath.Length -gt 9900) "Oversized PATH must exceed 8192 chars, got $($oversizedPath.Length)"
Set-RawUserPath $oversizedPath

$rc = Run-Installer '/S'
Assert-Eq $rc 0 'install with oversized PATH exit code'
Assert-Cond (Test-Path -LiteralPath (Join-Path $expectedDir 'ScigetApp.exe')) 'app still installs with oversized PATH'
$afterInstall = Get-RawUserPath
Assert-Eq $afterInstall.Length $oversizedPath.Length 'oversized PATH length unchanged after install'
Assert-Cond ($afterInstall -ceq $oversizedPath) 'oversized PATH must be byte-for-byte identical after install'

Wait-UninstallComplete $expectedDir
$afterUninstall = Get-RawUserPath
Assert-Eq $afterUninstall.Length $oversizedPath.Length 'oversized PATH length unchanged after uninstall'
Assert-Cond ($afterUninstall -ceq $oversizedPath) 'oversized PATH must be byte-for-byte identical after uninstall'

# 11b: Near-limit (~8,170 chars: ReadRegStr succeeds, appending $expectedDir overflows 8192)
Clear-AppRegistryAndShortcuts
$nearChunks = @('C:\KeepNearLimitStart')
$j = 0
while ((($nearChunks -join ';').Length) -lt 8110) {
  $nearChunks += ('C:\NearLimitSegment_{0:D4}' -f $j)
  $j++
}
$padLen = 8170 - (($nearChunks -join ';').Length) - 4
$nearChunks += ('C:\' + ('X' * [Math]::Max(1, $padLen)))
$nearLimitPath = $nearChunks -join ';'
Assert-Cond ($nearLimitPath.Length -ge 8155 -and $nearLimitPath.Length -lt 8190) "Near-limit PATH length unexpected: $($nearLimitPath.Length)"
Assert-Cond (($nearLimitPath.Length + 1 + $expectedDir.Length + 1) -gt 8192) 'Near-limit PATH + INSTDIR must exceed 8192'
Set-RawUserPath $nearLimitPath

$rc2 = Run-Installer '/S'
Assert-Eq $rc2 0 'install with near-limit PATH exit code'
$afterNear = Get-RawUserPath
Assert-Eq $afterNear.Length $nearLimitPath.Length 'near-limit PATH length unchanged after install'
Assert-Cond ($afterNear -ceq $nearLimitPath) 'near-limit PATH must be byte-for-byte identical after install'

Wait-UninstallComplete $expectedDir
$afterNearUninstall = Get-RawUserPath
Assert-Eq $afterNearUninstall.Length $nearLimitPath.Length 'near-limit PATH length unchanged after uninstall'
Assert-Cond ($afterNearUninstall -ceq $nearLimitPath) 'near-limit PATH must be byte-for-byte identical after uninstall'
Set-RawUserPath 'C:\KeepMeInPath'
'@ | Out-Null
  Assert-DecoyNotRun 'test11-oversized-and-nearlimit-path'
  Write-Host 'PASS [11]: Oversized (>8192) and near-limit (~8170) HKCU PATH preserved byte-for-byte'

  # ---------------------------------------------------------------------------
  # 12. Read-back abort when legacy UninstallString cannot be deleted
  # ---------------------------------------------------------------------------
  Invoke-AsUser -Credential $Cred1 -Label 'test12-abort-when-uninstallstring-locked' -ScriptBody @'
Clear-AppRegistryAndShortcuts
$legacyUninstCmd = '"C:\ScigetApp\Uninstall ScigetApp.exe" /currentuser'
New-Item -Path "HKCU:\$UninstallRegSubKey" -Force | Out-Null
Set-ItemProperty -LiteralPath "HKCU:\$UninstallRegSubKey" -Name 'UninstallString' -Value $legacyUninstCmd

$regPath = "HKCU:\$UninstallRegSubKey"
$aclRights = [System.Security.AccessControl.RegistryRights]::ReadPermissions -bor [System.Security.AccessControl.RegistryRights]::ChangePermissions
$currentSid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
$denyRule = New-Object System.Security.AccessControl.RegistryAccessRule(
  $currentSid,
  [System.Security.AccessControl.RegistryRights]::SetValue,
  [System.Security.AccessControl.InheritanceFlags]::None,
  [System.Security.AccessControl.PropagationFlags]::None,
  [System.Security.AccessControl.AccessControlType]::Deny
)

# Use .NET RegistryKey directly: Windows PowerShell 5.1 Get-Acl/Set-Acl
# fails with ItemNotFoundException on -LiteralPath with HKCU:\ registry paths.
$regKey = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey(
  $UninstallRegSubKey,
  [Microsoft.Win32.RegistryKeyPermissionCheck]::ReadWriteSubTree,
  $aclRights
)
if ($null -eq $regKey) {
  throw "Failed to open HKCU\$UninstallRegSubKey to apply Deny ACL"
}
try {
  $acl = $regKey.GetAccessControl([System.Security.AccessControl.AccessControlSections]::Access)
  $acl.AddAccessRule($denyRule)
  $regKey.SetAccessControl($acl)
} finally {
  $regKey.Close()
}

try {
  $rc = Run-Installer '/S'
  Assert-Eq $rc 2 'Installer MUST abort with exit code 2 when legacy UninstallString cannot be deleted'
  $expectedDir = Join-Path $env:LOCALAPPDATA 'Programs\neurodeskapp'
  Assert-Cond (-not (Test-Path -LiteralPath (Join-Path $expectedDir 'ScigetApp.exe'))) 'Installer must not extract files after aborting'
  Assert-Eq ((Get-ItemProperty -LiteralPath $regPath).UninstallString) $legacyUninstCmd 'Locked UninstallString should remain intact after abort'
  Assert-Cond (-not (Test-Path -LiteralPath "HKCU:\$InstallRegSubKey")) 'Installer must not write InstallLocation after aborting'
} finally {
  $cleanKey = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey(
    $UninstallRegSubKey,
    [Microsoft.Win32.RegistryKeyPermissionCheck]::ReadWriteSubTree,
    $aclRights
  )
  if ($null -ne $cleanKey) {
    try {
      $aclClean = $cleanKey.GetAccessControl([System.Security.AccessControl.AccessControlSections]::Access)
      [void]$aclClean.RemoveAccessRule($denyRule)
      $cleanKey.SetAccessControl($aclClean)
    } finally {
      $cleanKey.Close()
    }
  }
  Clear-AppRegistryAndShortcuts
}
'@ | Out-Null
  Assert-DecoyNotRun 'test12-abort-when-uninstallstring-locked'
  Write-Host 'PASS [12]: Installer aborted with exit code 2 and skipped decoy when UninstallString was locked'

  # ---------------------------------------------------------------------------
  # 13. Similar folder names:
  #     13a: Non-space (C:\ScigetApp2, C:\NeurodeskAppBackup, C:\JupyterLab2) NOT redirected
  #     13b: Space-separated (C:\JupyterLab Desktop, C:\ScigetApp Beta) redirect safely
  #          without running decoy or deleting user files (approved wininstall.nsh behavior)
  # ---------------------------------------------------------------------------
  foreach ($nonLegacy in @('C:\ScigetApp2', 'C:\NeurodeskAppBackup', 'C:\JupyterLab2')) {
    Reset-Directory $nonLegacy
    New-Item -ItemType Directory -Path $nonLegacy -Force | Out-Null
    Invoke-IcaclsChecked -Arguments @($nonLegacy, '/grant', "${User1}:(OI)(CI)F") -Context "grant u1 F on $nonLegacy" | Out-Null
  }

  Invoke-AsUser -Credential $Cred1 -Label 'test13a-similar-nonspace-not-redirected' -ScriptBody @'
$defaultDir = Join-Path $env:LOCALAPPDATA 'Programs\neurodeskapp'
foreach ($dir in @('C:\ScigetApp2', 'C:\NeurodeskAppBackup', 'C:\JupyterLab2')) {
  Clear-AppRegistryAndShortcuts
  New-Item -Path "HKCU:\$InstallRegSubKey" -Force | Out-Null
  Set-ItemProperty -LiteralPath "HKCU:\$InstallRegSubKey" -Name 'InstallLocation' -Value $dir

  # Non-legacy Open With handler pointing to similar-named dir must NOT be deleted or modified.
  $appSubKey = 'Software\Classes\Applications\ScigetApp.exe\shell\open\command'
  $appKey = "HKCU:\$appSubKey"
  $expectedAppCmd = "`"$dir\ScigetApp.exe`" `"%1`""
  New-Item -Path $appKey -Force | Out-Null
  Set-ItemProperty -LiteralPath $appKey -Name '(default)' -Value $expectedAppCmd

  $rc = Run-Installer '/S'
  Assert-Eq $rc 0 "install for non-legacy similar dir $dir exit code"
  Assert-Eq ((Get-ItemProperty -LiteralPath "HKCU:\$InstallRegSubKey").InstallLocation) $dir "$dir MUST NOT be redirected"
  Assert-Cond (Test-Path -LiteralPath (Join-Path $dir 'ScigetApp.exe')) "ScigetApp.exe should be in $dir"
  Assert-Cond (-not (Test-Path -LiteralPath (Join-Path $defaultDir 'ScigetApp.exe'))) "Should NOT redirect $dir to $defaultDir"
  Assert-Cond (Test-Path -LiteralPath $appKey) "Non-legacy Applications\ScigetApp.exe handler for $dir must be kept"
  Assert-Eq (Get-RegDefault $appSubKey) $expectedAppCmd "Non-legacy Applications\ScigetApp.exe command for $dir must stay unchanged"

  Wait-UninstallComplete $dir
}
'@ | Out-Null
  Write-Host 'PASS [13a]: C:\ScigetApp2, C:\NeurodeskAppBackup, and C:\JupyterLab2 were NOT redirected'

  foreach ($spaceDir in @('C:\JupyterLab Desktop', 'C:\ScigetApp Beta')) {
    Reset-Directory $spaceDir
    New-Item -ItemType Directory -Path $spaceDir -Force | Out-Null
    [System.IO.File]::WriteAllText((Join-Path $spaceDir 'marker.txt'), "keep-$spaceDir")
    Copy-Item -LiteralPath $DecoyExe -Destination (Join-Path $spaceDir 'Uninstall ScigetApp.exe') -Force
    Copy-Item -LiteralPath $DecoyExe -Destination (Join-Path $spaceDir 'Uninstall NeurodeskApp.exe') -Force
    Invoke-IcaclsChecked -Arguments @($spaceDir, '/grant', 'BUILTIN\Users:(OI)(CI)RX') -Context "grant Users RX on $spaceDir" | Out-Null
  }

  Invoke-AsUser -Credential $Cred1 -Label 'test13b-similar-space-safe-redirect' -ScriptBody @'
$defaultDir = Join-Path $env:LOCALAPPDATA 'Programs\neurodeskapp'
foreach ($pair in @(
  @{ Dir = 'C:\JupyterLab Desktop'; Uninst = 'Uninstall NeurodeskApp.exe' },
  @{ Dir = 'C:\ScigetApp Beta';     Uninst = 'Uninstall ScigetApp.exe' }
)) {
  $dir = $pair.Dir
  $uninstExe = Join-Path $dir $pair.Uninst
  Clear-AppRegistryAndShortcuts
  New-Item -Path "HKCU:\$InstallRegSubKey" -Force | Out-Null
  Set-ItemProperty -LiteralPath "HKCU:\$InstallRegSubKey" -Name 'InstallLocation' -Value $dir
  New-Item -Path "HKCU:\$UninstallRegSubKey" -Force | Out-Null
  Set-ItemProperty -LiteralPath "HKCU:\$UninstallRegSubKey" -Name 'UninstallString' -Value "`"$uninstExe`" /currentuser"

  $rc = Run-Installer '/S'
  Assert-Eq $rc 0 "install for space-named dir $dir exit code"
  Assert-Eq ((Get-ItemProperty -LiteralPath "HKCU:\$InstallRegSubKey").InstallLocation) $defaultDir "$dir redirects to per-user dir (approved behavior)"
  Assert-Cond (Test-Path -LiteralPath (Join-Path $defaultDir 'ScigetApp.exe')) "Installed into $defaultDir"
  Assert-Cond (-not (Test-Path -LiteralPath (Join-Path $dir 'ScigetApp.exe'))) "Must NOT install into $dir"
  Wait-UninstallComplete $defaultDir
}
'@ | Out-Null
  Assert-DecoyNotRun 'test13b-similar-space-safe-redirect'
  foreach ($spaceDir in @('C:\JupyterLab Desktop', 'C:\ScigetApp Beta')) {
    $marker = Join-Path $spaceDir 'marker.txt'
    Assert-True ((Test-Path -LiteralPath $marker) -and ([System.IO.File]::ReadAllText($marker) -eq "keep-$spaceDir")) "Marker in '$spaceDir' must remain untouched"
  }
  Write-Host 'PASS [13b]: C:\JupyterLab Desktop and C:\ScigetApp Beta redirected safely with decoy skipped and marker files intact'

  # ---------------------------------------------------------------------------
  # 14. Special characters: user with space + accent, /D= with space & ! accent,
  #     and real scigetapp.cmd CWD-hijack resistance (normal + cmd /e:off)
  # ---------------------------------------------------------------------------
  Invoke-AsUser -Credential $CredAccent -Label 'test14a-user-space-accent' -ScriptBody @'
Clear-AppRegistryAndShortcuts
$expectedDir = Join-Path $env:LOCALAPPDATA 'Programs\neurodeskapp'
Assert-Cond ($expectedDir.Contains(' ') -and $expectedDir.Contains([string]$AccentE)) "Expected space and accent in $expectedDir"
$rc = Run-Installer '/S'
Assert-Eq $rc 0 'install for accented space user exit code'
Assert-Cond (Test-Path -LiteralPath (Join-Path $expectedDir 'ScigetApp.exe')) 'ScigetApp.exe installed for accented space user'
Assert-Cond (Test-Path -LiteralPath (Join-Path $expectedDir 'scigetapp.cmd')) 'scigetapp.cmd installed for accented space user'
$entries = (Get-RawUserPath) -split ';' | Where-Object { $_ -ne '' }
Assert-Cond ($entries -contains $expectedDir) "Accented user dir missing from PATH: $(Get-RawUserPath)"
$deskLnk = Join-Path ([Environment]::GetFolderPath('Desktop')) 'Sciget App.lnk'
Assert-Eq (Get-ShortcutTarget $deskLnk) (Join-Path $expectedDir 'ScigetApp.exe') 'Desktop shortcut for accented space user'
Wait-UninstallComplete $expectedDir
'@ | Out-Null
  Write-Host 'PASS [14a]: Install, PATH, shortcut, and uninstall succeeded for username with space and accent'

  Invoke-AsUser -Credential $Cred1 -Label 'test14b-special-chars-path-and-scigetapp-cmd' -ScriptBody @'
Clear-AppRegistryAndShortcuts
$specialBase = Join-Path $env:LOCALAPPDATA ("Programs\A & B! " + $AccentE)
$specialDir = Join-Path $specialBase 'neurodeskapp'
New-Item -ItemType Directory -Path $specialBase -Force | Out-Null

$rc = Run-Installer "/S /D=$specialDir"
Assert-Eq $rc 0 'install into path with space, &, !, accent exit code'
Assert-Cond (Test-Path -LiteralPath (Join-Path $specialDir 'ScigetApp.exe')) 'ScigetApp.exe in special-char dir'
Assert-Cond (Test-Path -LiteralPath (Join-Path $specialDir 'scigetapp.cmd')) 'scigetapp.cmd in special-char dir'
$entries = (Get-RawUserPath) -split ';' | Where-Object { $_ -ne '' }
Assert-Cond ($entries -contains $specialDir) "Special-char dir missing from PATH: $(Get-RawUserPath)"

# Test REAL installed scigetapp.cmd in an isolated copy with space, &, !, accent
# while current working directory contains a decoy ScigetApp.exe!
$cmdTempBase = Join-Path $env:LOCALAPPDATA 'Temp'
$cmdSandbox = Join-Path $cmdTempBase ("sciget-cmd-test\A & B! " + $AccentE)
$untrustedCwd = Join-Path $cmdTempBase 'sciget-untrusted-cwd'
$stubOut = Join-Path $cmdTempBase 'sciget-stub-out.txt'
New-Item -ItemType Directory -Path $cmdSandbox -Force | Out-Null
New-Item -ItemType Directory -Path $untrustedCwd -Force | Out-Null
Copy-Item -LiteralPath (Join-Path $specialDir 'scigetapp.cmd') -Destination (Join-Path $cmdSandbox 'scigetapp.cmd') -Force
Copy-Item -LiteralPath $StubAppExe -Destination (Join-Path $cmdSandbox 'ScigetApp.exe') -Force
Copy-Item -LiteralPath $DecoyExe -Destination (Join-Path $untrustedCwd 'ScigetApp.exe') -Force

$env:SCIGET_STUB_OUT = $stubOut
$cmdBat = Join-Path $cmdSandbox 'scigetapp.cmd'
$q = '"'
$cmdLine = "${q}${q}${cmdBat}${q} ${q}arg with space${q} ${q}arg!bang${q}${q}"
$cmdExe = Join-Path $env:WINDIR 'System32\cmd.exe'

foreach ($mode in @(
  @{ Name = 'default-cmd'; Args = "/d /c $cmdLine" },
  @{ Name = 'cmd-e-off';   Args = "/e:off /d /c $cmdLine" }
)) {
  if (Test-Path -LiteralPath $stubOut) { Remove-Item -LiteralPath $stubOut -Force }
  $p = Start-Process -FilePath $cmdExe -ArgumentList $mode.Args -WorkingDirectory $untrustedCwd -WindowStyle Hidden -Wait -PassThru
  Assert-Eq $p.ExitCode 0 "scigetapp.cmd ($($mode.Name)) exit code"
  Assert-Cond (Test-Path -LiteralPath $stubOut) "stub-app output missing for $($mode.Name)"
  $outText = [System.IO.File]::ReadAllText($stubOut)
  $expectedStubExe = Join-Path $cmdSandbox 'ScigetApp.exe'
  Assert-Cond ($outText.Contains("EXE=$expectedStubExe")) "scigetapp.cmd ($($mode.Name)) ran wrong exe: $outText"
  Assert-Cond ($outText.Contains('ARGS=arg with space|arg!bang')) "scigetapp.cmd ($($mode.Name)) mangled args: $outText"
}

Wait-UninstallComplete $specialDir
$afterSpecialPath = Get-RawUserPath
$afterSpecialEntries = if ($null -eq $afterSpecialPath) { @() } else { $afterSpecialPath -split ';' | Where-Object { $_ -ne '' } }
Assert-Cond (-not ($afterSpecialEntries | Where-Object { $_ -ieq $specialDir })) "Special-char dir must be removed from PATH on uninstall: $afterSpecialPath"
Remove-Item -LiteralPath $specialBase -Recurse -Force -ErrorAction SilentlyContinue
Remove-Item -LiteralPath (Join-Path $cmdTempBase 'sciget-cmd-test') -Recurse -Force -ErrorAction SilentlyContinue
Remove-Item -LiteralPath $untrustedCwd -Recurse -Force -ErrorAction SilentlyContinue
Remove-Item -LiteralPath $stubOut -Force -ErrorAction SilentlyContinue
'@ | Out-Null
  Assert-DecoyNotRun 'test14b-special-chars-path-and-scigetapp-cmd'
  Write-Host 'PASS [14b]: Special-char install/uninstall (space, &, !, accent) and scigetapp.cmd CWD-hijack checks passed'

  Assert-DecoyNotRun 'final-check'
  Write-Host ''
  Write-Host 'ALL REAL-WINDOWS INSTALLER VERIFICATION CHECKS PASSED (14/14 groups).'
  $script:AllPassed = $true
} finally {
  Write-Host 'Cleaning up temporary test users and directories...'
  foreach ($u in $CreatedUsers) {
    try {
      if (Test-Path -LiteralPath $GrantRightExe) {
        & $GrantRightExe remove $u.Sid 'SeInteractiveLogonRight' | Out-Null
      }
    } catch {}
    try {
      # Delete only the profile bound to the newly created SID (never guess C:\Users\<name>).
      $profileObj = Get-CimInstance -ClassName Win32_UserProfile -Filter ("SID = '" + $u.Sid + "'") -ErrorAction SilentlyContinue
      if ($profileObj) {
        Remove-CimInstance -InputObject $profileObj -ErrorAction SilentlyContinue
      }
    } catch {}
    try { Remove-LocalUser -Name $u.Name -ErrorAction SilentlyContinue } catch {}
  }
  foreach ($d in @($TestRoot) + $LegacyDirsToClean) {
    try { Reset-Directory $d } catch {}
  }
  if ($script:AllPassed) {
    $global:LASTEXITCODE = 0
  }
}
