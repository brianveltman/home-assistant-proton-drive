"""Constants for the Proton Drive Backup integration."""

from __future__ import annotations

from collections.abc import Callable
from typing import Final

from homeassistant.util.hass_dict import HassKey

DOMAIN: Final = "proton_drive"

CONF_API_TOKEN: Final = "api_token"
CONF_SESSION_ID: Final = "session_id"
CONF_FOLDER: Final = "folder"
CONF_ACCOUNT_ID: Final = "account_id"
CONF_ACCOUNT_EMAIL: Final = "account_email"

DEFAULT_FOLDER: Final = "Home Assistant Backups"
DEFAULT_PORT: Final = 8099

# Seconds between polls of the bridge while the user signs in at Proton.
SIGN_IN_POLL_INTERVAL: Final = 3

DATA_BACKUP_AGENT_LISTENERS: HassKey[list[Callable[[], None]]] = HassKey(
    f"{DOMAIN}.backup_agent_listeners"
)
