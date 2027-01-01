import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { expandMacro } from 'app-builder-lib/out/util/macroExpander';

const { AppInfo } = require('app-builder-lib/out/appInfo');

interface IWorkflowStep {
  id?: string;
  name?: string;
  if?: string;
  uses?: string;
  shell?: string;
  run?: string;
  env?: Record<string, string | boolean>;
  with?: Record<string, string | boolean>;
}

interface IWorkflowJob {
  needs?: string | string[];
  if?: string;
  'runs-on': string;
  permissions?: Record<string, string>;
  steps: IWorkflowStep[];
}

const root = path.resolve(__dirname, '../../..');
const workflow = yaml.load(
  fs.readFileSync(path.join(root, '.github/workflows/publish.yml'), 'utf8')
) as {
  permissions: Record<string, string>;
  jobs: Record<string, IWorkflowJob>;
};
const { jobs } = workflow;
const publish = jobs.publish;
const winTest = jobs['windows-installer-test'];
const release = jobs['upload-release-assets'];
const uploads = release.steps.filter(s =>
  s.uses?.includes('upload-release-action@')
);
const bashTest = process.platform === 'win32' ? it.skip : it;

function buildArtifact(job: IWorkflowJob, name: string) {
  return job.steps.find(
    s => s.uses?.startsWith('actions/upload-artifact@') && s.with?.name === name
  )!;
}

function requirements(step: IWorkflowStep | IWorkflowJob) {
  return step
    .if!.split(/\s*&&\s*/)
    .map(part => part.trim())
    .sort();
}

