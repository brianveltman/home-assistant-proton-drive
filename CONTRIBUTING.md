# Contributing

## Repository layout

```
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

### Versions, releases and the app version sent to Proton

A new version goes in three places: `version` in `proton_drive_bridge/config.yaml`, `version` in `proton_drive_bridge/app/package.json` and `BRIDGE_VERSION` in `proton_drive_bridge/app/src/config.ts`. A test fails when they differ.

Supervisor installs the app from a prebuilt image: `image` in `config.yaml`, tagged with the version. The [App image workflow](.github/workflows/image.yml) builds it for `aarch64` and `amd64` on every pull request, and publishes it to the GitHub Container Registry when a push to `main` changes the version. Each version is published once, so a change reaches users only together with a new version. After a failed run, re-run its failed jobs. If that is not possible, for example because a later commit fixed the workflow, run the workflow on `main` from the Actions tab. It publishes the current version again only if the app is unchanged since the commit that set the version.

The first publish creates the packages `aarch64-proton-drive-bridge` and `amd64-proton-drive-bridge` as private. Make each one public (the package's **Package settings → Change visibility**), or Supervisor cannot pull it.

Proton requires third-party clients to identify their build in the `x-pm-appversion` header ([operational requirements](https://github.com/ProtonDriveApps/sdk#operational-requirements)). The bridge sends `external-drive-{owner}_{repository}@{version}-{channel}+{commit}`, for example `external-drive-brianveltman_home_assistant_proton_drive@0.2.0-stable+3f9c2e1`:

- `{owner}_{repository}`: the GitHub repository in lowercase, with every character other than a letter, digit or underscore replaced by an underscore.
- `{channel}`: `stable` for a build of `main`, `beta` for any other build.
- `{commit}`: the first seven characters of the commit hash.

The image gets the repository, branch and commit as the build arguments `BRIDGE_BUILD_REPOSITORY` (default `brianveltman/home-assistant-proton-drive`), `BRIDGE_BUILD_BRANCH` and `BRIDGE_BUILD_COMMIT`. The App image workflow passes them, so a published image reports `…@0.2.0-stable+{commit}`. A build without a branch reports `beta`, and one without a commit leaves out `+{commit}`. That includes Supervisor building a local copy of the app (see [TESTING.md](TESTING.md)), which reports `…@0.2.0-beta`. The app log shows the value at startup.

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
