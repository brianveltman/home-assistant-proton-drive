# Changelog

<!--
  The release workflow adds the notes of each GitHub release here
  (.github/scripts/add-release-notes.sh). Write the notes in the draft release
  instead of in this file.
-->

## 0.3.2-beta.4

- No changes

## 0.3.1

**Full Changelog**: https://github.com/brianveltman/home-assistant-proton-drive/compare/v0.3.0...v0.3.1

## 0.3.0

### Breaking changes

- Automate API token generation and management (#12)

### Features

- Add beta and stable release workflows (#13)

## 0.2.0

- The app is installed from a prebuilt image (`ghcr.io/brianveltman/{arch}-proton-drive-bridge`) instead of being built on your device, so installing and updating it is faster.
- The app identifies itself to Proton by this project's GitHub repository, its release channel and the commit it was built from, as `external-drive-brianveltman_home_assistant_proton_drive@0.2.0-stable+<commit>` instead of `external-drive-home_assistant_backup@0.1.2-alpha`. Builds of a branch other than `main` report the `beta` channel. The app log shows the value at startup.
- The app is now named Proton Drive Bridge (unofficial).
- Updated the Proton Drive SDK (`@protontech/drive-sdk`) to 0.25.0.
- The app image is built on Bun 1.4.5, pinned by version and digest, instead of the newest Bun 1.x.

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
