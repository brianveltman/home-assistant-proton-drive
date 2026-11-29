"""Diagnostics support for the Proton Drive Backup integration."""

from __future__ import annotations

from typing import Any

from homeassistant.components.diagnostics import async_redact_data
from homeassistant.core import HomeAssistant

from . import ProtonDriveConfigEntry
from .api import BridgeError
from .const import CONF_API_TOKEN

TO_REDACT = {CONF_API_TOKEN}


async def async_get_config_entry_diagnostics(
    hass: HomeAssistant, entry: ProtonDriveConfigEntry
) -> dict[str, Any]:
    """Return diagnostics for a config entry."""
    client = entry.runtime_data
    bridge: dict[str, Any] = {}
    try:
        bridge["health"] = await client.async_health()
        status = await client.async_session_status()
        bridge["signed_in"] = status.signed_in
        bridge["account_email"] = status.account.email if status.account else None
    except BridgeError as err:
        bridge["error"] = str(err)

    return {
        "entry": {
            "title": entry.title,
            "unique_id": entry.unique_id,
            "data": async_redact_data(dict(entry.data), TO_REDACT),
        },
        "bridge": bridge,
    }
