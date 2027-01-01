import * as childProcess from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as yaml from 'js-yaml';

const rootDir = path.resolve(__dirname, '../../..');
const publishPath = path.join(rootDir, '.github/workflows/publish.yml');
const ps1Path = path.join(rootDir, 'scripts/test-windows-installer.ps1');

interface IWorkflowStep {
  name?: string;
  id?: string;
  if?: string;
  uses?: string;
  shell?: string;
  run?: string;
  env?: Record<string, string | boolean>;
  with?: Record<string, string | boolean>;
}

interface IWorkflowJob {
  name?: string;
  needs?: string | string[];
  if?: string;
  'runs-on'?: string;
  'timeout-minutes'?: number;
  permissions?: Record<string, string>;
  outputs?: Record<string, string>;
  steps?: IWorkflowStep[];
  uses?: string;
}

interface IWorkflowDoc {
  permissions?: Record<string, string>;
  jobs: Record<string, IWorkflowJob>;
}

function asNeedsList(needs?: string | string[]): string[] {
  if (!needs) {
    return [];
  }
  return Array.isArray(needs) ? needs : [needs];
}

describe('Publish workflow Windows installer release gate', () => {
  const publishRaw = fs.readFileSync(publishPath, 'utf8');
  const workflow = yaml.load(publishRaw) as IWorkflowDoc;

  it('keeps workflow, package-info, and publish read-only, isolates check-release without checkout, and never uploads inside publish', () => {
    expect(workflow.permissions).toEqual({ contents: 'read' });

    const pkgInfo = workflow.jobs['package-info'];
    expect(pkgInfo).toBeDefined();
    expect(pkgInfo.permissions).toEqual({ contents: 'read' });
    expect(pkgInfo.outputs?.version).toBeTruthy();
    const psParseStep = (pkgInfo.steps || []).find(
      s => s.shell === 'pwsh' && (s.run || '').includes('Parser]::ParseFile')
    );
    expect(psParseStep).toBeDefined();

    const checkRelease = workflow.jobs['check-release'];
    expect(checkRelease).toBeDefined();
    expect(asNeedsList(checkRelease.needs)).toContain('package-info');
    // Required so GitHub listReleases includes draft releases; no checkout or repo code runs here.
    expect(checkRelease.permissions).toEqual({ contents: 'write' });
    expect(checkRelease.outputs?.release_exists).toBeTruthy();
    const checkReleaseCheckout = (checkRelease.steps || []).filter(s =>
      (s.uses || '').includes('checkout')
    );
    expect(checkReleaseCheckout).toEqual([]);
    const checkReleaseRun = (checkRelease.steps || []).filter(s =>
      Boolean(s.run)
    );
    expect(checkReleaseRun).toEqual([]);

    const publishJob = workflow.jobs.publish;
    expect(publishJob).toBeDefined();
    expect(asNeedsList(publishJob.needs)).toEqual(
      expect.arrayContaining(['package-info', 'check-release'])
    );
    expect(publishJob.permissions).toEqual({ contents: 'read' });
    const releaseUploadInPublish = (publishJob.steps || []).filter(step =>
      (step.uses || '').includes('upload-release-action')
    );
    expect(releaseUploadInPublish).toEqual([]);
  });

  it('runs windows-installer-test on windows-latest even on untagged release branches', () => {
    const winTest = workflow.jobs['windows-installer-test'];
    expect(winTest).toBeDefined();
    expect(winTest['runs-on']).toBe('windows-latest');
    expect(winTest['timeout-minutes']).toBeGreaterThanOrEqual(45);
    expect(winTest.permissions).toEqual({ contents: 'read' });
    expect(asNeedsList(winTest.needs)).toContain('publish');
    expect(winTest.if).toContain("needs.publish.result == 'success'");
    // Must run on untagged release branches too (must not gate on release_exists).
    expect(winTest.if || '').not.toContain('release_exists');

    const steps = winTest.steps || [];
    const dlStep = steps.find(
      s =>
        (s.uses || '').startsWith('actions/download-artifact@') &&
        s.with?.name === 'ScigetApp-windows-installer'
    );
    expect(dlStep).toBeDefined();

    const runStep = steps.find(s =>
      (s.run || '').includes('scripts/test-windows-installer.ps1')
    );
    expect(runStep).toBeDefined();
    expect(runStep?.shell).toBe('powershell');
    expect(runStep?.run).toContain('ScigetApp-Setup.exe');
  });

  it('blocks upload-release-assets whenever windows-installer-test fails, is cancelled, or is skipped', () => {
    const uploadJob = workflow.jobs['upload-release-assets'];
    expect(uploadJob).toBeDefined();
    expect(uploadJob.permissions?.contents).toBe('write');
    expect(asNeedsList(uploadJob.needs)).toEqual(
      expect.arrayContaining([
        'package-info',
        'check-release',
        'publish',
        'windows-installer-test'
      ])
    );

    const cond = (uploadJob.if || '').replace(/\s+/g, ' ').trim();
    expect(cond).toBe(
      "github.event_name != 'pull_request' && " +
        "needs.package-info.result == 'success' && " +
        "needs.check-release.result == 'success' && " +
        "needs.check-release.outputs.release_exists == 'true' && " +
        "needs.publish.result == 'success' && " +
        "needs.windows-installer-test.result == 'success'"
    );

    const uploadedAssetNames = (uploadJob.steps || [])
      .filter(s => (s.uses || '').includes('upload-release-action'))
      .map(s => String(s.with?.asset_name || ''));

    expect(uploadedAssetNames).toEqual([
      'ScigetApp-Setup-Debian-x64.deb',
      'ScigetApp-Setup-Fedora-x64.rpm',
      'ScigetApp-Setup-Debian-arm64.deb',
      'ScigetApp-Setup-Fedora-arm64.rpm',
      'ScigetApp-Setup-macOS-x64.dmg',
      'ScigetApp-Setup-macOS-arm64.dmg',
      'ScigetApp-macOS-x64.zip',
      'ScigetApp-macOS-x64.zip.blockmap',
      'ScigetApp-macOS-arm64.zip',
      'ScigetApp-macOS-arm64.zip.blockmap',
      'latest-mac.yml',
      'ScigetApp-Setup-Windows.exe',
      'ScigetApp-Setup-Windows.exe.blockmap',
      'latest.yml'
    ]);
  });

  it('passes bash -n on every bash step in publish.yml', () => {
    if (process.platform === 'win32') {
      return;
    }
    for (const [jobName, job] of Object.entries(workflow.jobs)) {
      for (const step of job.steps || []) {
        if (!step.run || (step.shell && !step.shell.startsWith('bash'))) {
          continue;
        }
        const script = step.run.replace(/\$\{\{[\s\S]*?\}\}/g, 'expression');
        const res = childProcess.spawnSync('bash', ['-n'], {
          input: script,
          encoding: 'utf8'
        });
        expect({ job: jobName, step: step.name, status: res.status }).toEqual({
          job: jobName,
          step: step.name,
          status: 0
        });
      }
    }
  });

  it('verifies release artifact presence check rejects missing files and accepts complete set', () => {
    if (process.platform === 'win32') {
      return;
    }
    const uploadJob = workflow.jobs['upload-release-assets'];
    const verifyStep = (uploadJob.steps || []).find(s =>
      (s.name || '').includes('Verify all release artifacts')
    );
    expect(verifyStep?.run).toBeTruthy();

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sciget-rel-check-'));
    try {
      const files = [
        'release-dist/ScigetApp-debian-installer-x64/ScigetApp.deb',
        'release-dist/ScigetApp-fedora-installer-x64/ScigetApp.rpm',
        'release-dist/ScigetApp-debian-installer-arm64/ScigetApp.deb',
        'release-dist/ScigetApp-fedora-installer-arm64/ScigetApp.rpm',
        'release-dist/ScigetApp-mac-installer-x64/ScigetApp-x64.dmg',
        'release-dist/ScigetApp-mac-installer-arm64/ScigetApp-arm64.dmg',
        'release-dist/ScigetApp-mac-app-x64/ScigetApp-x64.zip',
        'release-dist/ScigetApp-mac-app-x64-blockmap/ScigetApp-x64.zip.blockmap',
        'release-dist/ScigetApp-mac-app-arm64/ScigetApp-arm64.zip',
        'release-dist/ScigetApp-mac-app-arm64-blockmap/ScigetApp-arm64.zip.blockmap',
        'release-dist/ScigetApp-mac-latest-yml/latest-mac.release.yml',
        'release-dist/ScigetApp-windows-installer/ScigetApp-Setup.exe',
        'release-dist/ScigetApp-windows-blockmap/ScigetApp-Setup.exe.blockmap',
        'release-dist/ScigetApp-windows-latest-yml/latest.release.yml'
      ];
      for (const rel of files) {
        const full = path.join(tmpDir, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, 'sample-payload');
      }

      const ok = childProcess.spawnSync('bash', ['-euo', 'pipefail'], {
        cwd: tmpDir,
        input: verifyStep!.run!,
        encoding: 'utf8'
      });
      expect(ok.status).toBe(0);

      fs.unlinkSync(path.join(tmpDir, files[files.length - 1]));
      const fail = childProcess.spawnSync('bash', ['-euo', 'pipefail'], {
        cwd: tmpDir,
        input: verifyStep!.run!,
        encoding: 'utf8'
      });
      expect(fail.status).not.toBe(0);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('gates SignPath Windows code signing to release builds and regenerates metadata before artifact upload', () => {
    const steps = workflow.jobs.publish.steps || [];
    const signIndex = steps.findIndex(s =>
      (s.uses || '').startsWith(
        'signpath/github-action-submit-signing-request@'
      )
    );
    const verifySignedIndex = steps.findIndex(s =>
      (s.run || '').includes('scripts/finalize-signed-windows-release.js')
    );
    const uploadWinIndex = steps.findIndex(
      s =>
        (s.uses || '').startsWith('actions/upload-artifact@') &&
        s.with?.name === 'ScigetApp-windows-installer'
    );

    expect(signIndex).toBeGreaterThan(-1);
    expect(verifySignedIndex).toBeGreaterThan(signIndex);
    expect(uploadWinIndex).toBeGreaterThan(verifySignedIndex);

    const signStep = steps[signIndex];
    expect(signStep.if).toContain("github.event_name != 'pull_request'");
    expect(signStep.if).toContain(
      "needs.check-release.outputs.release_exists == 'true'"
    );
    expect(signStep.if).toContain(
      "steps.signpath-config.outputs.enabled == 'true'"
    );
    expect(signStep.with?.['wait-for-completion']).toBe(true);

    const verifySignedStep = steps[verifySignedIndex];
    expect(verifySignedStep.shell).toBe('powershell');
    expect(verifySignedStep.run).toContain('Get-AuthenticodeSignature');
    expect(verifySignedStep.run).toContain('--verify-signer-only');
    expect(verifySignedStep.run).toContain('$env:SIGNER_SUBJECT');
    expect(verifySignedStep.run).toContain('$env:EXPECTED_PUBLISHER');
    expect(verifySignedStep.run).not.toContain('.Contains(');
    expect(verifySignedStep.run).toContain('ScigetApp-Setup-Windows.exe');
  });

  it('builds the Windows installer in PRs with the unsigned release command and never through npx', () => {
    const normalize = (run?: string) =>
      (run || '').replace(/\\\n/g, ' ').replace(/\s+/g, ' ');
    const unsignedCommand =
      'node node_modules/electron-builder/cli.js --win --publish never ' +
      '--config.win.signExecutable=false ' +
      '--config.win.verifyUpdateCodeSignature=false';

    for (const jobName of ['build-pr', 'publish']) {
      const winBuildSteps = (workflow.jobs[jobName].steps || []).filter(
        s =>
          (s.if || '').includes("matrix.cfg.platform == 'win'") &&
          normalize(s.run).includes(unsignedCommand)
      );
      expect({ jobName, count: winBuildSteps.length }).toEqual({
        jobName,
        count: 1
      });
    }

    const signedCommand =
      'node node_modules/electron-builder/cli.js --win --publish never ' +
      '--config.win.signExecutable=false ' +
      '--config.win.verifyUpdateCodeSignature=true ' +
      '--config.win.signtoolOptions.publisherName="$SIGNPATH_PUBLISHER_NAME"';
    expect(
      (workflow.jobs.publish.steps || []).filter(s =>
        normalize(s.run).includes(signedCommand)
      )
    ).toHaveLength(1);

    // npx resolves Yarn v1 .cmd shims against the working directory on Windows.
    for (const job of Object.values(workflow.jobs)) {
      for (const step of job.steps || []) {
        expect(step.run || '').not.toMatch(/\bnpx electron-builder\b/);
      }
    }
  });

  it('scopes Apple CSC_LINK and CSC_KEY_PASSWORD strictly to macOS and disables local Windows signing', () => {
    const steps = workflow.jobs.publish.steps || [];
    const appleSecretKeys = [
      'CSC_LINK',
      'CSC_KEY_PASSWORD',
      'APPLEID',
      'APPLEIDPASS',
      'APPLE_TEAM_ID'
    ];

    const stepsWithAppleSecrets = steps.filter(step =>
      appleSecretKeys.some(key => step.env && key in step.env)
    );
    expect(stepsWithAppleSecrets.length).toBe(1);
    const macReleaseStep = stepsWithAppleSecrets[0];
    expect(macReleaseStep.if).toContain("matrix.cfg.platform == 'mac'");
    expect(macReleaseStep.if).not.toContain("matrix.cfg.platform == 'win'");
    expect(macReleaseStep.env?.CSC_LINK).toBe('${{ secrets.CSC_LINK }}');
    expect(macReleaseStep.env?.CSC_KEY_PASSWORD).toBe(
      '${{ secrets.CSC_KEY_PASSWORD }}'
    );

    const winReleaseStep = steps.find(
      s =>
        (s.if || '').includes("matrix.cfg.platform == 'win'") &&
        (s.run || '').includes('electron-builder/cli.js --win')
    );
    expect(winReleaseStep).toBeDefined();
    expect(winReleaseStep?.env?.CSC_IDENTITY_AUTO_DISCOVERY).toBe(false);
    for (const key of appleSecretKeys) {
      expect(winReleaseStep?.env?.[key]).toBeUndefined();
    }
    expect(winReleaseStep?.run).toContain('--config.win.signExecutable=false');
    expect(winReleaseStep?.run).toContain(
      '--config.win.verifyUpdateCodeSignature=true'
    );
    expect(winReleaseStep?.run).toContain(
      '--config.win.signtoolOptions.publisherName="$SIGNPATH_PUBLISHER_NAME"'
    );
  });
});

describe('Real-Windows installer verification script invariants', () => {
  const rawBytes = fs.readFileSync(ps1Path);
  const ps1 = rawBytes.toString('utf8');

  it('is pure 7-bit ASCII with balanced single-quoted here-strings, no PS double-quoted here-strings, and no unbraced $var: references', () => {
    for (let i = 0; i < rawBytes.length; i++) {
      expect(rawBytes[i]).toBeLessThan(128);
    }
    const lines = ps1.split(/\r?\n/);
    let inHereString = false;
    let hereStringCount = 0;
    const allowedScopes = new Set([
      'env',
      'script',
      'global',
      'local',
      'private',
      'using'
    ]);
    for (const line of lines) {
      if (!inHereString) {
        expect(line.trimEnd().endsWith('@"')).toBe(false);
        if (line.trimEnd().endsWith("@'")) {
          inHereString = true;
          hereStringCount++;
        }
      } else if (line === "'@" || line.startsWith("'@ ")) {
        inHereString = false;
      }
      for (const match of line.matchAll(/\$([A-Za-z_][A-Za-z0-9_]*):/g)) {
        expect(allowedScopes.has(match[1].toLowerCase())).toBe(true);
      }
    }
    expect(inHereString).toBe(false);
    expect(hereStringCount).toBeGreaterThanOrEqual(20);
  });

  it('does not coerce $null to empty string in Set-RawUserPath, enforces CI-only execution, and verifies near-limit PATH after uninstall', () => {
    const fnStart = ps1.indexOf('function Set-RawUserPath');
    const fnEnd = ps1.indexOf('\n}\n', fnStart);
    expect(fnStart).toBeGreaterThan(-1);
    const fnBody = ps1.slice(fnStart, fnEnd);
    expect(fnBody).toContain('param([AllowNull()][object]$Value)');
    expect(fnBody).not.toMatch(/param\([^)]*\[string\]\$Value/);
    expect(ps1).toContain("$env:GITHUB_ACTIONS -ne 'true'");
    expect(ps1).toContain('Win32_UserProfile');
    expect(ps1).not.toContain('AllowCleanPreexisting');
    expect(ps1).toContain('$afterNearUninstall -ceq $nearLimitPath');
    expect(ps1).toContain('$global:LASTEXITCODE = 0');
  });

  it('covers all required Windows installer security, migration, PATH, and edge-case checks', () => {
    for (const required of [
      'cb534ed1-381a-53a0-8209-d2d9f455bef5',
      'SeInteractiveLogonRight',
      'WindowsBuiltInRole]::Administrator',
      'decoy-uninstaller.exe',
      '--self-check',
      'Assert-DecoyNotRun',
      'DisplayVersion',
      'Invoke-IcaclsChecked',
      'BUILTIN\\\\Users|Everyone|Authenticated Users',
      'UnauthorizedAccessException',
      'stale-from-previous-install.txt',
      'KeepShortcuts',
      'C:\\ScigetApp',
      'C:\\NeurodeskApp',
      'C:\\JupyterLab',
      '/S /D=$legacy',
      '8192',
      'RegistryRights]::SetValue',
      'Assert-Eq $rc 2',
      'C:\\ScigetApp2',
      'C:\\NeurodeskAppBackup',
      'C:\\JupyterLab2',
      'C:\\JupyterLab Desktop',
      'C:\\ScigetApp Beta',
      'scigetapp.cmd',
      '/e:off /d /c'
    ]) {
      expect(ps1).toContain(required);
    }
  });
});
