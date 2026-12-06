# Proton Drive Bridge

This app runs the official [Proton Drive SDK](https://github.com/ProtonDriveApps/sdk) and exposes a minimal, token-protected HTTP **file-store** API on Home Assistant's internal network. Home Assistant integrations use it to store files in your Proton Drive; the **Proton Drive Backup** integration uses it to store backups. The app itself has no backup-specific logic. It can hold several Proton sessions at once, and a single session can be shared by multiple backup agents, so you can back up to more than one Proton account and reuse a sign-in across agents.

All Proton account access and all encryption happen with the official [Proton Drive SDK](https://github.com/ProtonDriveApps/sdk). Your Proton password is entered on Proton's own website during sign-in and is never sent to Home Assistant or stored by this application.

> This is a third-party application not officially supported by Proton.

## Configuration

| Option | Default | Description |
| --- | --- | --- |
| `api_token` | _(created by the app)_ | Token the integration uses to authenticate to the bridge. The app creates it on the first start and passes it to Home Assistant through discovery, so you never have to enter it there. To create a new token, clear the field, save and restart the app. A token you type in yourself is replaced. Keep it secret. |
| `log_level` | `info` | One of `debug`, `info`, `warning`, `error`. Use `debug` when troubleshooting. |
| `permanently_delete` | `true` | When `true`, files removed through this app are deleted permanently and free up Proton Drive storage right away. When `false` they are only moved to the Proton Drive trash. |

Example:

```yaml
log_level: info
permanently_delete: true
```

## Setup

This app only runs the bridge. Home Assistant uses it through the **Proton Drive Backup** integration, which you install separately, from the Marketplace (HACS before Home Assistant 2026.11).

1. Start the app. It creates its API token on the first start.
2. Install the integration: [open it in the Marketplace](https://my.home-assistant.io/redirect/hacs_repository/?owner=brianveltman&repository=home-assistant-proton-drive&category=integration), or go to **Settings → Marketplace**, select **Add from link** and enter `https://github.com/brianveltman/home-assistant-proton-drive`. Then install **Proton Drive Backup (unofficial)**. The repository is not in the Marketplace catalog yet, so adding it needs a GitHub connection, which the Marketplace asks you to set up.
3. Restart Home Assistant. A repair under **Settings → System → Repairs** reminds you and can restart it for you.
4. Home Assistant finds this app and offers to set up **Proton Drive** under **Settings → Devices & services**, with the bridge address and API token filled in. Select it, sign in to Proton in your browser when prompted, and pick the folder for backups.

To back up to another Proton account or folder as well, open the integration under **Settings → Devices & services** and select **Add service**. It connects to this app again without asking for the address and token, so you only choose the account and the folder.

Without the offer, add the integration by hand with **Add integration → Proton Drive (unofficial)**: enter the bridge URL from the app log (`Announced bridge at http://…:8099`) and the `api_token` value from the app's **Configuration** tab.

## Replacing the API token

Clear the `api_token` field on the app's **Configuration** tab, save and restart the app. The app creates a new token and passes it to Home Assistant, which updates its Proton Drive backup agents on its own. The old token stops working right away, so any other client of the bridge needs the new one. A backup agent that you set up by hand with a different bridge address asks you to re-authenticate: enter the new token there.

## How the backup integration stores backups

The app stores plain files; the layout below is the **Proton Drive Backup** integration's own convention. Backups are stored under **My files** in Proton Drive, in the folder you choose during setup (default `Home Assistant Backups`). Each backup is stored as two files:

- `<name>.tar` — the backup archive, uploaded exactly as Home Assistant produced it.
- `<name>.metadata.json` — the backup's metadata, used to list backups without downloading them.

You may rename the folder in Proton Drive, but do not rename or edit these files, or Home Assistant will no longer recognise the backups.

## Signing in again / signing out

The app keeps each Proton session as a file in `/data` (app storage). A session file holds the session tokens and the key password that unlocks your account's encryption keys, so whoever has a copy of it can use your Proton Drive. The file is readable by the app only and is left out of backups (see [Backups and restore](#backups-and-restore)). A session is signed out and deleted when the last backup agent using it is removed, so no stale sessions linger; removing one of several agents that share a session leaves the others working. Re-authenticate an agent from **Settings → Devices & services** if its session expires. Reinstalling or resetting the app clears all stored sessions.

## Backups and restore

A Home Assistant backup that includes this app never contains the Proton session files. This is fixed in the app and cannot be turned off, so a backup holds no Proton credentials wherever it is stored.

The price is one extra step after a restore. A restored app starts without Proton sessions, and Home Assistant asks you to re-authenticate each Proton Drive backup agent under **Settings → Devices & services**. Sign in to Proton again and the agent continues with the same account, folder and backups.

- **Sessions from before the restore stay signed in at Proton.** A restore replaces the app's storage without signing out, so those sessions remain valid until they expire. To end them sooner, revoke them under *Session management* in your Proton account settings ([Proton's instructions](https://proton.me/support/log-out-all-other-sessions)).
- **Backups made with app version 0.1.1 or older still contain session files.** Delete those backups, or revoke the session as described above and sign in again.
- **A backup still contains the API token**, as one of the app options. The token gives access to the bridge, not to Proton directly. Keep backup encryption turned on.

## Networking

The bridge listens on port `8099` inside the app network. You do not need to expose this port on your host: the integration reaches the bridge over Home Assistant's internal network using the app hostname. When you add the integration manually, the bridge URL is `http://<app-hostname>:8099`; for a locally installed app the hostname is `local-proton-drive-bridge` (so `http://local-proton-drive-bridge:8099`). Only enable the port mapping if you run Home Assistant on a different host than the app.

## Running outside Home Assistant (advanced)

The bridge is a plain container and can run next to a Home Assistant installation that cannot use apps (for example Home Assistant Container). Run the published image for your architecture, `ghcr.io/brianveltman/amd64-proton-drive-bridge` or `ghcr.io/brianveltman/aarch64-proton-drive-bridge`, tagged with the version of a [release](https://github.com/brianveltman/home-assistant-proton-drive/releases) (for example `:0.2.0`) or of a beta (for example `:0.3.0-beta.2`), or build the image from `proton_drive_bridge/`. Run it with:

- `BRIDGE_PORT` — port to listen on (default `8099`).
- `BRIDGE_DATA_DIR` — directory for the session and client id (mount a volume to persist it; default `/data`).
- `BRIDGE_LOG_LEVEL` — `debug` | `info` | `warning` | `error`.
- `BRIDGE_PERMANENTLY_DELETE` — `true` or `false`.

The bridge creates its API token on the first start and keeps it in the file `api-token` in the data directory; `BRIDGE_API_TOKEN` is no longer used. Read the token with `docker exec <container> cat /data/api-token`, then add the **Proton Drive Backup** integration manually and point it at `http://<host>:8099` with that token. To replace the token, delete the file, restart the container and re-authenticate the backup agents with the new one.

If you back up the data directory yourself, leave out the files whose name starts with `proton-session`. They hold the Proton sessions.

## Beta versions

Every change is published as a beta of the app and of the integration before it is released. A beta such as `0.3.1-beta.2` is a preview of release 0.3.1. Use the betas of the two parts together:

- **App:** add `https://github.com/brianveltman/home-assistant-proton-drive#beta` as a repository in the app store ([add it to your Home Assistant](https://my.home-assistant.io/redirect/supervisor_add_addon_repository/?repository_url=https%3A%2F%2Fgithub.com%2Fbrianveltman%2Fhome-assistant-proton-drive%23beta)) and install **Proton Drive Bridge beta (unofficial)**. It is a separate app next to the stable one, with its own Proton sign-ins and API token, and Home Assistant discovers it the same way.
- **Integration:** go to **Settings → Devices & services → Marketplace** and open the device of this repository. Enable its **Pre-release** entity, which is disabled by default, and turn the switch on. The Marketplace then offers the newest beta as an update; restart Home Assistant after installing it. HACS, before Home Assistant 2026.11, has the same switch. Turn it off to get only releases again.

A beta can have bugs that the release fixes; please report them on [GitHub](https://github.com/brianveltman/home-assistant-proton-drive/issues).

## Troubleshooting

- **Home Assistant does not offer to set up Proton Drive.** The app log line `Announced bridge at http://…:8099 to Home Assistant` shows that the app reached Home Assistant. If the Home Assistant log (**Settings → System → Logs**) then says `Cannot find integration proton_drive`, the integration is not installed: install it (see [Setup](#setup)) and restart Home Assistant. If you ignored the offer before, show the ignored integrations on **Settings → Devices & services** and stop ignoring it. A Proton Drive entry that already exists for this app gets a new API token without a new offer.
- **The integration says it cannot connect.** Check the app is running and that the URL matches the app's address and the token matches `api_token` on the app's **Configuration** tab.
- **The integration asks to re-authenticate.** The Proton session expired or was revoked, or the app was restored from a backup or reinstalled and no longer has it. Open the integration and follow the sign-in prompt again.
- **Uploads fail with a rate-limit error.** Proton applies the same rate limits to third-party clients as to its own apps. Avoid running many simultaneous backups to Proton Drive.

Set `log_level: debug` and check the app log for details.
