# Proton Drive Backup for Home Assistant

Store [Home Assistant](https://www.home-assistant.io/) backups in [Proton Drive](https://proton.me/drive), using the official [Proton Drive SDK](https://github.com/ProtonDriveApps/sdk).

This repository contains two parts that work together:

| Part | Path | What it is |
| --- | --- | --- |
| **Proton Drive Backup** integration | [`custom_components/proton_drive`](custom_components/proton_drive) | A Home Assistant [backup agent](https://www.home-assistant.io/integrations/backup/). It adds "Proton Drive" as a location in Settings → System → Backups. |
| **Proton Drive Bridge** app | [`proton_drive_bridge`](proton_drive_bridge) | A generic Proton Drive file store that runs the SDK. It exposes a token-protected file API that any Home Assistant integration can use; the backup integration is its first client. |

> **This is a third-party project and is not affiliated with, or officially supported by, Proton.**

## Why two parts?

The official Proton Drive SDK is written in TypeScript and C#; there is no Python SDK, and Proton asks integrators to go through the SDK rather than calling the Drive API directly (the SDK handles Proton's end-to-end encryption, event-based sync and rate-limit rules). Home Assistant integrations are written in Python.

The **bridge** runs the real TypeScript SDK (on [Bun](https://bun.sh)) and exposes a small, token-protected HTTP **file-store** API on the local network — generic file and folder operations, with no knowledge of backups. The **integration** is a thin Python backup agent that calls that API, storing each backup as a `.tar` plus a metadata sidecar. Because the bridge is just a file store, other Home Assistant integrations can reuse it. All encryption and all Proton account access happen inside the bridge; the integration never sees your Proton password or your keys.

```
Home Assistant Backup  ──►  proton_drive integration  ──HTTP──►  Proton Drive Bridge app  ──►  Proton Drive
       (Python)                    (Python)              (token)        (Proton Drive SDK, Bun)      (encrypted)
```

## Features

- Upload, download, list and delete Home Assistant backups in a folder of your choice in Proton Drive.
- Streamed transfers: backups are never fully buffered in memory on the bridge.
- Browser-based Proton sign-in (handles two-factor authentication, passkeys and two-password mode) — your password is entered on Proton's own website, never in Home Assistant.
- End-to-end encrypted by Proton Drive. Each backup is already encrypted by Home Assistant when it is protected with a password; Proton Drive encrypts everything again at rest.
- Automatic discovery: when the app is installed, Home Assistant offers to set up the integration for you.
- The app is a general-purpose Proton Drive file store, so it is not limited to backups — other integrations can build on the same file API.

## Requirements

- A [Proton](https://proton.me/) account with Proton Drive.
- Home Assistant 2026.4 or newer (the backup upload progress API this integration uses was added in 2026.4).
- For the app: a Home Assistant OS or Supervised installation on `aarch64` or `amd64`. The bridge can also be run as a plain Docker container next to any other Home Assistant installation (see the app docs).

## Installation

> To try a build from local files — no published repository or HACS needed — see **[TESTING.md](TESTING.md)**.

### 1. Install the Proton Drive Bridge app

1. In Home Assistant, go to **Settings → Apps** (formerly Add-ons) **→ App store**.
2. Open the three-dots menu → **Repositories**, and add this repository URL.
3. Install **Proton Drive Bridge** from the store.
4. In the app **Configuration** tab, set an **API token** to a long random string (for example the output of `openssl rand -hex 24`). This secret is what the integration uses to authenticate to the bridge.
5. Start the app.

### 2. Set up the integration

When the app is running, Home Assistant discovers it and shows a **Proton Drive Backup** entry under **Settings → Devices & services**. Click **Configure** and follow the prompts. If discovery does not appear, add it manually with **Add integration → Proton Drive Backup** and enter the bridge URL and the API token. When the app runs on the same Home Assistant host (the usual case) you reach it by its app hostname — for a locally installed app that is `http://local-proton-drive-bridge:8099`.

During setup you sign in to Proton in your browser and choose the Proton Drive folder to store backups in (default: `Home Assistant Backups`).

The integration can be installed through [HACS](https://hacs.xyz/) (add this repository as a custom repository, category *Integration*) or by copying `custom_components/proton_drive` into your Home Assistant `config/custom_components` directory.

### 3. Use it

Go to **Settings → System → Backups**. "Proton Drive" now appears as a backup location. Add it to your backup settings, or create a backup and pick it as a target.

## Development and testing

- Bridge (TypeScript): `cd proton_drive_bridge/app && bun install && bun run check-types && bun test`
- Integration (Python): `ruff check custom_components tests && pytest tests/`

See **[`TESTING.md`](TESTING.md)** for running the automated tests (including without a local Bun install) and for installing both parts on Home Assistant from local files to run a real backup. See [`CONTRIBUTING.md`](CONTRIBUTING.md) for the project layout and [`proton_drive_bridge/DOCS.md`](proton_drive_bridge/DOCS.md) for the app.

## License

[MIT](LICENSE). The vendored Proton account module under `proton_drive_bridge/app/vendor` is MIT licensed by Proton AG; see its `LICENSE.md`. Use of Proton's hosted services remains subject to Proton's own terms.
