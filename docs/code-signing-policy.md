# Code Signing Policy

Free code signing provided by [SignPath.io](https://signpath.io/), certificate by [SignPath Foundation](https://signpath.org/).

## Scope

When SignPath signing is enabled for `scigetorg/neurodesk-app`, official Windows release installers (`ScigetApp-Setup-Windows.exe`) published on the [GitHub Releases](https://github.com/scigetorg/neurodesk-app/releases) page are Authenticode-signed using a code signing certificate issued to **SignPath Foundation**. Until SignPath credentials are configured in the `master`-restricted `release-signing` GitHub environment, unsigned Windows releases remain supported (with Windows in-app updates staying in manual check-only mode).

- For signed releases, Windows displays **SignPath Foundation** as the verified publisher when installing or updating Sciget App.
- Only release binaries built directly from this open-source repository are submitted for signing. Third-party runtimes and container images downloaded or executed by the user at runtime (such as Docker, Podman, TinyRange, or Neurodesk container images) are published by their respective maintainers and are not signed with this certificate.

## Build Provenance and Signing Process

- All signed installers are built exclusively by automated GitHub Actions workflows (`.github/workflows/publish.yml`) from commits in `scigetorg/neurodesk-app`. Developer workstations never have access to signing keys or signing credentials.
- Pull request workflows and untrusted builds do not have access to signing secrets and never submit signing requests (`github.event_name != 'pull_request'`).
- After SignPath signs the Windows installer, CI verifies the Authenticode signature (`Get-AuthenticodeSignature`), regenerates the differential `.blockmap` and `latest.yml` manifest against the signed executable without modifying its bytes, and runs the automated Windows installer verification suite before publishing release assets.

## Team Roles

- **Authors / Committers**: Project maintainers and open-source contributors who submit pull requests to `scigetorg/neurodesk-app`.
- **Reviewers**: Repository maintainers with write access who review code changes before merging to `master`.
- **Approvers**: Designated `scigetorg` release maintainers who review and approve SignPath signing requests for official releases.

All maintainers with Reviewer or Approver roles are required to use multi-factor authentication (MFA) on both GitHub and SignPath.

## License and Privacy

- `scigetorg/neurodesk-app` is open-source software released under the BSD-3-Clause license ([LICENSE](../LICENSE)) with no proprietary or closed-source components.
- The application does not collect telemetry by default. Optional, pseudonymous crash and usage diagnostics are transmitted only if the user explicitly opts in via the in-app Telemetry Consent dialog and can be disabled at any time in Settings.
