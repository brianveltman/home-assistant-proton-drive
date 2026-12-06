# Proton Drive Backup for Home Assistant (unofficial)

Store [Home Assistant](https://www.home-assistant.io/) backups in [Proton Drive](https://proton.me/drive), using the official [Proton Drive SDK](https://github.com/ProtonDriveApps/sdk).

This repository contains two parts that work together:

| Part | Path | What it is |
| --- | --- | --- |
| **Proton Drive Backup** integration | [`custom_components/proton_drive`](custom_components/proton_drive) | A Home Assistant [backup agent](https://www.home-assistant.io/integrations/backup/). It adds "Proton Drive" as a location in Settings → System → Backups. |
| **Proton Drive Bridge** app | [`proton_drive_bridge`](proton_drive_bridge) | A generic Proton Drive file store that runs the SDK. It exposes a token-protected file API that any Home Assistant integration can use; the backup integration is its first client. |

> **This is a third-party project and is not affiliated with, or officially supported by, Proton.**

## Why two parts?

The official Proton Drive SDK is written in TypeScript and C#; there is no Python SDK, and Proton asks integrators to go through the SDK rather than calling the Drive API directly (the SDK handles Proton's end-to-end encryption, event-based sync and rate-limit rules). Home Assistant integrations are written in Python.

The **bridge** runs the real TypeScript SDK (on [Bun](https://bun.sh)) and exposes a small, token-protected HTTP **file-store** API on the local network, generic file and folder operations, with no knowledge of backups. The **integration** is a thin Python backup agent that calls that API, storing each backup as a `.tar` plus a metadata sidecar. Because the bridge is just a file store, other Home Assistant integrations can reuse it. All encryption and all Proton account access happen inside the bridge; the integration never sees your Proton password or your keys.

```
Home Assistant Backup  ──►  proton_drive integration  ──HTTP──►  Proton Drive Bridge app  ──►  Proton Drive
       (Python)                    (Python)              (token)        (Proton Drive SDK, Bun)      (encrypted)
```

## Features

- Upload, download, list and delete Home Assistant backups in a folder of your choice in Proton Drive.
- Streamed transfers: backups are never fully buffered in memory on the bridge.
- Browser-based Proton sign-in (handles two-factor authentication, passkeys and two-password mode) — your password is entered on Proton's own website, never in Home Assistant.
- End-to-end encrypted by Proton Drive. Each backup is already encrypted by Home Assistant when it is protected with a password; Proton Drive encrypts everything again at rest.
- Automatic discovery: with the integration installed, Home Assistant finds the app and offers to set up a backup agent, with the bridge address and API token filled in.
- Proton sessions stay out of Home Assistant backups: a backup of the app holds no Proton credentials. After a restore you sign in again.
- **Multiple accounts:** add several backup agents for different Proton accounts. Each agent either reuses a Proton sign-in already on the bridge or signs in fresh. Sign-in sessions are removed once no active services/integrations are bound to the session file.
- The app is a general-purpose Proton Drive file store, it's not limited to backups. Feel free to use it for other integrations.

## Requirements

- A [Proton](https://proton.me/) account with Proton Drive.
- Home Assistant 2026.4 or newer (the backup upload progress API this integration uses was added in 2026.4).
- For the app: a Home Assistant OS or Supervised installation on `aarch64` or `amd64`. The bridge can also be run as a plain Docker container next to any other Home Assistant installation (see the app docs).

## Installation

> To try a build from local files — no published repository or Marketplace needed — see **[TESTING.md](TESTING.md)**.

The two parts are installed separately: the app from the app store, and the integration from the Marketplace (HACS before Home Assistant 2026.11). Installing the app does not install the integration. Once both are installed and Home Assistant has restarted, Home Assistant finds the app and offers to set up the integration, with the bridge address and API token filled in automatically.

### 1. Install the Proton Drive Bridge app

[![Add the repository to the app store of your Home Assistant.](https://my.home-assistant.io/badges/supervisor_add_addon_repository.svg)](https://my.home-assistant.io/redirect/supervisor_add_addon_repository/?repository_url=https%3A%2F%2Fgithub.com%2Fbrianveltman%2Fhome-assistant-proton-drive)

1. Select the button above to add this repository to the app store. Or go to **Settings → Apps → Install App**, open the three-dots menu → **Repositories**, and add `https://github.com/brianveltman/home-assistant-proton-drive`.
2. Install **Proton Drive Bridge (unofficial)** from the store.
3. Start the app. On the first start it creates the API token the integration uses to authenticate to the bridge, and shows it as `api_token` on the app's **Configuration** tab. To replace or rotate the token, clear the field, save and restart the app.

### 2. Install the integration

[![Open the integration in the Marketplace of your Home Assistant.](https://my.home-assistant.io/badges/hacs_repository.svg)](https://my.home-assistant.io/redirect/hacs_repository/?owner=brianveltman&repository=home-assistant-proton-drive&category=integration)

1. Select the button above. Home Assistant 2026.11 and newer open the repository in the **Marketplace**, older versions in HACS. The repository is not in the Marketplace catalog yet, so the Marketplace offers to add it as a custom repository. That needs a GitHub connection, which the Marketplace asks you to set up. Without the button: go to **Settings → Marketplace**, select **Add from link** and enter `https://github.com/brianveltman/home-assistant-proton-drive` (in HACS: three-dots menu → **Custom repositories**, type *Integration*).
2. Install **Proton Drive Backup (unofficial)**.
3. Restart Home Assistant. A repair under **Settings → System → Repairs** reminds you and can restart it for you.

Without the Marketplace, copy `custom_components/proton_drive` into your Home Assistant `config/custom_components` directory and restart Home Assistant.

### 3. Set up the integration

After the restart, Home Assistant offers to set up **Proton Drive** under **Settings → Devices & services**, for the app it found. Select it and follow the prompts. The order of steps 1 and 2 does not matter: Home Assistant reads the app's announcement again every time it starts.

During setup you choose a Proton account — reuse one already signed in on the bridge, or sign in fresh in your browser — give the backup agent a name, and choose the Proton Drive folder for backups (default: `Home Assistant Backups`). **To add another**, for example for a second Proton account, open the integration and select **Add service**. It connects to the bridge your agents already use, without asking for the address and token again, and you reuse an existing sign-in or add a different account. To use another bridge instead, choose **Connect to a different bridge**. A sign-in shared by several agents is kept until the last of them is removed.

Does the Proton Drive integration not show up? See [Troubleshooting](proton_drive_bridge/DOCS.md#troubleshooting) in the app docs. You can also add the integration by hand with **Add integration → Proton Drive (unofficial)**: the bridge URL can be found at the app's **Info** tab. The token is `api_token` on the app's **Configuration** tab.

### 4. Use it

Go to **Settings → System → Backups**. "Proton Drive" now appears as a backup location. Add it to your backup settings, or create a backup and pick it as a target.

### Beta versions

Every change is published as a beta of both parts before it is released. Use the betas of the two parts together:

- **App:** [add the repository with `#beta`](https://my.home-assistant.io/redirect/supervisor_add_addon_repository/?repository_url=https%3A%2F%2Fgithub.com%2Fbrianveltman%2Fhome-assistant-proton-drive%23beta) to the app store and install **Proton Drive Bridge beta (unofficial)**. The stable and beta app can run side-to-side.
- **Integration:** turn on the **Include Pre-release** switch of this repository in the Marketplace.

The details are in [Beta versions](proton_drive_bridge/DOCS.md#beta-versions) in the app docs.

## Compared with other HA Proton Drive integrations

[Ashishdevasia's ha-proton-drive-backup](https://github.com/ashishdevasia/ha-proton-drive-backup) is a full backup manager based on sabeechen's Google Drive Backup add-on. It uses Proton's official command-line tool.

[LouisBrunner's ha-proton-drive](https://github.com/LouisBrunner/ha-proton-drive) is, like this repo, a backup agent, but in a single custom integration. The table describes its latest release, v0.0.13, which reaches Proton through unofficial libraries and asks for your Proton password in Home Assistant. It uses the same domain as this repo, `proton_drive`, so the two can't be installed side by side.

This repo adds a storage location into Home Assistant's built-in backup system (a "backup agent"), using the same backup-agent model as Home Assistant's Link backup integration. This repo also offers a bridge app that runs the Proton Drive SDK as a library to integrate with other HA integrations.

| | This repo | ashishdevasia | LouisBrunner |
| --- | --- | --- | --- |
| Form | Custom integration with bridge app | One app with its own web UI | Custom integration only |
| Proton access | `@protontech/drive-sdk`, plus a copied-in sign-in module built by Proton AG | Proton's CLI: one process per operation, one at a time, reading its text and JSON output | Unofficial Go libraries (go-proton-api, Proton-API-Bridge) that call Proton's API directly |
| Proton Credentials | Never stored in HA. Proton handles credentials and 2FA | Never stored in HA. Proton handles credentials and 2FA | Entered in HA: email, password and a 6-digit 2FA code. The password isn't stored |
| Schedule and retention | Home Assistant's built-in backup system | Its own: generational retention, separate limits for HA and Proton, partial backups | Home Assistant's built-in backup system |
| Transfers | Streamed end to end | Written to a temp file in `/data` first, so it needs free disk space equal to the backup size | Written to a temp file in `/config/tmp_backups` first, so it needs free disk space equal to the backup size |
| Deleting | Permanent by default, or to the trash | Permanent by default | To the Proton Drive trash |
| Proton session inside HA backups | Never | In every full backup | Yes: the session tokens and key password are in the integration's settings |
| Supervisor permissions | `default` role, no mapped folders | `admin` role, HA and auth APIs, read-write `/backup`, plus `/config` and `/ssl` | None: it runs inside Home Assistant itself |
| Proton accounts | Multi-account, and agents can share a sign-in | One | Multi-account, one folder per account |
| Install types | Any (the bridge also runs as a plain Docker container) | HA OS or Supervised only | Any, on arm64 or x64 |
| Setup | Two installs, linked by discovery | One install | One install |
| Minimum HA | 2026.4 | Unknown | 2025.4 |
| Languages | English | 9 | English |

## Development and testing

- Bridge (TypeScript): `cd proton_drive_bridge/app && bun install && bun run check-types && bun test`
- Integration (Python): `ruff check custom_components tests && pytest tests/`

See **[`TESTING.md`](TESTING.md)** for running the automated tests (including without a local Bun install) and for installing both parts on Home Assistant from local files to run a real backup. See [`CONTRIBUTING.md`](CONTRIBUTING.md) for the project layout and [`proton_drive_bridge/DOCS.md`](proton_drive_bridge/DOCS.md) for the app.

## License

[MIT](LICENSE). The vendored Proton account module under `proton_drive_bridge/app/vendor` is MIT licensed by Proton AG; see its `LICENSE.md`. Use of Proton's hosted services remains subject to Proton's own terms.
