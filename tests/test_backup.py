"""Tests for the Proton Drive backup agent."""

from __future__ import annotations

import base64
from collections.abc import AsyncGenerator
from io import StringIO
import json
from typing import Any
from unittest.mock import AsyncMock, Mock, patch

from aiohttp import ClientConnectionError
import pytest
from pytest_homeassistant_custom_component.common import MockConfigEntry
from pytest_homeassistant_custom_component.test_util.aiohttp import AiohttpClientMocker
from pytest_homeassistant_custom_component.typing import (
    ClientSessionGenerator,
    WebSocketGenerator,
)

from custom_components.proton_drive import api, backup_store
from custom_components.proton_drive.backup import async_register_backup_agents_listener
from custom_components.proton_drive.backup_store import MAX_METADATA_BYTES
from custom_components.proton_drive.const import DATA_BACKUP_AGENT_LISTENERS, DOMAIN
from homeassistant.components.backup import DOMAIN as BACKUP_DOMAIN, AgentBackup
from homeassistant.config_entries import SOURCE_REAUTH
from homeassistant.core import HomeAssistant
from homeassistant.setup import async_setup_component

from .conftest import (
    API,
    BACKUP_ID,
    BACKUP_METADATA,
    ENTRY_ID,
    FILES_LISTING,
    METADATA_FILE,
    METADATA_NAME,
    SESSION_ID,
    TAR_ENTRY,
    TAR_NAME,
    bridge_error,
)

AGENT_ID = f"{DOMAIN}.{ENTRY_ID}"
LISTING_URL = f"{API}/sessions/{SESSION_ID}/files"
CONTENT_URL = f"{API}/sessions/{SESSION_ID}/files/content"


def _backup_files(index: int, *, padding: int = 0) -> tuple[dict[str, Any], dict[str, Any], bytes]:
    """Return the tar entry, the sidecar entry (not inlined) and the sidecar of a backup."""
    tar_name = f"backup-{index}.tar"
    sidecar = json.dumps(
        {
            **METADATA_FILE,
            "tar_file": tar_name,
            "backup": {**BACKUP_METADATA, "backup_id": f"backup-{index}"},
            "padding": "x" * padding,
        }
    ).encode()
    tar_entry = {**TAR_ENTRY, "name": tar_name, "uid": f"vol~tar{index}"}
    sidecar_entry = {
        "name": f"backup-{index}.metadata.json",
        "type": "file",
        "uid": f"vol~meta{index}",
        "size": len(sidecar),
        "media_type": "application/json",
    }
    return tar_entry, sidecar_entry, sidecar


async def _list_backup_ids(hass: HomeAssistant, hass_ws_client: WebSocketGenerator) -> list[str]:
    """Return the IDs of the backups the agent lists, expecting no agent error."""
    client = await hass_ws_client(hass)
    await client.send_json_auto_id({"type": "backup/info"})
    response = await client.receive_json()
    assert response["success"]
    assert response["result"]["agent_errors"] == {}
    return [backup["backup_id"] for backup in response["result"]["backups"]]


@pytest.fixture(autouse=True)
async def setup_backup_integration(
    hass: HomeAssistant, mock_config_entry: MockConfigEntry, mock_bridge: AiohttpClientMocker
) -> AsyncGenerator[None]:
    """Set up the backup integration and the Proton Drive entry."""
    with (
        patch("homeassistant.components.backup.is_hassio", return_value=False),
        patch("homeassistant.components.backup.store.STORE_DELAY_SAVE", 0),
    ):
        assert await async_setup_component(hass, BACKUP_DOMAIN, {})
        mock_config_entry.add_to_hass(hass)
        await hass.config_entries.async_setup(mock_config_entry.entry_id)
        await hass.async_block_till_done()
        yield


