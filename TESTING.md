# Testing

Two kinds of testing are covered here:

1. [Automated tests](#automated-tests) — unit tests, type-checking and linting for both parts.
2. [Testing on Home Assistant](#testing-on-home-assistant) — installing the integration and the app from local files (no git push, no published repository) and running a real backup to Proton Drive.

## Automated tests

### Bridge (TypeScript, Bun)

From `proton_drive_bridge/app`:

```bash
bun install          # once
bun run check-types  # tsc --noEmit
bun test
```

No local Bun? Run the same checks in the Bun image the app is built from (the `FROM` line of `proton_drive_bridge/Dockerfile`). Mount `proton_drive_bridge`, not `app` alone: the tests read the app manifest (`config.yaml`) next to it.

```bash
cd proton_drive_bridge
docker run --rm -v "$PWD":/bridge -w /bridge/app "$(sed -n 's/^FROM //p' Dockerfile)" \
  sh -c "bun install && bun run check-types && bun test"
```

### Integration (Python, pytest)

From the repository root, in a Python 3.13+ virtualenv:

```bash
pip install pytest-homeassistant-custom-component aioresponses ruff
ruff check custom_components tests
pytest tests/
```

## Testing on Home Assistant

Both parts install from local files, so you can test a build before publishing anything.
These steps target **Home Assistant OS / Supervised** (which can run apps). On other
installations the bridge runs as a plain container instead — see
[Running outside Home Assistant](proton_drive_bridge/DOCS.md#running-outside-home-assistant-advanced).

A change merged to `main` is published as a beta: the app on the `beta` branch, and the
integration as a GitHub pre-release. To test that build before you publish the release,
install the beta app and turn on the integration's **Pre-release** switch in the
Marketplace instead of using local files (see
[Beta versions](proton_drive_bridge/DOCS.md#beta-versions)).

### 1. Package the two parts

From the repository root:

```bash
# Integration -> /config/custom_components/proton_drive
tar --exclude '__pycache__' -czf proton_drive-integration.tgz -C custom_components proton_drive

# App -> /addons/proton_drive_bridge, without the `image` line of config.yaml, so that
# Supervisor builds this source instead of pulling the published image
staging=$(mktemp -d)
tar --exclude node_modules --exclude data --exclude _data -cf - proton_drive_bridge | tar -xf - -C "$staging"
sed -i.orig '/^image:/d' "$staging/proton_drive_bridge/config.yaml" && rm "$staging/proton_drive_bridge/config.yaml.orig"
tar -czf proton_drive-bridge-addon.tgz -C "$staging" proton_drive_bridge
```

### 2. Copy them onto the Home Assistant host

Install the **Samba share** or **Advanced SSH & Web Terminal** app to reach the `config`
and `addons` shares, then extract so that you end up with:

- `/config/custom_components/proton_drive/` (create `custom_components` if it does not exist)
- `/addons/proton_drive_bridge/`

With an SSH/terminal app:

```bash
tar -xzf proton_drive-integration.tgz -C /config/custom_components/
tar -xzf proton_drive-bridge-addon.tgz -C /addons/
```

### 3. Install the integration

Restart Home Assistant (**Settings → System → ⋮ → Restart Home Assistant**) so it loads the
new custom integration. A Core restart is enough, and it also reloads translations.

### 4. Install and configure the app

1. **Settings → Apps → App store → ⋮ → Reload**. A **Local apps** section now lists **Proton Drive Bridge**.
2. Open it and **Install**. Supervisor builds the image on the device; the first build downloads dependencies and takes a few minutes.
3. In **Configuration**, set `log_level: debug` for the first run and save. Leave `api_token` empty: the app creates it.
4. **Start** the app and open the **Log** tab. It should report the SDK version, `Created a new API token and saved it in the app options` and `No Proton sessions yet`. The **Configuration** tab now shows the token in `api_token`.

### 5. Connect the integration

Home Assistant usually discovers the app and offers a **Proton Drive Backup** entry under
**Settings → Devices & services → Configure**. If it does not appear, add it manually with
**Add integration → Proton Drive Backup** and enter:

- **URL:** `http://local-proton-drive-bridge:8099` (the app's internal hostname; no port mapping needed)
- **API token:** the `api_token` value from the app's **Configuration** tab

Then open the **Sign in at Proton** link shown in the dialog, complete the login on Proton's
own site (two-factor, passkeys and two-password accounts all work), and choose the folder for
backups (default `Home Assistant Backups`). The dialog continues on its own once you have signed in.

### 6. Run a backup

**Settings → System → Backups** → create a backup with the **Proton Drive** location selected,
and watch the app log. In the Proton Drive web app, the chosen folder should then contain
`<name>.tar` and `<name>.metadata.json`. Exercise download/restore and delete from the same
screen to cover the rest of the agent.

### 7. Check that sessions stay out of backups

The app manifest keeps the session files out of backups (`backup_exclude`). The automated tests cover the manifest and the bridge. To see the result on a real system:

1. Create a backup that includes the **Proton Drive Bridge** app and download it. An encrypted backup has to be decrypted before its archives can be opened.
2. Extract it. The app's part is the archive named after the app's slug, `local_proton_drive_bridge.tar.gz` for a local install.
3. In that archive, `data/` holds `options.json` and `client-uid.json`, and no file whose name starts with `proton-session`.
4. Restore the backup. The app log reports `No Proton sessions yet`, the agent asks for re-authentication under **Settings → Devices & services**, and it lists the same backups again once you have signed in.

### Re-deploying a change

- **Integration change:** replace `/config/custom_components/proton_drive/` and **restart Home Assistant**. Translations are only reloaded on restart.
- **App (bridge) change:** replace `/addons/proton_drive_bridge/` with a new package from step 1, then use the app's **⋮ → Rebuild** (not Restart) so Supervisor rebuilds the image from the new source. The Proton session in the app's `/data` is preserved, so you do not need to sign in again.
- **App manifest change:** an installed app keeps the `config.yaml` it was installed with, including `backup_exclude`. Reload the app store first (as in step 4), then rebuild. If the `version` changed, Supervisor offers an **Update** and refuses to rebuild.

### Optional: smoke-test the bridge without Home Assistant

The bridge is a plain container, so you can exercise the Proton path on any machine with Docker:

```bash
cd proton_drive_bridge
docker build -t proton-drive-bridge \
  --build-arg BRIDGE_BUILD_COMMIT="$(git rev-parse HEAD)" .
docker run --rm -p 8099:8099 \
  -v "$PWD/app/data":/data proton-drive-bridge
```

The bridge creates its API token on the first start and writes it to `app/data/api-token`; `TOKEN=$(cat app/data/api-token)` puts it in a shell variable. `app/data` is git-ignored (it is also what `bun run dev` uses). Once you sign in it holds a
live Proton session (tokens and the key password) in `proton-session-<id>.json`, so never
commit or share that directory. When you are done, sign the session out with
`DELETE /api/v1/sessions/<session_id>` rather than only deleting the file.

Then, against `http://localhost:8099`:

- `GET /api/v1/health` — no token required.
- `POST /api/v1/sessions/sign-in` with header `Authorization: Bearer $TOKEN` → open the returned `sign_in_url`, sign in, then poll `GET /api/v1/sessions/sign-in/<id>` until it reports `done` (the response then includes a `session_id`).
- List files for that session with `GET /api/v1/sessions/<session_id>/files?path=Test`. Each session is one Proton account; sign in again for another.

This is the quickest way to confirm Proton sign-in and the SDK in isolation, before involving Home Assistant.
