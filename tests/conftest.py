"""Fixtures for the Proton Drive Backup integration tests."""

from __future__ import annotations

import base64
from collections.abc import Generator
import json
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
    CONF_SESSION_ID,
    DOMAIN,
)
from homeassistant.const import CONF_URL

BRIDGE_URL = "http://bridge.local:8099"
API = f"{BRIDGE_URL}/api/v1"
API_TOKEN = "test-api-token"
ENTRY_ID = "01JKXV07ASC62D620DGYNG2R8H"
SESSION_ID = "sess-entry-1"
SIGN_IN_SESSION_ID = "sess-new-9"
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
TAR_NAME = "Automatic backup 2025.2.1.tar"
METADATA_NAME = "Automatic backup 2025.2.1.metadata.json"
METADATA_FILE: dict[str, Any] = {
    "format": "home-assistant-backup",
    "version": 1,
    "tar_file": TAR_NAME,
    "backup": BACKUP_METADATA,
}
_METADATA_BYTES = json.dumps(METADATA_FILE, indent=2).encode()
TAR_ENTRY = {
    "name": TAR_NAME,
    "type": "file",
    "uid": "vol~tar1",
    "size": 34519040,
    "media_type": "application/x-tar",
}
METADATA_ENTRY = {
    "name": METADATA_NAME,
    "type": "file",
    "uid": "vol~meta1",
    "size": len(_METADATA_BYTES),
    "media_type": "application/json",
    "content_base64": base64.b64encode(_METADATA_BYTES).decode(),
}
FILES_LISTING = {"entries": [TAR_ENTRY, METADATA_ENTRY]}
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
        entry_id=ENTRY_ID,
        data={
            CONF_URL: BRIDGE_URL,
            CONF_API_TOKEN: API_TOKEN,
            CONF_SESSION_ID: SESSION_ID,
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
    aioclient_mock.get(
        f"{API}/sessions/{SESSION_ID}",
        json={"session_id": SESSION_ID, "signed_in": True, "account": ACCOUNT},
    )
    aioclient_mock.delete(f"{API}/sessions/{SESSION_ID}", status=204)
    aioclient_mock.get(f"{API}/sessions/{SESSION_ID}/files", json=FILES_LISTING)
    aioclient_mock.get(f"{API}/sessions/{SESSION_ID}/files/content", content=b"backup data")
    aioclient_mock.put(
        f"{API}/sessions/{SESSION_ID}/files",
        status=201,
        json={"file": {"name": TAR_NAME, "uid": "vol~tar1", "size": 34519040}},
    )
    aioclient_mock.delete(f"{API}/sessions/{SESSION_ID}/files", status=204)
    aioclient_mock.post(
        f"{API}/sessions/{SESSION_ID}/files/folder",
        status=201,
        json={"folder": {"path": FOLDER, "uid": "vol~folder"}},
    )
    return aioclient_mock