async def test_agents_info(
    hass: HomeAssistant, hass_ws_client: WebSocketGenerator, mock_config_entry: MockConfigEntry
) -> None:
    """Test the agent is registered and removed with the config entry."""
    client = await hass_ws_client(hass)
    proton_agent = {"agent_id": AGENT_ID, "name": mock_config_entry.title}

    await client.send_json_auto_id({"type": "backup/agents/info"})
    response = await client.receive_json()
    assert response["success"]
    assert proton_agent in response["result"]["agents"]

    await hass.config_entries.async_unload(mock_config_entry.entry_id)
    await hass.async_block_till_done()

    await client.send_json_auto_id({"type": "backup/agents/info"})
    response = await client.receive_json()
    assert response["success"]
    assert proton_agent not in response["result"]["agents"]


async def test_agents_list_backups(hass: HomeAssistant, hass_ws_client: WebSocketGenerator) -> None:
    """Test listing backups."""
    client = await hass_ws_client(hass)
    await client.send_json_auto_id({"type": "backup/info"})
    response = await client.receive_json()

    assert response["success"]
    assert response["result"]["agent_errors"] == {}
    backups = response["result"]["backups"]
    assert len(backups) == 1
    assert backups[0]["backup_id"] == BACKUP_ID
    assert backups[0]["name"] == BACKUP_METADATA["name"]
    assert backups[0]["agents"] == {AGENT_ID: {"protected": False, "size": 34519040}}


async def test_metadata_not_inlined_is_read_separately(
    hass: HomeAssistant, hass_ws_client: WebSocketGenerator, mock_bridge: AiohttpClientMocker
) -> None:
    """Test a sidecar the listing did not inline is fetched on its own."""
    tar_entry, sidecar_entry, sidecar = _backup_files(1)
    mock_bridge.clear_requests()
    mock_bridge.get(LISTING_URL, json={"entries": [tar_entry, {**sidecar_entry, "size": None}]})
    mock_bridge.get(CONTENT_URL, content=sidecar)

    assert await _list_backup_ids(hass, hass_ws_client) == ["backup-1"]
    reads = [call for call in mock_bridge.mock_calls if call[1].path.endswith("/files/content")]
    assert [call[1].query["name"] for call in reads] == ["backup-1.metadata.json"]


async def test_listing_asks_to_inline_sidecars_only(
    hass: HomeAssistant, hass_ws_client: WebSocketGenerator, mock_bridge: AiohttpClientMocker
) -> None:
    """Test the listing asks the bridge to inline metadata sidecars, not every small file."""
    assert await _list_backup_ids(hass, hass_ws_client) == [BACKUP_ID]
    query = mock_bridge.mock_calls[-1][1].query
    assert query["inline_suffix"] == ".metadata.json"
    assert query["inline_max_bytes"] == str(MAX_METADATA_BYTES)


