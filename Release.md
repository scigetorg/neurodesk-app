# Release Instructions

## Sciget name transition

The app was renamed from `NeurodeskApp` to `ScigetApp` in version 2.2.0.
The `neurodeskapp` package name (`name` in package.json) and
`org.neurodesk.neurodeskapp` app ID are kept unchanged so that
`electron-updater` recognises the new release as an update for existing
installations. Keep signing with the existing Apple identity.

The Windows NSIS installer cleans up the old `C:\NeurodeskApp` directory.
The Linux post-install script creates a backward-compatible `neurodeskapp`
symlink. The macOS CLI setup creates a `neurodeskapp` alias alongside the
primary `scigetapp` command.

Before publishing, confirm that the signed Windows installer updates an existing
installation, that the macOS ZIP updater replaces the existing app, and that the
Linux package upgrades in place. The CI build and unit tests check the source-side
compatibility contract but cannot substitute for these installer checks.

## Windows Code Signing (SignPath Foundation)

Official Windows installers (`ScigetApp-Setup-Windows.exe`) can be Authenticode-signed
automatically in `.github/workflows/publish.yml` via [SignPath Foundation](https://signpath.org/)
(free for open-source projects). See [docs/code-signing-policy.md](docs/code-signing-policy.md).

### One-time setup

1. Apply for an open-source certificate at [signpath.org/projects](https://signpath.org/projects/)
   pointing to `https://github.com/scigetorg/neurodesk-app` and `docs/code-signing-policy.md`.
2. Install the SignPath GitHub App on `scigetorg/neurodesk-app` and enforce MFA for all
   maintainers with Reviewer or Approver roles on both GitHub and SignPath.
3. In SignPath, create:
   - Project slug: `neurodesk-app` (or set the `SIGNPATH_PROJECT_SLUG` variable in the `release-signing` environment)
   - Artifact configuration with a ZIP archive root (matching the GitHub Actions
     artifact format uploaded by `actions/upload-artifact`) containing the PE
     installer `ScigetApp-Setup.exe` for PE/Authenticode signing
   - Signing policy slug: `release-signing` (or set the `SIGNPATH_SIGNING_POLICY_SLUG` variable in the `release-signing` environment)
4. In GitHub repository **Settings → Environments → `release-signing`** (restricted to the `master` branch):
   - Add **Environment secrets** (do not store SignPath credentials as repository-wide secrets):
     - `SIGNPATH_API_TOKEN`
     - `SIGNPATH_ORGANIZATION_ID`
   - Optionally add **Environment variables** (defaults shown):
     - `SIGNPATH_PROJECT_SLUG` (`neurodesk-app`)
     - `SIGNPATH_SIGNING_POLICY_SLUG` (`release-signing`)
     - `SIGNPATH_PUBLISHER_NAME` (`SignPath Foundation`, or the full certificate Subject DN once issued)

### How release builds behave

- **Before secrets are configured:** Windows release builds stay unsigned
  (`verifyUpdateCodeSignature=false`) and Windows in-app updates remain in safe
  manual check-only mode.
- **Once secrets are configured:** Windows release builds automatically embed
  `publisherName` into `resources/app-update.yml`, submit `ScigetApp-Setup.exe`
  to SignPath via `signpath/github-action-submit-signing-request@v3`, verify the
  returned Authenticode signature, regenerate `ScigetApp-Setup.exe.blockmap` and
  `latest.yml` against the signed bytes via `scripts/finalize-signed-windows-release.js`,
  run `windows-installer-test` against the signed installer, and publish the signed
  assets—unlocking verified in-app auto-updates on Windows.

## Dependencies

JupyterLab Desktop uses [tbump](https://github.com/dmerejkowsky/tbump) to bump JupyterLab and the application versions. You can install using:

```bash
pip install tbump
```

## Versioning

JupyterLab Desktop needs to be versioned with the same major, minor and patch versions as the JupyterLab it bundles. For example, if JupyterLab Desktop is based on JupyterLab 3.1.12, a valid JupyterLab Desktop version is 3.1.12-1 to 3.1.12-n. Last number after `-` is used as the `build number`. This version matching is enforced before JupyterLab Desktop installer binaries are published.

JupyterLab version, that JupyterLab Desktop bundles, is determined by `@jupyterlab/metapackage` dependency version in the [yarn.lock](yarn.lock).

If the JupyterLab version is not changing with the new JupyterLab Desktop release then only increment the build number after `-` (for example `3.1.12-2` to `3.1.12-3`). However, if JupyterLab version is changing with the new JupyterLab Desktop release then reset the build number after `-` to 1 (for example `3.1.12-3` to `3.1.13-1`).

## Updating the bundled JupyterLab

In order to change the JupyterLab version bundled with the application:

1. Update all `@jupyterlab` package dependencies in [package.json](package.json) using

   ```bash
   yarn set_jupyterlab_version <new-jlab-version>
   ```

   `<new-jlab-version>` must match a released JupyterLab version such as `3.1.13`. This command will update dependencies with `@jupyterlab` scope.

2. Bump the application version using `tbump` to `new-jlab-version-1`

   ```bash
   tbump --only-patch <new-jlab-version>-1
   ```

3. Update `@jupyter-widgets/jupyterlab-manager` version in [package.json](package.json) for ipywidgets if a compatible newer version is available.

4. Update `ipywidgets` python package version in [`env_installer/construct.yaml`](env_installer/construct.yaml) if there is a compatible newer version available.

Note that after updating the bundled JupyterLab version, it is necessary to bump JupyterLab Desktop version using `tbump` as described in the section below. Run `check_version_match` script before committing the changes to ensure version integrity.

```bash
yarn check_version_match
```

## Release Workflow

1. Create a branch in the main repo, preferably named `release-v<new-version>`, and change `version` in [package.json](package.json). Open a PR. CI builds the installers for every platform, using the same Windows command as the unsigned release build.

2. Merge the PR once CI is green, and note the merge commit on `master`.

3. Create a GitHub release marked as `pre-release`, with the tag `v<new-version>` targeting that merge commit:

   ```bash
   gh release create v<new-version> --prerelease --target <full-merge-commit-sha> --title "Release <new-version>" --notes-file <notes.md>
   ```

   Create the tag after the version bump is merged, not before. `v*` tags cannot be moved or deleted afterwards.

4. In the Actions tab, open the `Publish` run of that merge commit, wait for it to finish and choose **Re-run all jobs**. This builds the tagged commit and attaches the installers, even if `master` has moved on.

   Assets are uploaded only when the release is a published `pre-release` and its tag points to the commit being built. Later commits with the same version are built and tested but do not replace the assets. A manually started run fails if `master` is no longer at the tagged commit.

5. If the tagged commit needs a fix, including a fix to the workflow itself, merge the fix and release a new version.

6. Test the installers attached to the release using the [Manual Cross-Platform Release Test Checklist](#manual-cross-platform-release-test-checklist) below, then publish it as the latest release.

## Manual Cross-Platform Release Test Checklist

GitHub Actions automatically verifies:

- Platform × engine launch-script generation (Docker, Podman, TinyRange across Linux, macOS, and Windows, including blank and spaced paths) in `.github/workflows/unit-test.yml`.
- Real Windows NSIS installation and verification in `.github/workflows/publish.yml`.
- Real Linux x64 app launches in `.github/workflows/e2e-app-test.yml` for Docker (online with spaced/hyphenated directory and `ml fsl && fslmaths`, plus offline with `CVMFS_DISABLE=true`) and rootless Podman (online with spaced/hyphenated directory and `ml fsl && fslmaths`).

Before promoting a pre-release to latest, run the remaining matrix rows on real desktops:

### Windows (`ScigetApp-Setup-Windows.exe`)

- [ ] Clean install and in-place upgrade over the previous release (confirm Authenticode signature when signed, legacy `C:\NeurodeskApp` cleanup, and app launch).
- [ ] Launch Neurodesk with **Docker Desktop** in online mode (`cvmfsMode` Stream) and offline mode (`cvmfsMode` Download / `CVMFS_DISABLE=true`).
- [ ] Launch Neurodesk with **Podman** and **TinyRange** (auto-scaled VM).
- [ ] Test both a blank additional directory and an additional directory containing a space and a hyphen (for example `C:\Temp\neurodesk test-dir`), confirming host files appear under `/data`.
- [ ] Confirm clean shutdown stops the running container/VM and a subsequent relaunch succeeds.

### macOS (`ScigetApp-Setup-macOS-arm64.dmg`, `ScigetApp-Setup-macOS-x64.dmg`, and ZIP auto-update)

- [ ] Clean install from DMG and in-place ZIP auto-update from the previous release.
- [ ] Launch Neurodesk with **Docker Desktop** (online and offline), **Podman**, and **TinyRange** (Apple Silicon; verify Intel Macs show the unsupported TinyRange notice).
- [ ] Test both a blank additional directory and an additional directory containing a space and a hyphen, confirming host files appear under `/data`.
- [ ] Confirm clean shutdown stops the running container/VM and a subsequent relaunch succeeds.

### Linux (`ScigetApp-Setup-Debian-*.deb`, `ScigetApp-Setup-Fedora-*.rpm`)

- [ ] In-place package upgrade over the previous release (confirm both `scigetapp` and `neurodeskapp` CLI aliases work).
- [ ] Launch Neurodesk with **TinyRange** on a KVM-capable host (skipped on GitHub-hosted runners without KVM).
- [ ] On a shared multi-user host (where applicable), verify per-user storage isolation and container naming.

### Scientific Tools & Offline Acceptance

- [ ] Online mode: inside a launched container, run `ml fsl && fslmaths` and `ml fmriprep && fmriprep --version` (multi-GB container, excluded from GitHub-hosted CI).
- [ ] Offline mode (`CVMFS_DISABLE=true`): verify the container starts cleanly without CVMFS errors and can run locally downloaded containers.
- [ ] Verify `/neurodesktop-storage` persists user files across restarts.
