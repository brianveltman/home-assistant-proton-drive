"""The Proton Drive Backup integration."""

from __future__ import annotations

import logging

from homeassistant.config_entries import ConfigEntry
from homeassistant.const import CONF_URL
from homeassistant.core import HomeAssistant
from homeassistant.exceptions import ConfigEntryAuthFailed, ConfigEntryNotReady
from homeassistant.helpers.aiohttp_client import async_get_clientsession

from .api import (
    BridgeAuthError,
    BridgeConnectionError,
    BridgeError,
    ProtonDriveBridgeClient,
)
from .const import (
    CONF_ACCOUNT_ID,
    CONF_API_TOKEN,
    CONF_SESSION_ID,
    DATA_BACKUP_AGENT_LISTENERS,
    DOMAIN,
)

_LOGGER = logging.getLogger(__name__)

type ProtonDriveConfigEntry = ConfigEntry[ProtonDriveBridgeClient]


def session_in_use(
    hass: HomeAssistant, session_id: str, *, exclude_entry_id: str | None = None
) -> bool:
    """Return whether any config entry (other than the excluded one) uses a session.

    Sessions are shared: several backup agents may be bound to the same Proton
    session. A session is only torn down on the bridge once the last agent that
    references it is gone, so no stale sessions linger.
    """
    return any(
        entry.entry_id != exclude_entry_id
        and entry.data.get(CONF_SESSION_ID) == session_id
        for entry in hass.config_entries.async_entries(DOMAIN)
    )


async def async_setup_entry(hass: HomeAssistant, entry: ProtonDriveConfigEntry) -> bool:
    """Set up a Proton Drive backup agent from a config entry."""
    session_id = entry.data.get(CONF_SESSION_ID)
    if not session_id:
        # An entry without a bound session (e.g. created before multi-account);
        # re-authentication creates one.
        raise ConfigEntryAuthFailed(
            translation_domain=DOMAIN, translation_key="not_signed_in"
        )

    client = ProtonDriveBridgeClient(
        async_get_clientsession(hass),
        entry.data[CONF_URL],
        entry.data[CONF_API_TOKEN],
        session_id,
    )

    try:
        status = await client.async_session_status(verify=True)
    except BridgeAuthError as err:
        raise ConfigEntryAuthFailed(
            translation_domain=DOMAIN, translation_key="invalid_api_token"
        ) from err
    except BridgeConnectionError as err:
        raise ConfigEntryNotReady(
            translation_domain=DOMAIN, translation_key="cannot_connect"
        ) from err
    except BridgeError as err:
        raise ConfigEntryNotReady(
            translation_domain=DOMAIN,
            translation_key="bridge_error",
            translation_placeholders={"error": str(err)},
        ) from err

    if not status.signed_in:
        raise ConfigEntryAuthFailed(
            translation_domain=DOMAIN, translation_key="not_signed_in"
        )
    if status.account is not None and status.account.uid != entry.data.get(CONF_ACCOUNT_ID):
        raise ConfigEntryAuthFailed(
            translation_domain=DOMAIN,
            translation_key="wrong_account",
            translation_placeholders={"email": status.account.email},
        )

    entry.runtime_data = client

    def async_notify_backup_listeners() -> None:
        for listener in hass.data.get(DATA_BACKUP_AGENT_LISTENERS, []):
            listener()

    entry.async_on_unload(entry.async_on_state_change(async_notify_backup_listeners))
    return True


async def async_unload_entry(hass: HomeAssistant, entry: ProtonDriveConfigEntry) -> bool:
    """Unload a config entry."""
    return True


async def async_remove_entry(hass: HomeAssistant, entry: ProtonDriveConfigEntry) -> None:
    """Sign out the Proton session when the last agent using it is removed."""
    session_id = entry.data.get(CONF_SESSION_ID)
    if not session_id:
        return
    if session_in_use(hass, session_id, exclude_entry_id=entry.entry_id):
        # Another agent still uses this session; leave it signed in for them.
        _LOGGER.debug("Session %s still in use by another agent; keeping it", session_id)
        return
    client = ProtonDriveBridgeClient(
        async_get_clientsession(hass),
        entry.data[CONF_URL],
        entry.data[CONF_API_TOKEN],
        session_id,
    )
    try:
        await client.async_sign_out()
    except BridgeError as err:
        _LOGGER.warning("Could not sign out session %s on the bridge: %s", session_id, err)