async def test_oversized_metadata_of_unknown_size_is_ignored(
    hass: HomeAssistant,
    hass_ws_client: WebSocketGenerator,
    mock_bridge: AiohttpClientMocker,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Test a sidecar without a reported size is not read beyond the limit.

    The size comes from the uploader, so a planted file can leave it out; the
    limit has to hold for what the bridge actually sends.
    """
    good_tar, good_sidecar_entry, good_sidecar = _backup_files(1)
    big_tar, big_sidecar_entry, big_sidecar = _backup_files(2, padding=MAX_METADATA_BYTES)
    mock_bridge.clear_requests()
    mock_bridge.get(
        LISTING_URL,
        json={
            "entries": [
                big_tar,
                {**big_sidecar_entry, "size": None},
                good_tar,
                {**good_sidecar_entry, "size": None},
            ]
        },
    )
    mock_bridge.get(CONTENT_URL, params={"name": big_sidecar_entry["name"]}, content=big_sidecar)
    mock_bridge.get(CONTENT_URL, params={"name": good_sidecar_entry["name"]}, content=good_sidecar)

    assert await _list_backup_ids(hass, hass_ws_client) == ["backup-1"]
    assert 'Ignoring "backup-2.metadata.json": metadata file is larger than' in caplog.text


async def test_oversized_inlined_metadata_is_ignored(
    hass: HomeAssistant, hass_ws_client: WebSocketGenerator, mock_bridge: AiohttpClientMocker
) -> None:
    """Test inlined content above the limit is not used, whatever size is reported."""
    tar_entry, sidecar_entry, sidecar = _backup_files(1, padding=MAX_METADATA_BYTES)
    mock_bridge.clear_requests()
    mock_bridge.get(
        LISTING_URL,
        json={
            "entries": [
                tar_entry,
                {
                    **sidecar_entry,
                    "size": 100,
                    "content_base64": base64.b64encode(sidecar).decode(),
                },
            ]
        },
    )
    mock_bridge.get(CONTENT_URL, content=sidecar)

    assert await _list_backup_ids(hass, hass_ws_client) == []


async def test_metadata_read_per_listing_is_limited(
    hass: HomeAssistant,
    hass_ws_client: WebSocketGenerator,
    mock_bridge: AiohttpClientMocker,
    monkeypatch: pytest.MonkeyPatch,
    caplog: pytest.LogCaptureFixture,
) -> None:
    """Test the number of sidecars in a folder does not decide how much is read."""
    mock_bridge.clear_requests()
    entries: list[dict[str, Any]] = []
    sidecar_size = 0
    for index in range(1, 6):
        tar_entry, sidecar_entry, sidecar = _backup_files(index)
        sidecar_size = len(sidecar)
        if index % 2:
            sidecar_entry["content_base64"] = base64.b64encode(sidecar).decode()
        else:
            # Every other sidecar is read on its own; both ways count towards the total.
            sidecar_entry["size"] = None
            mock_bridge.get(CONTENT_URL, params={"name": sidecar_entry["name"]}, content=sidecar)
        entries += [tar_entry, sidecar_entry]
    mock_bridge.get(LISTING_URL, json={"entries": entries})
    # Room for two and a half sidecars: the third still fits, the fourth does not.
    monkeypatch.setattr(backup_store, "MAX_FOLDER_METADATA_BYTES", sidecar_size * 5 // 2)

    assert await _list_backup_ids(hass, hass_ws_client) == ["backup-1", "backup-2", "backup-3"]
    assert 'ignoring "backup-4.metadata.json" and any further ones' in caplog.text
    reads = [call for call in mock_bridge.mock_calls if call[1].path.endswith("/files/content")]
    assert [call[1].query["name"] for call in reads] == ["backup-2.metadata.json"]


async def test_oversized_listing_is_an_agent_error(
    hass: HomeAssistant,
    hass_ws_client: WebSocketGenerator,
    mock_bridge: AiohttpClientMocker,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Test a listing larger than the client accepts fails instead of being buffered."""
    monkeypatch.setattr(api, "MAX_LISTING_BYTES", 64)
    client = await hass_ws_client(hass)
    await client.send_json_auto_id({"type": "backup/info"})
    response = await client.receive_json()

    assert response["success"]
    assert response["result"]["agent_errors"] == {
        AGENT_ID: "Proton Drive backup operation failed: "
        "Response from bridge is larger than 64 bytes"
    }


async def test_agents_get_backup(hass: HomeAssistant, hass_ws_client: WebSocketGenerator) -> None:
    """Test getting one backup."""
    client = await hass_ws_client(hass)
    await client.send_json_auto_id({"type": "backup/details", "backup_id": BACKUP_ID})
    response = await client.receive_json()

    assert response["success"]
    assert response["result"]["agent_errors"] == {}
    assert response["result"]["backup"]["backup_id"] == BACKUP_ID
    assert AGENT_ID in response["result"]["backup"]["agents"]


async def test_agents_backup_not_found(
    hass: HomeAssistant, hass_ws_client: WebSocketGenerator, mock_bridge: AiohttpClientMocker
) -> None:
    """Test an unknown backup is reported as missing."""
    mock_bridge.clear_requests()
    mock_bridge.get(f"{API}/sessions/{SESSION_ID}/files", json={"entries": []})
    client = await hass_ws_client(hass)
    await client.send_json_auto_id({"type": "backup/details", "backup_id": BACKUP_ID})
    response = await client.receive_json()

    assert response["success"]
    assert response["result"]["backup"] is None
    assert response["result"]["agent_errors"] == {}


async def test_agents_delete(
    hass: HomeAssistant, hass_ws_client: WebSocketGenerator, mock_bridge: AiohttpClientMocker
) -> None:
    """Test deleting a backup."""
    client = await hass_ws_client(hass)
    await client.send_json_auto_id({"type": "backup/delete", "backup_id": BACKUP_ID})
    response = await client.receive_json()

    assert response["success"]
    assert response["result"]["agent_errors"] == {}
    deletes = [call for call in mock_bridge.mock_calls if call[0] == "DELETE"]
    assert len(deletes) == 2
    assert all(call[1].path == f"/api/v1/sessions/{SESSION_ID}/files" for call in deletes)
    assert all(call[1].query["path"] == "Home Assistant Backups" for call in deletes)
    assert {call[1].query["name"] for call in deletes} == {TAR_NAME, METADATA_NAME}


async def test_agents_delete_not_found_does_not_throw(
    hass: HomeAssistant, hass_ws_client: WebSocketGenerator, mock_bridge: AiohttpClientMocker
) -> None:
    """Test deleting a backup that does not exist is not an error."""
    mock_bridge.clear_requests()
    mock_bridge.get(f"{API}/sessions/{SESSION_ID}/files", json={"entries": []})
    client = await hass_ws_client(hass)
    await client.send_json_auto_id({"type": "backup/delete", "backup_id": BACKUP_ID})
    response = await client.receive_json()

    assert response["success"]
    assert response["result"]["agent_errors"] == {}


async def test_agents_delete_error(
    hass: HomeAssistant, hass_ws_client: WebSocketGenerator, mock_bridge: AiohttpClientMocker
) -> None:
    """Test a failing delete is reported with the bridge message."""
    mock_bridge.clear_requests()
    mock_bridge.get(f"{API}/sessions/{SESSION_ID}/files", json=FILES_LISTING)
    mock_bridge.delete(
        f"{API}/sessions/{SESSION_ID}/files",
        status=502,
        json=bridge_error("proton_server_error", "Proton is down"),
    )
    client = await hass_ws_client(hass)
    await client.send_json_auto_id({"type": "backup/delete", "backup_id": BACKUP_ID})
    response = await client.receive_json()

    assert response["success"]
    assert response["result"]["agent_errors"] == {
        AGENT_ID: "Proton Drive backup operation failed: Proton is down"
    }


async def test_agents_download(hass_client: ClientSessionGenerator) -> None:
    """Test downloading a backup streams the bridge content."""
    client = await hass_client()
    resp = await client.get(f"/api/backup/download/{BACKUP_ID}?agent_id={AGENT_ID}")
    assert resp.status == 200
    assert await resp.content.read() == b"backup data"


async def test_agents_download_not_found(
    hass_client: ClientSessionGenerator, mock_bridge: AiohttpClientMocker
) -> None:
    """Test downloading an unknown backup returns 404."""
    mock_bridge.clear_requests()
    mock_bridge.get(f"{API}/sessions/{SESSION_ID}/files", json={"entries": []})
    client = await hass_client()
    resp = await client.get(f"/api/backup/download/{BACKUP_ID}?agent_id={AGENT_ID}")
    assert resp.status == 404


async def test_agents_upload(
    hass_client: ClientSessionGenerator, mock_bridge: AiohttpClientMocker
) -> None:
    """Test uploading a backup sends the content and metadata to the bridge."""
    client = await hass_client()
    test_backup = AgentBackup.from_dict(BACKUP_METADATA)

    with (
        patch(
            "homeassistant.components.backup.manager.BackupManager.async_get_backup"
        ) as fetch_backup,
        patch(
            "homeassistant.components.backup.manager.read_backup", return_value=test_backup
        ),
        patch("pathlib.Path.open") as mocked_open,
    ):
        mocked_open.return_value.read = Mock(side_effect=[b"test", b""])
        fetch_backup.return_value = test_backup
        resp = await client.post(
            f"/api/backup/upload?agent_id={AGENT_ID}", data={"file": StringIO("test")}
        )

    assert resp.status == 201
    puts = [call for call in mock_bridge.mock_calls if call[0] == "PUT"]
    # One PUT for the tar archive, one for the metadata sidecar.
    assert len(puts) == 2
    assert all(call[1].path == f"/api/v1/sessions/{SESSION_ID}/files" for call in puts)
    assert all(call[1].query["path"] == "Home Assistant Backups" for call in puts)

    tar_puts = [call for call in puts if call[1].query["name"].endswith(".tar")]
    assert len(tar_puts) == 1
    _method, tar_url, _tar_data, tar_headers = tar_puts[0]
    assert tar_headers["Content-Length"] == str(test_backup.size)
    assert tar_headers["Content-Type"] == "application/x-tar"
    # suggested_filename() joins the name and date with underscores.
    assert tar_url.query["name"].startswith("Automatic_backup_2025.2.1")

    metadata_puts = [call for call in puts if call[1].query["name"].endswith(".metadata.json")]
    assert len(metadata_puts) == 1


# "unknown_session" is what a bridge answers that does not hold the session, as
# after the app was restored from a backup: those hold no session files.
@pytest.mark.parametrize("code", ["not_logged_in", "unknown_session"])
async def test_not_signed_in_triggers_reauth(
    hass: HomeAssistant,
    hass_ws_client: WebSocketGenerator,
    mock_bridge: AiohttpClientMocker,
    mock_config_entry: MockConfigEntry,
    code: str,
) -> None:
    """Test a bridge that lost its Proton session starts re-authentication."""
    mock_bridge.clear_requests()
    mock_bridge.get(f"{API}/sessions/{SESSION_ID}/files", status=401, json=bridge_error(code))
    client = await hass_ws_client(hass)
    await client.send_json_auto_id({"type": "backup/details", "backup_id": BACKUP_ID})
    response = await client.receive_json()

    assert response["success"]
    assert AGENT_ID in response["result"]["agent_errors"]

    await hass.async_block_till_done()
    flows = hass.config_entries.flow.async_progress()
    assert len(flows) == 1
    assert flows[0]["context"]["source"] == SOURCE_REAUTH
    assert flows[0]["context"]["entry_id"] == mock_config_entry.entry_id


async def test_cannot_connect_error(
    hass: HomeAssistant, hass_ws_client: WebSocketGenerator, mock_bridge: AiohttpClientMocker
) -> None:
    """Test an unreachable bridge is reported as an agent error."""
    mock_bridge.clear_requests()
    mock_bridge.get(f"{API}/sessions/{SESSION_ID}/files", exc=ClientConnectionError())
    client = await hass_ws_client(hass)
    await client.send_json_auto_id({"type": "backup/info"})
    response = await client.receive_json()

    assert response["success"]
    assert list(response["result"]["agent_errors"]) == [AGENT_ID]
    assert response["result"]["agent_errors"][AGENT_ID].startswith(
        "Cannot reach the Proton Drive Bridge"
    )


async def test_listeners_get_cleaned_up(hass: HomeAssistant) -> None:
    """Test listener gets cleaned up."""
    listener = AsyncMock()
    remove_listener = async_register_backup_agents_listener(hass, listener=listener)

    hass.data[DATA_BACKUP_AGENT_LISTENERS] = [listener]
    remove_listener()

    assert hass.data.get(DATA_BACKUP_AGENT_LISTENERS) is None
