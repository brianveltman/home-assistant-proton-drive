"""Tests for setting up the Proton Drive Backup integration."""

from __future__ import annotations

from aiohttp import ClientConnectionError
from pytest_homeassistant_custom_component.common import MockConfigEntry
from pytest_homeassistant_custom_component.test_util.aiohttp import AiohttpClientMocker

from custom_components.proton_drive.const import CONF_FOLDER, DOMAIN
from homeassistant.config_entries import SOURCE_REAUTH, ConfigEntryState
from homeassistant.core import HomeAssistant

from .conftest import ACCOUNT, API, OTHER_ACCOUNT, SESSION_ID, bridge_error


async def _setup(hass: HomeAssistant, entry: MockConfigEntry) -> None:
    entry.add_to_hass(hass)
    await hass.config_entries.async_setup(entry.entry_id)
    await hass.async_block_till_done()


def _reauth_flows(hass: HomeAssistant, entry: MockConfigEntry) -> list:
    return [
        flow
        for flow in hass.config_entries.flow.async_progress()
        if flow["context"]["source"] == SOURCE_REAUTH
        and flow["context"]["entry_id"] == entry.entry_id
    ]


async def test_setup_and_unload(
    hass: HomeAssistant, mock_config_entry: MockConfigEntry, mock_bridge: AiohttpClientMocker
) -> None:
    """Test a signed-in bridge loads and unloads."""
    await _setup(hass, mock_config_entry)
    assert mock_config_entry.state is ConfigEntryState.LOADED
    assert any(
        call[0] == "GET"
        and call[1].path == f"/api/v1/sessions/{SESSION_ID}"
        and call[1].query.get("verify") == "1"
        for call in mock_bridge.mock_calls
    )

    await hass.config_entries.async_unload(mock_config_entry.entry_id)
    await hass.async_block_till_done()
    assert mock_config_entry.state is ConfigEntryState.NOT_LOADED


async def test_setup_not_signed_in(
    hass: HomeAssistant, mock_config_entry: MockConfigEntry, aioclient_mock: AiohttpClientMocker
) -> None:
    """Test a bridge without a Proton session asks for re-authentication."""
    aioclient_mock.get(f"{API}/sessions/{SESSION_ID}", json={"signed_in": False, "account": None})
    await _setup(hass, mock_config_entry)
    assert mock_config_entry.state is ConfigEntryState.SETUP_ERROR
    assert len(_reauth_flows(hass, mock_config_entry)) == 1


async def test_setup_invalid_token(
    hass: HomeAssistant, mock_config_entry: MockConfigEntry, aioclient_mock: AiohttpClientMocker
) -> None:
    """Test a rejected API token asks for re-authentication."""
    aioclient_mock.get(
        f"{API}/sessions/{SESSION_ID}", status=403, json=bridge_error("invalid_api_token")
    )
    await _setup(hass, mock_config_entry)
    assert mock_config_entry.state is ConfigEntryState.SETUP_ERROR
    assert len(_reauth_flows(hass, mock_config_entry)) == 1


async def test_setup_wrong_account(
    hass: HomeAssistant, mock_config_entry: MockConfigEntry, aioclient_mock: AiohttpClientMocker
) -> None:
    """Test a bridge signed in with another account asks for re-authentication."""
    aioclient_mock.get(
        f"{API}/sessions/{SESSION_ID}", json={"signed_in": True, "account": OTHER_ACCOUNT}
    )
    await _setup(hass, mock_config_entry)
    assert mock_config_entry.state is ConfigEntryState.SETUP_ERROR
    assert len(_reauth_flows(hass, mock_config_entry)) == 1


async def test_setup_cannot_connect(
    hass: HomeAssistant, mock_config_entry: MockConfigEntry, aioclient_mock: AiohttpClientMocker
) -> None:
    """Test an unreachable bridge retries setup."""
    aioclient_mock.get(f"{API}/sessions/{SESSION_ID}", exc=ClientConnectionError())
    await _setup(hass, mock_config_entry)
    assert mock_config_entry.state is ConfigEntryState.SETUP_RETRY
    assert not _reauth_flows(hass, mock_config_entry)


async def test_setup_bridge_error(
    hass: HomeAssistant, mock_config_entry: MockConfigEntry, aioclient_mock: AiohttpClientMocker
) -> None:
    """Test a bridge error retries setup."""
    aioclient_mock.get(
        f"{API}/sessions/{SESSION_ID}", status=502, json=bridge_error("proton_api_error")
    )
    await _setup(hass, mock_config_entry)
    assert mock_config_entry.state is ConfigEntryState.SETUP_RETRY


async def test_remove_last_agent_signs_out_session(
    hass: HomeAssistant, mock_config_entry: MockConfigEntry, mock_bridge: AiohttpClientMocker
) -> None:
    """Test removing the only agent for a session deletes it on the bridge."""
    await _setup(hass, mock_config_entry)
    await hass.config_entries.async_remove(mock_config_entry.entry_id)
    await hass.async_block_till_done()
    assert any(
        call[0] == "DELETE" and call[1].path == f"/api/v1/sessions/{SESSION_ID}"
        for call in mock_bridge.mock_calls
    )


async def test_remove_shared_session_kept(
    hass: HomeAssistant, mock_config_entry: MockConfigEntry, mock_bridge: AiohttpClientMocker
) -> None:
    """Test removing one of two agents sharing a session keeps the session."""
    await _setup(hass, mock_config_entry)
    sibling = MockConfigEntry(
        domain=DOMAIN,
        title="Sibling",
        data={**mock_config_entry.data, CONF_FOLDER: "Other"},
    )
    sibling.add_to_hass(hass)

    await hass.config_entries.async_remove(mock_config_entry.entry_id)
    await hass.async_block_till_done()
    assert not any(
        call[0] == "DELETE" and call[1].path == f"/api/v1/sessions/{SESSION_ID}"
        for call in mock_bridge.mock_calls
    )


async def test_diagnostics(
    hass: HomeAssistant, mock_config_entry: MockConfigEntry, mock_bridge: AiohttpClientMocker
) -> None:
    """Test diagnostics redact the token."""
    from custom_components.proton_drive.diagnostics import (
        async_get_config_entry_diagnostics,
    )

    await _setup(hass, mock_config_entry)
    diagnostics = await async_get_config_entry_diagnostics(hass, mock_config_entry)
    assert diagnostics["entry"]["data"]["api_token"] == "**REDACTED**"
    assert diagnostics["bridge"]["signed_in"] is True
    assert diagnostics["bridge"]["account_email"] == ACCOUNT["email"]
