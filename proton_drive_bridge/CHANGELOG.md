# Changelog

## Unreleased

- Security: the app now creates its own API token (256 random bits) and keeps it in the `api_token` option, where the Configuration tab shows it. Tokens you set yourself are no longer supported: on the first start after this update the app replaces yours with a new one. Home Assistant receives the new token through discovery and updates its Proton Drive backup agents on its own. Scripts or other clients of the bridge need the new token from the Configuration tab, and a backup agent set up by hand with a different bridge address asks you to re-authenticate with it.
- To replace the API token, clear the `api_token` field, save and restart the app.
- Running the bridge as a plain container: `BRIDGE_API_TOKEN` is no longer used. The bridge keeps its token in the file `api-token` in its data directory; enter that token in Home Assistant.

## 0.1.2

- Security: Proton session files are no longer part of Home Assistant backups that include the app. After you restore the app from a backup, re-authenticate each Proton Drive backup agent to sign in again. Backups made with earlier versions still contain the session files.
- A session the app does not hold is now reported as not signed in, so Home Assistant asks you to sign in again. This is the state after the app was restored from a backup, reinstalled or reset. Before, it was reported as not found, and the backup agent kept retrying without asking. The session state reads `signed_in: false`, and the other session routes answer 401 with the code `unknown_session`.

## 0.1.1

- Security: a browser sign-in that is cancelled while Proton completes it no longer leaves a signed-in session on the bridge. The session of a sign-in is now kept in memory until the sign-in succeeds, and a session Proton already issued for a cancelled or failed sign-in is revoked.
- Security: key material and credentials (armored OpenPGP blocks, recovery secrets, tokens, key passwords) are removed from every log line. A user key that cannot be unlocked no longer puts its private key block and recovery secret into the app log.
- Folder listings inline at most 16 MiB of file content in total, and accept `inline_suffix` to inline only files whose name ends with it. Files beyond the limit are still listed, without content.
- Updated the vendored Proton account module to the latest upstream version (Proton Drive SDK commit `79263436`), which moves the bridge's HTTP client from ky 1 to ky 2.

## 0.1.0

- Initial release: the Proton Drive Bridge app, built on `@protontech/drive-sdk` 0.24.0 — a generic, multi-session Proton Drive file store (each session addressed by id and shareable across backup agents) with browser-based sign-in, file upload/download/list/delete, folder management, and Supervisor discovery.
