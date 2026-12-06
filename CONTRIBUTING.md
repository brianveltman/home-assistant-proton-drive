# Contributing

## Repository layout

```
.github/
  workflows/release.yml           Betas and releases (see "Releases and betas")
  release-drafter.yml             Draft release: notes and the next version
  scripts/                        Version and release-notes helpers of the Release workflow
custom_components/proton_drive/   Home Assistant integration (Python backup agent)
proton_drive_bridge/              Home Assistant app
  config.yaml                     App manifest
  Dockerfile                      App image (Bun on Alpine, pinned version)
  app/                            Bridge service (TypeScript, runs on Bun)
    src/                          Source
      config.ts, logger.ts        Config loading and logging
      proton/                     Proton session, login, Drive SDK wiring
      drive/                      Backup store, folder resolver, streaming
      http/                       HTTP API (routes, auth, error mapping)
      supervisor/                 Supervisor discovery
      main.ts                     Entry point
    test/                         Bun unit tests
    vendor/                       Vendored Proton account module (MIT, from the SDK repo)
    patches/                      Patch applied to @protontech/crypto
tests/                            Integration tests (pytest)
```

## The bridge

The bridge is written in TypeScript and runs on [Bun](https://bun.sh) (the same runtime the official Proton Drive CLI uses). It depends on the published SDK packages `@protontech/drive-sdk` and `@protontech/crypto`, plus a vendored copy of the SDK's incubating **account** module (Proton does not publish that module to npm). The account module is an unmodified copy; see `proton_drive_bridge/app/vendor/proton-drive-sdk-account/VENDORED.md` for the source commit and how to update it.

### Working on the bridge

```bash
cd proton_drive_bridge/app
bun install
bun run check-types
bun test
```

Bun is required. If you do not have it locally, run the same checks in the Bun image the app is built from (from `proton_drive_bridge`, because the tests read the app manifest):

```bash
cd proton_drive_bridge
docker run --rm -v "$PWD":/bridge -w /bridge/app "$(sed -n 's/^FROM //p' Dockerfile)" \
  sh -c "bun install && bun run check-types && bun test"
```

### Releases and betas

Versions are not set by hand. [Release Drafter](https://github.com/release-drafter/release-drafter) keeps the next release as a draft on the repository's Releases page, and the [Release workflow](.github/workflows/release.yml) publishes betas and releases. Supervisor installs the app from the prebuilt image in `image` of `config.yaml`, tagged with the version.

- **Pull request:** the workflow builds the app image for `aarch64` and `amd64` and checks that the app starts.
- **Push to `main`:** the change is published as a beta. Release Drafter proposes the next version from the pull requests merged since the last release, for example `0.3.0`, and the workflow publishes the images as `0.3.0-beta.<n>`, where `<n>` counts the commits since that release. Then the `beta` branch gets that version, and Home Assistant offers it to everyone who added the repository URL with `#beta` ([Beta versions](proton_drive_bridge/DOCS.md#beta-versions)). The draft release is pointed at a *release commit*: the pushed commit with `0.3.0` written into every file that holds the version. Last, the commit of the `beta` branch is published as the GitHub pre-release `v0.3.0-beta.<n>`, which the Marketplace (HACS before Home Assistant 2026.11) offers as an update to users who turn on the repository's **Pre-release** switch.
- **Publishing the draft release:** the version becomes stable. Its tag is the release commit. The workflow builds and publishes the images from it, then adds the release commit and the release notes to `main`, and deletes the pre-releases of the version's betas. Supervisor then offers the update, and the Marketplace offers the integration from the release.

Only the newest beta keeps its pre-release: the workflow deletes the pre-releases of older betas, with their tags. The Marketplace reads the newest 30 releases, ordered by the date of the commit each one tags, and offers the first pre-release above the newest release without comparing versions. Pre-releases of old betas would push the release out of those 30, and the betas of a published release tag commits made after its release commit. A deleted tag cannot be used again under immutable releases, which does not matter: a beta version is never built twice.

The next version follows from the titles of the merged pull requests, written as [Conventional Commits](https://www.conventionalcommits.org/). While the major version is 0, a breaking change (`feat!:`, `fix(bridge)!:`) or a feature (`feat:`) raises the minor version, and anything else the patch version. The label `major` raises the major version, and the label `skip-changelog` leaves a pull request out of the notes. The draft groups the pull requests by their titles ([`.github/release-drafter.yml`](.github/release-drafter.yml)).

Before you publish a release:

- Try the beta.
- Edit the notes of the draft. They become the section for the version in the app's `CHANGELOG.md`, which Home Assistant shows with the update, so write them for users.
- Keep the tag. It has to match the version in the release commit, or the workflow stops without publishing. The repository has immutable releases turned on, so a published release and its tag cannot be changed afterwards.

Do not change a version or `CHANGELOG.md` in a pull request. The workflow sets the version in `proton_drive_bridge/config.yaml`, `proton_drive_bridge/app/package.json`, `BRIDGE_VERSION` in `proton_drive_bridge/app/src/config.ts` and `custom_components/proton_drive/manifest.json` ([`set-version.sh`](.github/scripts/set-version.sh)). A test checks that the app's three agree.

A published image is never replaced: a re-run leaves the images that exist alone. After a failed run, re-run its failed jobs. A beta that fails leaves the draft at the last beta that was published, so publishing the draft never releases a change that has not been out as a beta. Release Drafter counts from the last published release; without one, the beta run stops and names the release to publish. The workflow pushes to `main` and to `beta` with the workflow token, so a branch protection rule or ruleset that blocks those pushes also blocks releases.

The packages `aarch64-proton-drive-bridge` and `amd64-proton-drive-bridge` have to be public (the package's **Package settings → Change visibility**), or Supervisor cannot pull them.

### The app version sent to Proton

Proton requires third-party clients to identify their build in the `x-pm-appversion` header ([operational requirements](https://github.com/ProtonDriveApps/sdk#operational-requirements)). The bridge sends `external-drive-{owner}_{repository}@{version}-{channel}+{commit}`, for example `external-drive-brianveltman_home_assistant_proton_drive@0.3.0-stable+3f9c2e1`:

- `{owner}_{repository}`: the GitHub repository in lowercase, with every character other than a letter, digit or underscore replaced by an underscore.
- `{version}`: major.minor.patch of the build. The beta `0.3.0-beta.2` sends `0.3.0`.
- `{channel}`: `stable` for a release, `beta` for a beta and for any build the workflow does not publish.
- `{commit}`: the first seven characters of the commit hash.

The image gets the repository, version and commit as the build arguments `BRIDGE_BUILD_REPOSITORY` (default `brianveltman/home-assistant-proton-drive`), `BRIDGE_BUILD_VERSION` and `BRIDGE_BUILD_COMMIT`. The Release workflow passes all three when it publishes. A build without a version has the version in the source and reports `beta`, and one without a commit leaves out `+{commit}`. That includes Supervisor building a local copy of the app (see [TESTING.md](TESTING.md)), which reports `…@0.2.0-beta`. The app log shows the version and the value at startup, and `/api/v1/health` reports the version.

### Updating dependencies

Dependabot proposes weekly updates for the bridge's npm packages, the Bun base image and the GitHub Actions. The `Dockerfile` pins Bun by version and digest, and CI tests the bridge with that version. Two npm packages are left out of Dependabot and updated by hand:

- `@protontech/crypto`: `patches/` holds a patch for the exact installed version, so a new version needs a new patch.
- `ky`: the vendored account module declares it too, and `vendor/` must stay an unmodified upstream copy. Update it when you refresh the vendored module.

See [`TESTING.md`](TESTING.md) for installing both parts on Home Assistant and running a real backup.

## The integration

```bash
# From the repository root, in a Python 3.14 virtualenv:
pip install pytest-homeassistant-custom-component aioresponses ruff
ruff check custom_components tests
pytest tests/
```

## Conventions

- Python: Home Assistant's style, enforced by `ruff` (configured in `pyproject.toml`).
- The integration never handles Proton credentials; all account access is in the bridge.
- Commit messages and PRs follow the repository's standard template.
