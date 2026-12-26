import * as childProcess from 'child_process';
import * as crypto from 'crypto';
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
      expect.arrayContaining(['lint', 'package-info', 'check-release'])
    );
    expect(publishJob.permissions).toEqual({ contents: 'read' });
    const releaseUploadInPublish = (publishJob.steps || []).filter(
      step =>
        (step.uses || '').includes('upload-release-action') ||
        (step.uses || '').includes('attest-build-provenance')
    );
    expect(releaseUploadInPublish).toEqual([]);
  });

  it('pins every external action in publish.yml to a 40-char commit SHA', () => {
    for (const job of Object.values(workflow.jobs)) {
      for (const step of job.steps || []) {
        if (!step.uses || step.uses.startsWith('./')) {
          continue;
        }
        expect(step.uses).toMatch(/^[^@]+@[0-9a-f]{40}$/);
      }
    }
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
    expect(uploadJob.permissions).toEqual({
      contents: 'write',
      'id-token': 'write',
      attestations: 'write'
    });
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

    const attestStep = (uploadJob.steps || []).find(s =>
      (s.uses || '').startsWith('actions/attest-build-provenance@')
    );
    expect(attestStep).toBeDefined();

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
      'ScigetApp-macOS-arm64.zip',
      'ScigetApp-Setup-Windows.exe',
      'latest.yml',
      'SHA256SUMS-linux-64-x64.txt',
      'SHA256SUMS-linux-arm64-arm64.txt',
      'SHA256SUMS-mac-x64.txt',
      'SHA256SUMS-mac-arm64.txt',
      'SHA256SUMS-win-x64.txt'
    ]);
  });

  it('verifies SHA256SUMS staging step accepts valid hashes and rejects tampered binaries', () => {
    if (process.platform === 'win32') {
      return;
    }
    const uploadJob = workflow.jobs['upload-release-assets'];
    const verifyStep = (uploadJob.steps || []).find(s =>
      (s.name || '').includes('Verify checksums and stage release assets')
    );
    expect(verifyStep?.run).toBeTruthy();

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sciget-rel-sum-'));
    try {
      const groups: Record<string, Record<string, string>> = {
        'linux-64-x64': {
          'ScigetApp.deb':
            'release-dist/ScigetApp-debian-installer-x64/ScigetApp.deb',
          'ScigetApp.rpm':
            'release-dist/ScigetApp-fedora-installer-x64/ScigetApp.rpm'
        },
        'linux-arm64-arm64': {
          'ScigetApp.deb':
            'release-dist/ScigetApp-debian-installer-arm64/ScigetApp.deb',
          'ScigetApp.rpm':
            'release-dist/ScigetApp-fedora-installer-arm64/ScigetApp.rpm'
        },
        'mac-x64': {
          'ScigetApp-x64.dmg':
            'release-dist/ScigetApp-mac-installer-x64/ScigetApp-x64.dmg',
          'ScigetApp-x64.zip':
            'release-dist/ScigetApp-mac-app-x64/ScigetApp-x64.zip'
        },
        'mac-arm64': {
          'ScigetApp-arm64.dmg':
            'release-dist/ScigetApp-mac-installer-arm64/ScigetApp-arm64.dmg',
          'ScigetApp-arm64.zip':
            'release-dist/ScigetApp-mac-app-arm64/ScigetApp-arm64.zip'
        },
        'win-x64': {
          'ScigetApp-Setup.exe':
            'release-dist/ScigetApp-windows-installer/ScigetApp-Setup.exe'
        }
      };

      const latestYml = path.join(
        tmpDir,
        'release-dist/ScigetApp-windows-latest-yml/latest.yml'
      );
      fs.mkdirSync(path.dirname(latestYml), { recursive: true });
      fs.writeFileSync(latestYml, 'version: 2.3.3\n');

      for (const [group, entries] of Object.entries(groups)) {
        const lines: string[] = [];
        for (const [name, relPath] of Object.entries(entries)) {
          const full = path.join(tmpDir, relPath);
          fs.mkdirSync(path.dirname(full), { recursive: true });
          const payload = Buffer.from(`payload:${group}:${name}`);
          fs.writeFileSync(full, payload);
          const digest = crypto
            .createHash('sha256')
            .update(payload)
            .digest('hex');
          lines.push(`${digest}  ${name}`);
        }
        const sumPath = path.join(
          tmpDir,
          `release-dist/ScigetApp-checksums-${group}/SHA256SUMS-${group}.txt`
        );
        fs.mkdirSync(path.dirname(sumPath), { recursive: true });
        fs.writeFileSync(sumPath, lines.join('\n') + '\n');
      }

      const ok = childProcess.spawnSync('bash', ['-euo', 'pipefail'], {
        cwd: tmpDir,
        input: verifyStep!.run!,
        encoding: 'utf8'
      });
      expect(ok.status).toBe(0);
      expect(
        fs.existsSync(
          path.join(tmpDir, 'release-assets/ScigetApp-Setup-Windows.exe')
        )
      ).toBe(true);

      // Tamper with Windows binary: checksum verification MUST fail.
      fs.writeFileSync(
        path.join(
          tmpDir,
          'release-dist/ScigetApp-windows-installer/ScigetApp-Setup.exe'
        ),
        'tampered-bytes'
      );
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
