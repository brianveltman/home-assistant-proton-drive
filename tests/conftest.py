"""Fixtures for the Proton Drive Backup integration tests."""

from __future__ import annotations

from collections.abc import Generator
from typing import Any
from unittest.mock import AsyncMock, patch

import pytest
from pytest_homeassistant_custom_component.common import MockConfigEntry
from pytest_homeassistant_custom_component.test_util.aiohttp import AiohttpClientMocker

from custom_components.proton_drive.const import (
    CONF_ACCOUNT_EMAIL,
    CONF_ACCOUNT_ID,
    CONF_API_TOKEN,
    CONF_FOLDER,
    DOMAIN,
)
from homeassistant.const import CONF_URL

BRIDGE_URL = "http://bridge.local:8099"
API = f"{BRIDGE_URL}/api/v1"
API_TOKEN = "test-api-token"
ENTRY_ID = "01JKXV07ASC62D620DGYNG2R8H"
ACCOUNT_UID = "proton-user-1"
ACCOUNT_EMAIL = "user@proton.me"
ACCOUNT = {"uid": ACCOUNT_UID, "email": ACCOUNT_EMAIL, "name": "User"}
OTHER_ACCOUNT = {"uid": "proton-user-2", "email": "other@proton.me", "name": None}
FOLDER = "Home Assistant Backups"
BACKUP_ID = "23e64aec"
BACKUP_METADATA: dict[str, Any] = {
    "addons": [],
    "backup_id": BACKUP_ID,
    "date": "2025-02-10T17:47:22.727189+01:00",
    "database_included": True,
    "extra_metadata": {},
    "folders": [],
    "homeassistant_included": True,
    "homeassistant_version": "2025.2.1",
    "name": "Automatic backup 2025.2.1",
    "protected": False,
    "size": 34519040,
}
STORED_BACKUP = {
    "backup": BACKUP_METADATA,
    "tar_node_uid": "vol~tar1",
    "tar_name": "Automatic backup 2025.2.1 2025-02-10 17.47 22727189.tar",
    "tar_size": 34519040,
    "metadata_node_uid": "vol~meta1",
    "metadata_name": "Automatic backup 2025.2.1 2025-02-10 17.47 22727189.metadata.json",
}
SIGN_IN_ATTEMPT = {
    "id": "attempt-1",
    "sign_in_url": "https://account.proton.me/desktop/login?app=drive#payload=abc",
    "expires_in": 600,
}


def bridge_error(code: str, message: str = "error") -> dict[str, Any]:
    """Return an error payload as the bridge sends it."""
    return {"error": {"code": code, "message": message}}


@pytest.fixture(autouse=True)
def auto_enable_custom_integrations(enable_custom_integrations: None) -> None:
    """Enable loading custom integrations in all tests."""


@pytest.fixture
def mock_setup_entry() -> Generator[AsyncMock]:
    """Override async_setup_entry."""
    with patch(
        "custom_components.proton_drive.async_setup_entry", return_value=True
    ) as mock_setup_entry:
        yield mock_setup_entry


@pytest.fixture
def mock_config_entry() -> MockConfigEntry:
    """Return a config entry for a signed-in bridge."""
    return MockConfigEntry(
        domain=DOMAIN,
        title=ACCOUNT_EMAIL,
        unique_id=ACCOUNT_UID,
        entry_id=ENTRY_ID,
        data={
            CONF_URL: BRIDGE_URL,
            CONF_API_TOKEN: API_TOKEN,
            CONF_FOLDER: FOLDER,
            CONF_ACCOUNT_ID: ACCOUNT_UID,
            CONF_ACCOUNT_EMAIL: ACCOUNT_EMAIL,
        },
    )


@pytest.fixture
def mock_bridge(aioclient_mock: AiohttpClientMocker) -> AiohttpClientMocker:
    """Mock a bridge that is signed in and stores one backup."""
    aioclient_mock.get(
        f"{API}/health", json={"status": "ok", "version": "0.1.0", "sdk_version": "0.24.0"}
    )
    aioclient_mock.get(f"{API}/session", json={"signed_in": True, "account": ACCOUNT})
    aioclient_mock.get(f"{API}/backups", json={"backups": [STORED_BACKUP]})
    aioclient_mock.get(f"{API}/backups/{BACKUP_ID}/content", content=b"backup data")
    aioclient_mock.delete(f"{API}/backups/{BACKUP_ID}", status=204)
    aioclient_mock.put(f"{API}/backups", status=201, json={"backup": STORED_BACKUP})
    return aioclient_mock
