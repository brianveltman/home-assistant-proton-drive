"""Config flow for the Proton Drive Backup integration.

Each config entry is one backup agent bound to a Proton session on the bridge. A
session can be reused across several agents or signed in fresh per agent; the
entry's own id is its stable identity (no unique_id is set), while the bound
session id lives in the entry data and is replaced on re-authentication. A
session is torn down on the bridge only once the last agent using it is gone, so
no stale sessions linger.

Only the first agent asks for the bridge address and API token. Adding another
reuses the bridge of the existing agents, with an option to connect to a
different bridge instead.
"""

from __future__ import annotations

import asyncio
from collections.abc import Mapping
import logging
from time import monotonic
from typing import Any
from urllib.parse import urlparse

import voluptuous as vol

from homeassistant.config_entries import (
    SOURCE_REAUTH,
    ConfigEntryState,
    ConfigFlow,
    ConfigFlowResult,
)
from homeassistant.const import CONF_NAME, CONF_URL
from homeassistant.core import callback
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from homeassistant.helpers.selector import (
    SelectOptionDict,
    SelectSelector,
    SelectSelectorConfig,
    SelectSelectorMode,
)
from homeassistant.helpers.service_info.hassio import HassioServiceInfo

from . import session_in_use
from .api import (
    AccountInfo,
    BridgeAuthError,
    BridgeConnectionError,
    BridgeError,
    ProtonDriveBridgeClient,
    SessionSummary,
    SignInAttempt,
)
from .const import (
    CONF_ACCOUNT_EMAIL,
    CONF_ACCOUNT_ID,
    CONF_API_TOKEN,
    CONF_FOLDER,
    CONF_SESSION_ID,
    DEFAULT_FOLDER,
    DOMAIN,
    SIGN_IN_POLL_INTERVAL,
)

_LOGGER = logging.getLogger(__name__)

STEP_USER_SCHEMA = vol.Schema(
    {
        vol.Required(CONF_URL): str,
        vol.Required(CONF_API_TOKEN): str,
    }
)

# Extra time granted on top of the validity of Proton's sign-in code.
SIGN_IN_GRACE_SECONDS = 30

# Field and sentinel for the "reuse a session or sign in fresh" choice.
CONF_PICK_SESSION = "session"
NEW_SESSION = "__new__"

# Field for the choice between the bridges of the existing agents, and the
# sentinel for connecting to a different bridge (offered by both choices).
CONF_PICK_BRIDGE = "bridge"
OTHER_BRIDGE = "__other_bridge__"
OTHER_BRIDGE_LABEL = "Connect to a different bridge"


class SignInFailed(Exception):
    """The browser sign-in did not complete."""


class InvalidUrl(ValueError):
    """The bridge URL is not usable."""


def normalize_url(value: str) -> str:
    """Normalize the bridge URL and validate its shape."""
    url = value.strip().rstrip("/")
    if "://" not in url:
        url = f"http://{url}"
    parsed = urlparse(url)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise InvalidUrl(value)
    return url


def normalize_folder(value: str) -> str:
    """Normalize a folder path like `Home Assistant/Backups`."""
    parts = [part.strip() for part in value.strip().split("/")]
    parts = [part for part in parts if part]
    if not parts or any(part in (".", "..") for part in parts):
        raise ValueError(value)
    return "/".join(parts)


