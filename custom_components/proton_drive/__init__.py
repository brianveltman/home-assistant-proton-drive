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
from .const import CONF_API_TOKEN, DATA_BACKUP_AGENT_LISTENERS, DOMAIN

_LOGGER = logging.getLogger(__name__)

type ProtonDriveConfigEntry = ConfigEntry[ProtonDriveBridgeClient]


async def async_setup_entry(hass: HomeAssistant, entry: ProtonDriveConfigEntry) -> bool:
    """Set up Proton Drive Backup from a config entry."""
    client = ProtonDriveBridgeClient(
        async_get_clientsession(hass),
        entry.data[CONF_URL],
        entry.data[CONF_API_TOKEN],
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
    if (
        status.account is not None
        and entry.unique_id is not None
        and status.account.uid != entry.unique_id
    ):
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