describe('Windows installer release gate', () => {
  it('keeps build and installer code out of jobs with write access', () => {
    expect(workflow.permissions).toEqual({ contents: 'read' });
    for (const [name, job] of Object.entries(jobs)) {
      if (job.permissions?.contents === 'write') {
        expect([
          'check-release',
          'upload-release-assets',
          'verify-release-manifests'
        ]).toContain(name);
        expect(job.steps.filter(s => s.uses?.includes('checkout'))).toEqual([]);
      }
    }
    const check = jobs['check-release'];
    expect(check.permissions).toEqual({ contents: 'write' });
    expect(check.steps.map(s => s.uses)).toEqual([
      expect.stringMatching(/^actions\/github-script@/)
    ]);
    expect(
      publish.steps.filter(s => s.uses?.includes('upload-release-action'))
    ).toEqual([]);
  });

  it('runs the native Windows suite against the installer produced by either build', () => {
    expect(winTest['runs-on']).toBe('windows-latest');
    expect(winTest.needs).toEqual(
      expect.arrayContaining(['build-pr', 'publish'])
    );
    expect(requirements(winTest)).toEqual(
      [
        'always()',
        '!cancelled()',
        "(needs.build-pr.result == 'success' || needs.publish.result == 'success')"
      ].sort()
    );
    const download = winTest.steps.find(s =>
      s.uses?.startsWith('actions/download-artifact@')
    )!;
    const run = winTest.steps.find(s =>
      s.run?.includes('scripts/test-windows-installer.ps1')
    )!;
    expect(run.shell).toBe('powershell');
    expect(winTest.steps.indexOf(download)).toBeLessThan(
      winTest.steps.indexOf(run)
    );
    for (const job of [jobs['build-pr'], publish]) {
      const file = buildArtifact(job, String(download.with!.name));
      expect(requirements(file)).toEqual(["matrix.cfg.platform == 'win'"]);
      const installer = path.win32.join(
        String(download.with!.path),
        path.posix.basename(String(file.with!.path).trim())
      );
      expect(run.run).toContain(`'${installer}'`);
    }
  });

  it('requires successful installer verification and an existing release before uploading', () => {
    const gates = [
      'package-info',
      'check-release',
      'publish',
      'windows-installer-test'
    ];
    expect(release.permissions).toEqual({ contents: 'write' });
    expect(release.needs).toEqual(expect.arrayContaining(gates));
    expect(requirements(release)).toEqual(
      [
        '!cancelled()',
        "github.event_name != 'pull_request'",
        "needs.check-release.outputs.release_exists == 'true'",
        ...gates.map(name => `needs.${name}.result == 'success'`)
      ].sort()
    );
  });

  it('does not skip release jobs on master because build-pr is skipped there', () => {
    const allNeeds = (name: string): string[] =>
      ([] as string[])
        .concat(jobs[name].needs || [])
        .flatMap(need => [need, ...allNeeds(need)]);
    const afterBuildPr = Object.keys(jobs).filter(name =>
      allNeeds(name).includes('build-pr')
    );
    expect(afterBuildPr).toEqual(
      expect.arrayContaining([
        'windows-installer-test',
        'upload-release-assets',
        'verify-release-manifests'
      ])
    );
    // Without a status function GitHub adds success(), which is false when any
    // direct or indirect need was skipped.
    for (const name of afterBuildPr) {
      expect({ name, requirements: requirements(jobs[name]) }).toEqual({
        name,
        requirements: expect.arrayContaining(['!cancelled()'])
      });
    }
    expect(requirements(jobs['verify-release-manifests'])).toEqual(
      [
        '!cancelled()',
        "github.event_name != 'pull_request'",
        "github.ref == 'refs/heads/master'",
        "needs.package-info.result == 'success'",
        "needs.check-release.result == 'success'",
        "needs.check-release.outputs.release_exists == 'true'",
        "needs.upload-release-assets.result == 'success'"
      ].sort()
    );
  });

  describe.each([
    ['a pre-release', { draft: false, prerelease: true }, true],
    [
      'a pre-release tagged on another commit',
      { draft: false, prerelease: true, sha: 'other' },
      false
    ],
    ['a draft', { draft: true, prerelease: false }, false],
    ['a draft pre-release', { draft: true, prerelease: true }, false],
    ['a stable release', { draft: false, prerelease: false }, false],
    ['no release', undefined, false]
  ] as [string, { draft: boolean; prerelease: boolean; sha?: string } | undefined, boolean][])(
    'with %s for the version',
    (_name, state, eligible) => {
      const releases = state ? [{ tag_name: 'v1.2.3', ...state }] : [];
      const github = {
        paginate: async () => releases,
        rest: {
          repos: {
            listReleases: {},
            // GitHub finds only published releases by tag.
            getReleaseByTag: async ({ tag }: { tag: string }) => {
              const data = releases.find(r => r.tag_name === tag && !r.draft);
              if (!data) {
                throw new Error('Not Found');
              }
              return { data };
            },
            getCommit: async ({ ref }: { ref: string }) => {
              expect(ref).toBe('tags/v1.2.3');
              return { data: { sha: state?.sha || 'built' } };
            }
          }
        }
      };
      const run = (step: IWorkflowStep, eventName = 'push') =>
        new Function(
          'github',
          'context',
          'process',
          'core',
          `return (async () => {${step.with!.script}})()`
        )(
          github,
          { repo: { owner: 'owner', repo: 'repo' }, sha: 'built', eventName },
          { env: { APP_VERSION: '1.2.3' } },
          { notice: () => undefined }
        );

      it(`${
        eligible ? 'starts' : 'does not start'
      } a release build`, async () => {
        expect(await run(jobs['check-release'].steps[0])).toBe(
          String(eligible)
        );
      });

      if (state?.sha) {
        it('fails a manually started release build', async () => {
          await expect(
            run(jobs['check-release'].steps[0], 'workflow_dispatch')
          ).rejects.toThrow('bump the version');
        });
      }

      it(`${
        eligible ? 'replaces' : 'does not replace'
      } assets after the build`, async () => {
        const recheck = release.steps.find(s =>
          s.uses?.startsWith('actions/github-script@')
        )!;
        expect(release.steps.indexOf(recheck)).toBe(
          release.steps.indexOf(uploads[0]) - 1
        );
        const result = run(recheck);
        await (eligible
          ? expect(result).resolves.toBeUndefined()
          : expect(result).rejects.toThrow());
      });
    }
  );

  it('maps each build artifact to the download name used by existing clients', () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(root, 'package.json'), 'utf8')
    );
    const config = pkg.build;
    const app = new AppInfo({ metadata: pkg, config });
    const patterns: Record<string, string> = {
      exe: config.nsis.artifactName,
      dmg: config.mac.artifactName,
      zip: config.mac.artifactName,
      deb: config.artifactName,
      rpm: config.artifactName
    };
    const assets: Record<string, string> = {
      'ScigetApp-windows-installer': 'ScigetApp-Setup-Windows.exe',
      'ScigetApp-windows-blockmap': 'ScigetApp-Setup-Windows.exe.blockmap',
      'ScigetApp-windows-latest-yml': 'latest.yml',
      'ScigetApp-mac-latest-yml': 'latest-mac.yml'
    };
    for (const arch of ['arm64', 'x64']) {
      assets[
        `ScigetApp-debian-installer-${arch}`
      ] = `ScigetApp-Setup-Debian-${arch}.deb`;
      assets[
        `ScigetApp-fedora-installer-${arch}`
      ] = `ScigetApp-Setup-Fedora-${arch}.rpm`;
      assets[
        `ScigetApp-mac-installer-${arch}`
      ] = `ScigetApp-Setup-macOS-${arch}.dmg`;
      assets[`ScigetApp-mac-app-${arch}`] = `ScigetApp-macOS-${arch}.zip`;
      assets[
        `ScigetApp-mac-app-${arch}-blockmap`
      ] = `ScigetApp-macOS-${arch}.zip.blockmap`;
    }

    const download = release.steps.find(s =>
      s.uses?.startsWith('actions/download-artifact@')
    )!;
    expect(download.with!.pattern).toBe('ScigetApp-*');
    expect(uploads).toHaveLength(Object.keys(assets).length);
    for (const [name, publicName] of Object.entries(assets)) {
      const build = buildArtifact(publish, name);
      // Check the local packaging step as well as both sides of the upload.
      // The update manifests are rewritten after packaging.
      const binary = publicName.replace(/\.blockmap$/, '');
      const ext = path.posix.extname(binary).slice(1);
      const arch = name.includes('-arm64') ? 'arm64' : 'x64';
      const filename =
        ext === 'yml'
          ? publicName.replace(/\.yml$/, '.release.yml')
          : expandMacro(patterns[ext], arch, app, { ext }) +
            publicName.slice(binary.length);
      expect(String(build.with!.path).trim()).toBe(`dist/${filename}`);
      const upload = uploads.find(s => s.with?.asset_name === publicName);
      expect(upload?.with).toMatchObject({
        file: path.posix.join(String(download.with!.path), name, filename),
        tag: 'v${{ needs.package-info.outputs.version }}'
      });
    }
  });

  bashTest(
    'the preflight rejects both missing and empty files before any asset is published',
    () => {
      const verify = release.steps.find(s =>
        s.name?.includes('Verify all release artifacts')
      )!;
      expect(release.steps.indexOf(verify)).toBeLessThan(
        release.steps.indexOf(uploads[0])
      );
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sciget-rel-check-'));
      const check = () =>
        spawnSync('bash', ['-euo', 'pipefail'], {
          cwd,
          input: verify.run,
          encoding: 'utf8'
        });
      try {
        const files = uploads.map(s => String(s.with!.file));
        for (const file of files) {
          expect(file).toMatch(/^release-dist\/ScigetApp-[\w.-]+\/[\w.-]+$/);
          const full = path.join(cwd, file);
          fs.mkdirSync(path.dirname(full), { recursive: true });
          fs.writeFileSync(full, 'sample-payload');
        }
        const valid = check();
        expect({ status: valid.status, error: valid.stderr }).toEqual({
          status: 0,
          error: ''
        });
        // A partial upload can leave a zero-byte file behind, including a
        // blockmap or manifest whose corresponding binary is still present.
        for (const file of files) {
          const full = path.join(cwd, file);
          fs.truncateSync(full);
          const empty = check();
          expect(empty.status).toBe(1);
          expect(empty.stderr).toContain(file);
          fs.writeFileSync(full, 'sample-payload');
        }
        const manifest = String(
          uploads.find(s => s.with!.asset_name === 'latest.yml')!.with!.file
        );
        fs.unlinkSync(path.join(cwd, manifest));
        const missing = check();
        expect(missing.status).toBe(1);
        expect(missing.stderr).toContain(manifest);
      } finally {
        fs.rmSync(cwd, { recursive: true, force: true });
      }
    }
  );

  it('verifies the SignPath result and regenerates all three Windows assets before upload', () => {
    const steps = publish.steps;
    const unsigned = buildArtifact(publish, 'unsigned-windows-installer');
    const sign = steps.find(s => s.uses?.startsWith('signpath/'))!;
    const verify = steps.find(s =>
      s.run?.includes('scripts/finalize-signed-windows-release.js')
    )!;
    const gates = [
      "github.event_name != 'pull_request'",
      "matrix.cfg.platform == 'win'",
      "needs.check-release.outputs.release_exists == 'true'",
      "steps.signpath-config.outputs.enabled == 'true'"
    ].sort();
    for (const step of [unsigned, sign, verify]) {
      expect(requirements(step)).toEqual(gates);
    }
    expect(steps.indexOf(unsigned)).toBeLessThan(steps.indexOf(sign));
    expect(sign.with!['github-artifact-id']).toBe(
      '${{ steps.' + unsigned.id + '.outputs.artifact-id }}'
    );
    expect(sign.with!['wait-for-completion']).toBe(true);
    expect(steps.indexOf(sign)).toBeLessThan(steps.indexOf(verify));
    expect(verify.shell).toBe('powershell');
    expect(verify.run).toMatch(
      /Get-AuthenticodeSignature[\s\S]*--verify-signer-only[\s\S]*--signed-exe/
    );
    for (const [kind, arg] of [
      ['installer', '--signed-exe'],
      ['blockmap', '--blockmap-output'],
      ['latest-yml', '--manifest-output']
    ]) {
      const asset = buildArtifact(publish, `ScigetApp-windows-${kind}`);
      expect(steps.indexOf(verify)).toBeLessThan(steps.indexOf(asset));
      expect(verify.run).toContain(`${arg} ${String(asset.with!.path).trim()}`);
    }
    expect(verify.run).toContain(
      '--release-filename ScigetApp-Setup-Windows.exe'
    );
  });

  it('only supplies Apple signing credentials to the macOS release build', () => {
    const secrets = [
      'CSC_LINK',
      'CSC_KEY_PASSWORD',
      'APPLEID',
      'APPLEIDPASS',
      'APPLE_TEAM_ID'
    ];
    const withSecrets = publish.steps.filter(s =>
      secrets.some(key => s.env && key in s.env)
    );
    expect(withSecrets).toHaveLength(1);
    expect(requirements(withSecrets[0])).toContain(
      "matrix.cfg.platform == 'mac'"
    );
    expect(withSecrets[0].env).toMatchObject({
      CSC_LINK: '${{ secrets.CSC_LINK }}',
      CSC_KEY_PASSWORD: '${{ secrets.CSC_KEY_PASSWORD }}'
    });
  });

  bashTest.each([
    ['build-pr', 'false'],
    ['publish', 'false'],
    ['publish', 'true']
  ])(
    '%s runs the Windows builder directly through Node with SignPath %s',
    (job, enabled) => {
      const builds = jobs[job].steps.filter(s => s.run?.includes('--win'));
      expect(builds).toHaveLength(1);
      const [build] = builds;
      expect(requirements(build)).toContain("matrix.cfg.platform == 'win'");
      expect(build.env?.CSC_IDENTITY_AUTO_DISCOVERY).toBe(false);
      const result = spawnSync('bash', ['-eu'], {
        // Capture both commands. An npx fallback would use a broken Windows shim.
        input: `PATH=''
yarn() { printf '%s\\n' "yarn $*"; }
node() { printf '%s\\n' "$@"; }
${build.run}`,
        encoding: 'utf8',
        env:
          job === 'build-pr'
            ? {}
            : {
                POSTHOG_HOST: 'test',
                POSTHOG_API_KEY: 'test',
                SIGNPATH_ENABLED: enabled,
                SIGNPATH_PUBLISHER_NAME: 'Test Publisher'
              }
      });
      expect({ status: result.status, error: result.stderr }).toEqual({
        status: 0,
        error: ''
      });
      expect(result.stdout.trim().split('\n')).toEqual([
        'yarn build',
        'node_modules/electron-builder/cli.js',
        '--win',
        '--publish',
        'never',
        '--config.win.signExecutable=false',
        `--config.win.verifyUpdateCodeSignature=${enabled}`,
        ...(enabled === 'true'
          ? ['--config.win.signtoolOptions.publisherName=Test Publisher']
          : [])
      ]);
    }
  );

  bashTest('parses every shell step in the publish workflow', () => {
    for (const [job, { steps = [] }] of Object.entries(jobs)) {
      for (const step of steps) {
        if (!step.run || (step.shell && !step.shell.startsWith('bash'))) {
          continue;
        }
        const result = spawnSync('bash', ['-n'], {
          input: step.run.replace(/\$\{\{[\s\S]*?\}\}/g, 'expression'),
          encoding: 'utf8'
        });
        if (result.status !== 0) {
          throw new Error(`${job} / ${step.name}: ${result.stderr}`);
        }
      }
    }
  });
});

describe('Windows PowerShell 5.1 installer suite', () => {
  const script = fs.readFileSync(
    path.join(root, 'scripts/test-windows-installer.ps1'),
    'utf8'
  );

  it('keeps the BOM-less script readable with any system code page', () => {
    expect(script).not.toMatch(/\P{ASCII}/u);
  });

  it('refuses to create users or change legacy folders outside disposable CI runners', () => {
    const executable = script
      .replace(/<#[\s\S]*?#>/g, '')
      .replace(/^\s*#.*$/gm, '');
    const firstIf = executable.slice(executable.indexOf('if ('));
    expect(firstIf).toMatch(
      /^if \(\$env:GITHUB_ACTIONS -ne 'true' -or \[string\]::IsNullOrWhiteSpace\(\$env:RUNNER_TEMP\)\) \{\s*throw\b/
    );
    expect(executable.slice(0, executable.indexOf('if ('))).not.toMatch(
      /\b(?:New|Set|Remove)-(?:LocalUser|Item|ItemProperty)\b/i
    );
  });
});
