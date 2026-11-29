"""Config flow for the Proton Drive Backup integration."""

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
    SOURCE_RECONFIGURE,
    ConfigFlow,
    ConfigFlowResult,
)
from homeassistant.const import CONF_URL
from homeassistant.core import callback
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from homeassistant.helpers.service_info.hassio import HassioServiceInfo

from .api import (
    AccountInfo,
    BridgeAuthError,
    BridgeConnectionError,
    BridgeError,
    ProtonDriveBridgeClient,
    SessionStatus,
    SignInAttempt,
)
from .const import (
    CONF_ACCOUNT_EMAIL,
    CONF_ACCOUNT_ID,
    CONF_API_TOKEN,
    CONF_FOLDER,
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
STEP_FOLDER_SCHEMA = vol.Schema({vol.Required(CONF_FOLDER, default=DEFAULT_FOLDER): str})

# Extra time granted on top of the validity of Proton's sign-in code.
SIGN_IN_GRACE_SECONDS = 30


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
        self._folder: str = DEFAULT_FOLDER
        self._account: AccountInfo | None = None
        self._existing_account: AccountInfo | None = None
        self._sign_in_attempt: SignInAttempt | None = None
        self._sign_in_task: asyncio.Task[AccountInfo] | None = None
        self._sign_in_error: str | None = None
        self._discovery_name: str | None = None

    # ------------------------------------------------------------------
    # Helpers
    # ------------------------------------------------------------------

    def _make_client(self, url: str, api_token: str) -> ProtonDriveBridgeClient:
        """Create a bridge client."""
        return ProtonDriveBridgeClient(async_get_clientsession(self.hass), url, api_token)

    @property
    def _client(self) -> ProtonDriveBridgeClient:
        """Return a client for the bridge chosen in this flow."""
        assert self._url is not None and self._api_token is not None
        return self._make_client(self._url, self._api_token)

    async def _async_validate_bridge(
        self, url: str, api_token: str
    ) -> tuple[dict[str, str], dict[str, str], SessionStatus | None]:
        """Check that the bridge is reachable and accepts the API token."""
        errors: dict[str, str] = {}
        placeholders: dict[str, str] = {}
        status: SessionStatus | None = None
        client = self._make_client(url, api_token)
        try:
            await client.async_health()
            status = await client.async_session_status()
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
        return errors, placeholders, status

    async def _async_after_bridge(self, status: SessionStatus) -> ConfigFlowResult:
        """Continue once the bridge connection is validated."""
        self._existing_account = status.account if status.signed_in else None
        if self._existing_account is not None:
            return await self.async_step_account()
        return await self.async_step_sign_in()

    async def _async_after_sign_in(self) -> ConfigFlowResult:
        """Continue once a Proton account is available."""
        if self.source in (SOURCE_REAUTH, SOURCE_RECONFIGURE):
            return await self._async_finish()
        return await self.async_step_folder()

    async def _async_finish(self) -> ConfigFlowResult:
        """Create or update the config entry."""
        assert self._account is not None
        assert self._url is not None and self._api_token is not None
        data = {
            CONF_URL: self._url,
            CONF_API_TOKEN: self._api_token,
            CONF_FOLDER: self._folder,
            CONF_ACCOUNT_ID: self._account.uid,
            CONF_ACCOUNT_EMAIL: self._account.email,
        }
        await self.async_set_unique_id(self._account.uid)
        placeholders = {"email": self._account.email}

        if self.source == SOURCE_REAUTH:
            self._abort_if_unique_id_mismatch(
                reason="wrong_account", description_placeholders=placeholders
            )
            return self.async_update_reload_and_abort(self._get_reauth_entry(), data=data)

        if self.source == SOURCE_RECONFIGURE:
            self._abort_if_unique_id_mismatch(
                reason="wrong_account", description_placeholders=placeholders
            )
            return self.async_update_reload_and_abort(
                self._get_reconfigure_entry(), data=data, title=self._account.email
            )

        self._abort_if_unique_id_configured()
        return self.async_create_entry(title=self._account.email, data=data)

    # ------------------------------------------------------------------
    # User flow
    # ------------------------------------------------------------------

    async def async_step_user(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Ask for the bridge address and token."""
        errors: dict[str, str] = {}
        placeholders: dict[str, str] = {}
        if user_input is not None:
            try:
                url = normalize_url(user_input[CONF_URL])
            except InvalidUrl:
                errors[CONF_URL] = "invalid_url"
            else:
                self._async_abort_entries_match({CONF_URL: url})
                api_token = user_input[CONF_API_TOKEN].strip()
                errors, placeholders, status = await self._async_validate_bridge(url, api_token)
                if not errors and status is not None:
                    self._url = url
                    self._api_token = api_token
                    return await self._async_after_bridge(status)

        return self.async_show_form(
            step_id="user",
            data_schema=self.add_suggested_values_to_schema(STEP_USER_SCHEMA, user_input),
            errors=errors,
            description_placeholders=placeholders,
        )

    async def async_step_account(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Let the user keep the account the bridge is signed in with."""
        assert self._existing_account is not None
        return self.async_show_menu(
            step_id="account",
            menu_options=["keep_account", "sign_in"],
            description_placeholders={"email": self._existing_account.email},
        )

    async def async_step_keep_account(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Use the account the bridge is already signed in with."""
        self._account = self._existing_account
        return await self._async_after_sign_in()

    async def async_step_sign_in(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Sign in to Proton in the browser and wait for completion."""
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
            self._account = task.result()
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

    async def _async_wait_for_sign_in(self, attempt: SignInAttempt) -> AccountInfo:
        """Poll the bridge until Proton handed over the session."""
        client = self._client
        deadline = monotonic() + attempt.expires_in + SIGN_IN_GRACE_SECONDS
        while monotonic() < deadline:
            try:
                status = await client.async_sign_in_status(attempt.id)
            except BridgeError as err:
                raise SignInFailed(str(err)) from err
            if status.status == "done" and status.account is not None:
                return status.account
            if status.status == "error":
                raise SignInFailed(status.error or status.code or "unknown")
            await asyncio.sleep(SIGN_IN_POLL_INTERVAL)
        raise SignInFailed("timeout")

    async def async_step_folder(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Ask for the Proton Drive folder."""
        assert self._account is not None
        errors: dict[str, str] = {}
        if user_input is not None:
            try:
                self._folder = normalize_folder(user_input[CONF_FOLDER])
            except ValueError:
                errors[CONF_FOLDER] = "invalid_folder"
            else:
                return await self._async_finish()

        return self.async_show_form(
            step_id="folder",
            data_schema=self.add_suggested_values_to_schema(
                STEP_FOLDER_SCHEMA, user_input or {CONF_FOLDER: self._folder}
            ),
            errors=errors,
            description_placeholders={"email": self._account.email},
        )

    # ------------------------------------------------------------------
    # Supervisor discovery
    # ------------------------------------------------------------------

    async def async_step_hassio(self, discovery_info: HassioServiceInfo) -> ConfigFlowResult:
        """Handle discovery of the bridge add-on."""
        config = discovery_info.config
        try:
            url = normalize_url(str(config.get("url") or f"http://{config['host']}:{config['port']}"))
            api_token = str(config[CONF_API_TOKEN])
        except (KeyError, InvalidUrl):
            return self.async_abort(reason="discovery_invalid")

        for entry in self._async_current_entries(include_ignore=False):
            if entry.data.get(CONF_URL) != url:
                continue
            if entry.data.get(CONF_API_TOKEN) != api_token:
                # The add-on token changed; keep the entry working.
                self.hass.config_entries.async_update_entry(
                    entry, data={**entry.data, CONF_API_TOKEN: api_token}
                )
                self.hass.config_entries.async_schedule_reload(entry.entry_id)
            return self.async_abort(reason="already_configured")

        # Temporary unique ID to de-duplicate discovery flows for one bridge;
        # replaced by the Proton account ID when the flow finishes.
        await self.async_set_unique_id(url, raise_on_progress=True)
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
            errors, error_placeholders, status = await self._async_validate_bridge(
                self._url, self._api_token
            )
            placeholders |= error_placeholders
            if not errors and status is not None:
                return await self._async_after_bridge(status)

        return self.async_show_form(
            step_id="hassio_confirm", errors=errors, description_placeholders=placeholders
        )

    # ------------------------------------------------------------------
    # Re-authentication
    # ------------------------------------------------------------------

    async def async_step_reauth(self, entry_data: Mapping[str, Any]) -> ConfigFlowResult:
        """Handle re-authentication."""
        self._url = entry_data[CONF_URL]
        self._api_token = entry_data[CONF_API_TOKEN]
        self._folder = entry_data.get(CONF_FOLDER, DEFAULT_FOLDER)
        return await self.async_step_reauth_confirm()

    async def async_step_reauth_confirm(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Confirm the bridge details and sign in again if needed."""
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
                errors, error_placeholders, status = await self._async_validate_bridge(
                    url, api_token
                )
                placeholders |= error_placeholders
                if not errors and status is not None:
                    self._url = url
                    self._api_token = api_token
                    if (
                        status.signed_in
                        and status.account is not None
                        and status.account.uid == entry.unique_id
                    ):
                        self._account = status.account
                        return await self._async_finish()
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
    # Reconfiguration
    # ------------------------------------------------------------------

    async def async_step_reconfigure(
        self, user_input: dict[str, Any] | None = None
    ) -> ConfigFlowResult:
        """Change the bridge address, token or folder."""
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
                errors, placeholders, status = await self._async_validate_bridge(url, api_token)
                if not errors and status is not None:
                    self._url = url
                    self._api_token = api_token
                    self._folder = folder
                    if status.signed_in and status.account is not None:
                        self._account = status.account
                        return await self._async_finish()
                    return await self.async_step_sign_in()

        schema = vol.Schema(
            {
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
        """Cancel a pending sign-in when the flow is abandoned."""
        if self._sign_in_task is not None and not self._sign_in_task.done():
            self._sign_in_task.cancel()
        if (
            self._sign_in_attempt is not None
            and self._account is None
            and self._url is not None
            and self._api_token is not None
        ):
            self.hass.async_create_task(self._async_cancel_sign_in(self._sign_in_attempt.id))

    async def _async_cancel_sign_in(self, attempt_id: str) -> None:
        """Cancel the sign-in on the bridge, ignoring failures."""
        try:
            await self._client.async_cancel_sign_in(attempt_id)
        except BridgeError as err:
            _LOGGER.debug("Could not cancel the Proton sign-in: %s", err)