class ProtonDriveConfigFlow(ConfigFlow, domain=DOMAIN):
    """Handle the config flow for Proton Drive Backup."""

    VERSION = 1
    MINOR_VERSION = 1

    def __init__(self) -> None:
        """Initialize the flow."""
        self._url: str | None = None
        self._api_token: str | None = None
        self._session_id: str | None = None
        # A session this flow signed in fresh (not a reused one). Cleared once it
        # is attached to an entry; used to tidy it up if the flow is abandoned.
        self._created_session_id: str | None = None
        self._account: AccountInfo | None = None
        self._name: str | None = None
        self._folder: str = DEFAULT_FOLDER
        self._sign_in_attempt: SignInAttempt | None = None
        self._sign_in_task: asyncio.Task[tuple[str, AccountInfo]] | None = None
        self._sign_in_error: str | None = None
        self._discovery_name: str | None = None
        # The user chose to enter a bridge instead of reusing a known one.
        self._enter_bridge = False
        # The bridge was taken from the existing agents without asking, so the
        # account choice also offers to connect to a different bridge.
        self._offer_other_bridge = False

    # ------------------------------------------------------------------
    # Helpers
    # ------------------------------------------------------------------

    def _make_client(
        self, url: str, api_token: str, session_id: str | None = None
    ) -> ProtonDriveBridgeClient:
        """Create a bridge client."""
        return ProtonDriveBridgeClient(
            async_get_clientsession(self.hass), url, api_token, session_id
        )

    @property
    def _client(self) -> ProtonDriveBridgeClient:
        """Return a client for bridge-global operations (health, sign-in)."""
        assert self._url is not None and self._api_token is not None
        return self._make_client(self._url, self._api_token)

    async def _async_validate_bridge(
        self, url: str, api_token: str
    ) -> tuple[dict[str, str], dict[str, str]]:
        """Check that the bridge is reachable and accepts the API token."""
        errors: dict[str, str] = {}
        placeholders: dict[str, str] = {}
        client = self._make_client(url, api_token)
        try:
            await client.async_health()
        except BridgeAuthError:
            errors[CONF_API_TOKEN] = "invalid_api_token"
        except BridgeConnectionError:
            errors["base"] = "cannot_connect"
        except BridgeError as err:
            errors["base"] = "bridge_error"
            placeholders["error"] = str(err)
        except Exception:
            _LOGGER.exception("Unexpected error while validating the bridge")
            errors["base"] = "unknown"
        return errors, placeholders

    async def _async_sign_out_session(self, session_id: str) -> None:
        """Best-effort sign-out of a now-replaced session on the bridge."""
        assert self._url is not None and self._api_token is not None
        try:
            await self._make_client(self._url, self._api_token, session_id).async_sign_out()
        except BridgeError as err:
            _LOGGER.debug("Could not sign out replaced session %s: %s", session_id, err)

    async def _async_after_sign_in(self) -> ConfigFlowResult:
        """Continue once a new session and its account are available."""
        assert self._account is not None
        if self.source == SOURCE_REAUTH:
            entry = self._get_reauth_entry()
            if self._account.uid != entry.data.get(CONF_ACCOUNT_ID):
                if self._session_id is not None:
                    await self._async_sign_out_session(self._session_id)
                self._created_session_id = None
                return self.async_abort(
                    reason="wrong_account", description_placeholders={"email": self._account.email}
                )
            return await self._async_finish()
        return await self.async_step_details()

    async def _async_finish(self) -> ConfigFlowResult:
        """Create a new entry, or update the one being re-authenticated."""
        assert self._account is not None
        assert self._url is not None and self._api_token is not None
        assert self._session_id is not None

        if self.source == SOURCE_REAUTH:
            entry = self._get_reauth_entry()
            old_session = entry.data.get(CONF_SESSION_ID)
            data = {
                **entry.data,
                CONF_URL: self._url,
                CONF_API_TOKEN: self._api_token,
                CONF_SESSION_ID: self._session_id,
                CONF_ACCOUNT_ID: self._account.uid,
                CONF_ACCOUNT_EMAIL: self._account.email,
            }
            result = self.async_update_reload_and_abort(entry, data=data)
            # The entry now points at the new session; sign the old one out only
            # if no other agent still shares it.
            self._created_session_id = None
            if (
                old_session
                and old_session != self._session_id
                and not session_in_use(self.hass, old_session, exclude_entry_id=entry.entry_id)
            ):
                await self._async_sign_out_session(old_session)
            return result

        self._created_session_id = None
        return self.async_create_entry(
            title=self._name or self._account.email,
            data={
                CONF_URL: self._url,
                CONF_API_TOKEN: self._api_token,
                CONF_SESSION_ID: self._session_id,
                CONF_FOLDER: self._folder,
                CONF_ACCOUNT_ID: self._account.uid,
                CONF_ACCOUNT_EMAIL: self._account.email,
            },
        )

    # ------------------------------------------------------------------
    # User flow
    # ------------------------------------------------------------------

    async def async_step_user(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Reuse the bridge of the existing agents, or ask for its address and token."""
        if user_input is None and not self._enter_bridge:
            bridges = self._async_known_bridges()
            if len(bridges) > 1:
                return await self.async_step_pick_bridge()
            if bridges:
                url, api_token = next(iter(bridges.items()))
                return await self._async_reuse_bridge(url, api_token, offer_other_bridge=True)

        errors: dict[str, str] = {}
        placeholders: dict[str, str] = {}
        if user_input is not None:
            try:
                url = normalize_url(user_input[CONF_URL])
            except InvalidUrl:
                errors[CONF_URL] = "invalid_url"
            else:
                api_token = user_input[CONF_API_TOKEN].strip()
                errors, placeholders = await self._async_validate_bridge(url, api_token)
                if not errors:
                    self._url = url
                    self._api_token = api_token
                    return await self.async_step_pick_session()

        return self._async_show_bridge_form(user_input, errors, placeholders)

    @callback
    def _async_show_bridge_form(
        self,
        values: Mapping[str, Any] | None,
        errors: dict[str, str],
        placeholders: dict[str, str],
    ) -> ConfigFlowResult:
        """Ask for the bridge address and API token, filled in with `values`."""
        return self.async_show_form(
            step_id="user",
            data_schema=self.add_suggested_values_to_schema(STEP_USER_SCHEMA, values),
            errors=errors,
            description_placeholders=placeholders,
        )

    @callback
    def _async_known_bridges(self) -> dict[str, str]:
        """Return the bridges the existing agents use, each with its API token.

        Discovery keeps the agents of one bridge on the same token. Should they
        differ anyway, a loaded agent's token wins, then the newest agent's.
        """
        entries = sorted(
            self._async_current_entries(include_ignore=False),
            key=lambda entry: (entry.state is ConfigEntryState.LOADED, entry.modified_at),
            reverse=True,
        )
        bridges: dict[str, str] = {}
        for entry in entries:
            url = entry.data.get(CONF_URL)
            api_token = entry.data.get(CONF_API_TOKEN)
            if url and api_token:
                bridges.setdefault(url, api_token)
        return bridges

    async def _async_reuse_bridge(
        self, url: str, api_token: str, *, offer_other_bridge: bool
    ) -> ConfigFlowResult:
        """Continue on the bridge of existing agents without asking for it.

        If the bridge is unreachable or rejects the stored token, ask for the
        address and token after all, filled in with the stored ones.
        """
        errors, placeholders = await self._async_validate_bridge(url, api_token)
        if errors:
            return self._async_show_bridge_form(
                {CONF_URL: url, CONF_API_TOKEN: api_token}, errors, placeholders
            )
        self._url = url
        self._api_token = api_token
        self._offer_other_bridge = offer_other_bridge
        return await self.async_step_pick_session()

    async def _async_enter_other_bridge(self) -> ConfigFlowResult:
        """Ask for the address and token of a bridge instead of reusing one."""
        self._enter_bridge = True
        self._offer_other_bridge = False
        return await self.async_step_user()

    async def async_step_pick_bridge(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Choose between the bridges of the existing agents, or a different one."""
        bridges = self._async_known_bridges()
        if user_input is not None:
            choice = user_input[CONF_PICK_BRIDGE]
            if choice in bridges:
                return await self._async_reuse_bridge(
                    choice, bridges[choice], offer_other_bridge=False
                )
            # A different bridge, or one whose agents were removed meanwhile.
            return await self._async_enter_other_bridge()

        options = [SelectOptionDict(value=url, label=url) for url in bridges]
        options.append(SelectOptionDict(value=OTHER_BRIDGE, label=OTHER_BRIDGE_LABEL))
        schema = vol.Schema(
            {
                vol.Required(CONF_PICK_BRIDGE, default=options[0]["value"]): SelectSelector(
                    SelectSelectorConfig(options=options, mode=SelectSelectorMode.LIST)
                )
            }
        )
        return self.async_show_form(step_id="pick_bridge", data_schema=schema)

    async def async_step_pick_session(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Reuse a Proton session already on the bridge, or sign in a new one.

        A session can back several agents, so a signed-in account can be shared
        instead of signing in again. With no reusable session we go straight to a
        browser sign-in, unless the form also offers a different bridge.
        """
        if user_input is not None and user_input[CONF_PICK_SESSION] == OTHER_BRIDGE:
            return await self._async_enter_other_bridge()

        try:
            sessions = await self._client.async_list_sessions()
        except BridgeError as err:
            _LOGGER.debug("Could not list bridge sessions, signing in fresh: %s", err)
            return await self.async_step_sign_in()

        reusable: dict[str, SessionSummary] = {
            session.session_id: session for session in sessions if session.account is not None
        }
        if not reusable and not self._offer_other_bridge:
            return await self.async_step_sign_in()

        if user_input is not None:
            choice = user_input[CONF_PICK_SESSION]
            summary = reusable.get(choice)
            if summary is None or summary.account is None:
                # "Sign in to a new account", or a session that vanished meanwhile.
                return await self.async_step_sign_in()
            self._session_id = summary.session_id
            self._account = summary.account
            return await self.async_step_details()

        options = [
            SelectOptionDict(value=session_id, label=summary.account.email)
            for session_id, summary in reusable.items()
            if summary.account is not None
        ]
        options.append(
            SelectOptionDict(value=NEW_SESSION, label="Sign in to a new Proton account")
        )
        if self._offer_other_bridge:
            options.append(SelectOptionDict(value=OTHER_BRIDGE, label=OTHER_BRIDGE_LABEL))
        schema = vol.Schema(
            {
                vol.Required(CONF_PICK_SESSION, default=NEW_SESSION): SelectSelector(
                    SelectSelectorConfig(options=options, mode=SelectSelectorMode.LIST)
                )
            }
        )
        assert self._url is not None
        return self.async_show_form(
            step_id="pick_session",
            data_schema=schema,
            description_placeholders={"url": self._url},
        )

    async def async_step_details(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Ask for a name for this agent and the Proton Drive folder."""
        assert self._account is not None
        errors: dict[str, str] = {}
        if user_input is not None:
            self._name = user_input[CONF_NAME].strip() or self._account.email
            try:
                self._folder = normalize_folder(user_input[CONF_FOLDER])
            except ValueError:
                errors[CONF_FOLDER] = "invalid_folder"
            else:
                return await self._async_finish()

        schema = vol.Schema(
            {
                vol.Required(CONF_NAME, default=self._account.email): str,
                vol.Required(CONF_FOLDER, default=DEFAULT_FOLDER): str,
            }
        )
        return self.async_show_form(
            step_id="details",
            data_schema=self.add_suggested_values_to_schema(schema, user_input),
            errors=errors,
            description_placeholders={"email": self._account.email},
        )

    # ------------------------------------------------------------------
    # Browser sign-in
    # ------------------------------------------------------------------

    async def async_step_sign_in(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Sign in to Proton in the browser and wait for a new session."""
        if self._sign_in_task is None:
            self._sign_in_error = None
            try:
                self._sign_in_attempt = await self._client.async_start_sign_in()
            except BridgeError as err:
                _LOGGER.warning("Could not start the Proton sign-in: %s", err)
                self._sign_in_error = str(err)
                return await self.async_step_sign_in_failed()
            self._sign_in_task = self.hass.async_create_task(
                self._async_wait_for_sign_in(self._sign_in_attempt), eager_start=False
            )

        assert self._sign_in_attempt is not None
        if not self._sign_in_task.done():
            return self.async_show_progress(
                step_id="sign_in",
                progress_action="wait_for_sign_in",
                description_placeholders={"url": self._sign_in_attempt.sign_in_url},
                progress_task=self._sign_in_task,
            )

        task, self._sign_in_task = self._sign_in_task, None
        try:
            self._session_id, self._account = task.result()
            self._created_session_id = self._session_id
        except SignInFailed as err:
            self._sign_in_error = str(err)
            return self.async_show_progress_done(next_step_id="sign_in_failed")
        except Exception:
            _LOGGER.exception("Unexpected error while waiting for the Proton sign-in")
            self._sign_in_error = "unknown"
            return self.async_show_progress_done(next_step_id="sign_in_failed")
        return self.async_show_progress_done(next_step_id="sign_in_done")

    async def async_step_sign_in_done(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Continue after a successful sign-in."""
        return await self._async_after_sign_in()

    async def async_step_sign_in_failed(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Show why the sign-in failed and offer to retry."""
        if user_input is not None:
            return await self.async_step_sign_in()
        return self.async_show_form(
            step_id="sign_in_failed",
            data_schema=vol.Schema({}),
            description_placeholders={"error": self._sign_in_error or "unknown"},
        )

    async def _async_wait_for_sign_in(self, attempt: SignInAttempt) -> tuple[str, AccountInfo]:
        """Poll the bridge until Proton handed over the new session."""
        client = self._client
        deadline = monotonic() + attempt.expires_in + SIGN_IN_GRACE_SECONDS
        while monotonic() < deadline:
            try:
                status = await client.async_sign_in_status(attempt.id)
            except BridgeError as err:
                raise SignInFailed(str(err)) from err
            if status.status == "done" and status.account is not None and status.session_id:
                return status.session_id, status.account
            if status.status == "error":
                raise SignInFailed(status.error or status.code or "unknown")
            await asyncio.sleep(SIGN_IN_POLL_INTERVAL)
        raise SignInFailed("timeout")

    # ------------------------------------------------------------------
    # Supervisor discovery
    # ------------------------------------------------------------------

    async def async_step_hassio(self, discovery_info: HassioServiceInfo) -> ConfigFlowResult:
        """Handle discovery of the bridge app (sets up the first agent)."""
        config = discovery_info.config
        try:
            url = normalize_url(str(config.get("url") or f"http://{config['host']}:{config['port']}"))
            api_token = str(config[CONF_API_TOKEN])
        except (KeyError, InvalidUrl):
            return self.async_abort(reason="discovery_invalid")

        existing = [
            entry
            for entry in self._async_current_entries(include_ignore=False)
            if entry.data.get(CONF_URL) == url
        ]
        if existing:
            # The bridge is already set up; keep tokens in sync and add more
            # accounts manually. Avoids auto-creating duplicates on restart.
            for entry in existing:
                if entry.data.get(CONF_API_TOKEN) != api_token:
                    self.hass.config_entries.async_update_entry(
                        entry, data={**entry.data, CONF_API_TOKEN: api_token}
                    )
                    self.hass.config_entries.async_schedule_reload(entry.entry_id)
            return self.async_abort(reason="already_configured")

        # Collapse concurrent discovery flows for the same bridge.
        await self.async_set_unique_id(f"bridge:{url}", raise_on_progress=True)
        self._url = url
        self._api_token = api_token
        self._discovery_name = discovery_info.name
        self.context["title_placeholders"] = {"name": discovery_info.name}
        return await self.async_step_hassio_confirm()

    async def async_step_hassio_confirm(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Confirm setting up the discovered bridge."""
        assert self._url is not None and self._api_token is not None
        errors: dict[str, str] = {}
        placeholders = {"addon": self._discovery_name or "Proton Drive Bridge"}
        if user_input is not None:
            errors, error_placeholders = await self._async_validate_bridge(
                self._url, self._api_token
            )
            placeholders |= error_placeholders
            if not errors:
                return await self.async_step_pick_session()

        return self.async_show_form(
            step_id="hassio_confirm", errors=errors, description_placeholders=placeholders
        )

    # ------------------------------------------------------------------
    # Re-authentication
    # ------------------------------------------------------------------

    async def async_step_reauth(self, entry_data: Mapping[str, Any]) -> ConfigFlowResult:
        """Handle re-authentication of an agent whose session expired."""
        self._url = entry_data[CONF_URL]
        self._api_token = entry_data[CONF_API_TOKEN]
        return await self.async_step_reauth_confirm()

    async def async_step_reauth_confirm(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Confirm the bridge details and sign in again for the same account."""
        entry = self._get_reauth_entry()
        errors: dict[str, str] = {}
        placeholders = {"email": entry.data.get(CONF_ACCOUNT_EMAIL, entry.title)}
        if user_input is not None:
            try:
                url = normalize_url(user_input[CONF_URL])
            except InvalidUrl:
                errors[CONF_URL] = "invalid_url"
            else:
                api_token = user_input[CONF_API_TOKEN].strip()
                errors, error_placeholders = await self._async_validate_bridge(url, api_token)
                placeholders |= error_placeholders
                if not errors:
                    self._url = url
                    self._api_token = api_token
                    return await self.async_step_sign_in()

        schema = vol.Schema(
            {
                vol.Required(CONF_URL, default=self._url): str,
                vol.Required(CONF_API_TOKEN, default=self._api_token): str,
            }
        )
        return self.async_show_form(
            step_id="reauth_confirm",
            data_schema=schema,
            errors=errors,
            description_placeholders=placeholders,
        )

    # ------------------------------------------------------------------
    # Reconfiguration (name, folder, bridge address) without re-signing in
    # ------------------------------------------------------------------

    async def async_step_reconfigure(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Change the agent name, folder, or bridge address."""
        entry = self._get_reconfigure_entry()
        errors: dict[str, str] = {}
        placeholders: dict[str, str] = {}
        if user_input is not None:
            try:
                url = normalize_url(user_input[CONF_URL])
            except InvalidUrl:
                errors[CONF_URL] = "invalid_url"
            try:
                folder = normalize_folder(user_input[CONF_FOLDER])
            except ValueError:
                errors[CONF_FOLDER] = "invalid_folder"
            if not errors:
                api_token = user_input[CONF_API_TOKEN].strip()
                name = user_input[CONF_NAME].strip() or entry.data.get(
                    CONF_ACCOUNT_EMAIL, entry.title
                )
                errors, placeholders = await self._async_validate_bridge(url, api_token)
                if not errors:
                    return self.async_update_reload_and_abort(
                        entry,
                        title=name,
                        data={
                            **entry.data,
                            CONF_URL: url,
                            CONF_API_TOKEN: api_token,
                            CONF_FOLDER: folder,
                        },
                    )

        schema = vol.Schema(
            {
                vol.Required(CONF_NAME, default=entry.title): str,
                vol.Required(CONF_URL, default=entry.data[CONF_URL]): str,
                vol.Required(CONF_API_TOKEN, default=entry.data[CONF_API_TOKEN]): str,
                vol.Required(CONF_FOLDER, default=entry.data.get(CONF_FOLDER, DEFAULT_FOLDER)): str,
            }
        )
        return self.async_show_form(
            step_id="reconfigure",
            data_schema=self.add_suggested_values_to_schema(schema, user_input),
            errors=errors,
            description_placeholders=placeholders,
        )

    # ------------------------------------------------------------------
    # Cleanup
    # ------------------------------------------------------------------

    @callback
    def async_remove(self) -> None:
        """Clean up a pending or orphaned sign-in when the flow ends."""
        if self._sign_in_task is not None and not self._sign_in_task.done():
            self._sign_in_task.cancel()
        if self._created_session_id is not None:
            # A fresh session was signed in but never attached to an entry.
            self.hass.async_create_task(
                self._async_discard_created_session(self._created_session_id)
            )
        elif self._sign_in_attempt is not None and self._session_id is None:
            # The sign-in never completed; cancel it (discards its pending session).
            self.hass.async_create_task(self._async_cancel_sign_in(self._sign_in_attempt.id))

    async def _async_cancel_sign_in(self, attempt_id: str) -> None:
        """Cancel the sign-in on the bridge, ignoring failures.

        The sign-in may have completed on the bridge just before the flow was
        closed, without this flow having seen it. Cancelling does nothing then,
        so the session it produced is deleted here unless an entry uses it.
        """
        client = self._client
        try:
            await client.async_cancel_sign_in(attempt_id)
            status = await client.async_sign_in_status(attempt_id)
        except BridgeError as err:
            _LOGGER.debug("Could not cancel the Proton sign-in: %s", err)
            return
        if status.status == "done" and status.session_id:
            await self._async_discard_created_session(status.session_id)

    async def _async_discard_created_session(self, session_id: str) -> None:
        """Delete a fresh session that no entry ended up using (never a reused one)."""
        if session_in_use(self.hass, session_id):
            return
        await self._async_sign_out_session(session_id)
