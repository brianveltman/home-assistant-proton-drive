"""Tests for the Proton Drive Backup config flow."""

from __future__ import annotations

from typing import Any
from unittest.mock import AsyncMock

from aiohttp import ClientConnectionError
import pytest
from pytest_homeassistant_custom_component.common import MockConfigEntry
from pytest_homeassistant_custom_component.test_util.aiohttp import AiohttpClientMocker

from custom_components.proton_drive.config_flow import (
    CONF_PICK_BRIDGE,
    CONF_PICK_SESSION,
    NEW_SESSION,
    OTHER_BRIDGE,
)
from custom_components.proton_drive.const import (
    CONF_ACCOUNT_EMAIL,
    CONF_ACCOUNT_ID,
    CONF_API_TOKEN,
    CONF_FOLDER,
    CONF_SESSION_ID,
    DOMAIN,
)
from homeassistant import config_entries
from homeassistant.config_entries import ConfigEntryState
from homeassistant.const import CONF_NAME, CONF_URL
from homeassistant.core import HomeAssistant
from homeassistant.data_entry_flow import FlowResultType
from homeassistant.helpers.service_info.hassio import HassioServiceInfo

from .conftest import (
    ACCOUNT,
    ACCOUNT_EMAIL,
    ACCOUNT_UID,
    API,
    API_TOKEN,
    BRIDGE_URL,
    OTHER_ACCOUNT,
    SESSION_ID,
    SIGN_IN_ATTEMPT,
    SIGN_IN_SESSION_ID,
    bridge_error,
)

pytestmark = pytest.mark.usefixtures("mock_setup_entry")

# A second bridge, for agents that do not all use the same one.
OTHER_BRIDGE_URL = "http://other-bridge.local:8099"
OTHER_API = f"{OTHER_BRIDGE_URL}/api/v1"
OTHER_API_TOKEN = "other-api-token"
OTHER_SESSION_ID = "sess-other-1"


def _mock_health(aioclient_mock: AiohttpClientMocker, api: str = API) -> None:
    aioclient_mock.get(f"{api}/health", json={"status": "ok", "version": "0.1.0"})


def _mock_sessions(
    aioclient_mock: AiohttpClientMocker, sessions: list[dict] | None = None, api: str = API
) -> None:
    """Mock the bridge's list of existing sessions (empty by default)."""
    aioclient_mock.get(f"{api}/sessions", json={"sessions": sessions or []})


def _select_values(result: dict[str, Any], field: str) -> list[str]:
    """Return the values a select field of the form offers, in order."""
    selector = result["data_schema"].schema[field]
    return [option["value"] for option in selector.config["options"]]


def _suggested_values(result: dict[str, Any]) -> dict[str, Any]:
    """Return the values the form's fields are filled in with."""
    return {
        str(key): key.description["suggested_value"]
        for key in result["data_schema"].schema
        if key.description and "suggested_value" in key.description
    }


def _add_agent_on_other_bridge(hass: HomeAssistant, mock_config_entry: MockConfigEntry) -> None:
    """Add an agent on the second bridge next to the one on the first."""
    MockConfigEntry(
        domain=DOMAIN,
        title="Other bridge",
        data={
            **mock_config_entry.data,
            CONF_URL: OTHER_BRIDGE_URL,
            CONF_API_TOKEN: OTHER_API_TOKEN,
            CONF_SESSION_ID: OTHER_SESSION_ID,
        },
    ).add_to_hass(hass)


def _mock_sign_in(
    aioclient_mock: AiohttpClientMocker,
    account: dict | None = ACCOUNT,
    session_id: str = SIGN_IN_SESSION_ID,
) -> None:
    aioclient_mock.post(f"{API}/sessions/sign-in", status=201, json=SIGN_IN_ATTEMPT)
    aioclient_mock.get(
        f"{API}/sessions/sign-in/{SIGN_IN_ATTEMPT['id']}",
        json={"status": "done", "session_id": session_id, "account": account},
    )


async def _finish_sign_in(hass: HomeAssistant, result: dict) -> dict:
    """Drive the sign-in progress step until the next step is shown."""
    assert result["type"] is FlowResultType.SHOW_PROGRESS
    assert result["step_id"] == "sign_in"
    assert result["progress_action"] == "wait_for_sign_in"
    assert result["description_placeholders"] == {"url": SIGN_IN_ATTEMPT["sign_in_url"]}

    # The sign-in task resolves while idle; the next configure returns the
    # following step (details form, or an abort).
    await hass.async_block_till_done()
    return await hass.config_entries.flow.async_configure(result["flow_id"])


async def test_user_flow_with_browser_sign_in(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker, mock_setup_entry: AsyncMock
) -> None:
    """Test the full manual flow with a browser sign-in."""
    _mock_health(aioclient_mock)
    _mock_sessions(aioclient_mock)
    _mock_sign_in(aioclient_mock)

    result = await hass.config_entries.flow.async_init(
        DOMAIN, context={"source": config_entries.SOURCE_USER}
    )
    assert result["type"] is FlowResultType.FORM
    assert result["step_id"] == "user"

    result = await hass.config_entries.flow.async_configure(
        result["flow_id"], {CONF_URL: f"{BRIDGE_URL}/", CONF_API_TOKEN: API_TOKEN}
    )
    result = await _finish_sign_in(hass, result)
    assert result["type"] is FlowResultType.FORM
    assert result["step_id"] == "details"
    assert result["description_placeholders"] == {"email": ACCOUNT_EMAIL}

    result = await hass.config_entries.flow.async_configure(
        result["flow_id"],
        {CONF_NAME: "My backups", CONF_FOLDER: " Backups / Home Assistant "},
    )
    assert result["type"] is FlowResultType.CREATE_ENTRY
    assert result["title"] == "My backups"
    assert result["data"] == {
        CONF_URL: BRIDGE_URL,
        CONF_API_TOKEN: API_TOKEN,
        CONF_SESSION_ID: SIGN_IN_SESSION_ID,
        CONF_FOLDER: "Backups/Home Assistant",
        CONF_ACCOUNT_ID: ACCOUNT_UID,
        CONF_ACCOUNT_EMAIL: ACCOUNT_EMAIL,
    }
    assert result["result"].unique_id is None
    assert len(mock_setup_entry.mock_calls) == 1


async def test_user_flow_default_name_is_email(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker
) -> None:
    """Test the agent name defaults to the account email when left blank."""
    _mock_health(aioclient_mock)
    _mock_sessions(aioclient_mock)
    _mock_sign_in(aioclient_mock)

    result = await hass.config_entries.flow.async_init(
        DOMAIN, context={"source": config_entries.SOURCE_USER}
    )
    result = await hass.config_entries.flow.async_configure(
        result["flow_id"], {CONF_URL: BRIDGE_URL, CONF_API_TOKEN: API_TOKEN}
    )
    result = await _finish_sign_in(hass, result)
    result = await hass.config_entries.flow.async_configure(
        result["flow_id"], {CONF_NAME: "   ", CONF_FOLDER: "Backups"}
    )
    assert result["type"] is FlowResultType.CREATE_ENTRY
    assert result["title"] == ACCOUNT_EMAIL


async def test_user_flow_invalid_url(hass: HomeAssistant) -> None:
    """Test an unusable URL is rejected."""
    result = await hass.config_entries.flow.async_init(
        DOMAIN, context={"source": config_entries.SOURCE_USER}
    )
    result = await hass.config_entries.flow.async_configure(
        result["flow_id"], {CONF_URL: "ftp://nope", CONF_API_TOKEN: API_TOKEN}
    )
    assert result["type"] is FlowResultType.FORM
    assert result["errors"] == {CONF_URL: "invalid_url"}


async def test_user_flow_cannot_connect(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker
) -> None:
    """Test an unreachable bridge shows an error and the flow can recover."""
    aioclient_mock.get(f"{API}/health", exc=ClientConnectionError())

    result = await hass.config_entries.flow.async_init(
        DOMAIN, context={"source": config_entries.SOURCE_USER}
    )
    result = await hass.config_entries.flow.async_configure(
        result["flow_id"], {CONF_URL: BRIDGE_URL, CONF_API_TOKEN: API_TOKEN}
    )
    assert result["type"] is FlowResultType.FORM
    assert result["errors"] == {"base": "cannot_connect"}

    aioclient_mock.clear_requests()
    _mock_health(aioclient_mock)
    _mock_sessions(aioclient_mock)
    _mock_sign_in(aioclient_mock)
    result = await hass.config_entries.flow.async_configure(
        result["flow_id"], {CONF_URL: BRIDGE_URL, CONF_API_TOKEN: API_TOKEN}
    )
    assert result["type"] is FlowResultType.SHOW_PROGRESS
    assert result["step_id"] == "sign_in"


async def test_user_flow_invalid_token(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker
) -> None:
    """Test a rejected API token."""
    aioclient_mock.get(f"{API}/health", status=403, json=bridge_error("invalid_api_token", "bad"))

    result = await hass.config_entries.flow.async_init(
        DOMAIN, context={"source": config_entries.SOURCE_USER}
    )
    result = await hass.config_entries.flow.async_configure(
        result["flow_id"], {CONF_URL: BRIDGE_URL, CONF_API_TOKEN: "wrong"}
    )
    assert result["type"] is FlowResultType.FORM
    assert result["errors"] == {CONF_API_TOKEN: "invalid_api_token"}


async def test_user_flow_bridge_error(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker
) -> None:
    """Test a generic bridge error is shown with its message."""
    aioclient_mock.get(f"{API}/health", status=502, json=bridge_error("proton_api_error", "boom"))

    result = await hass.config_entries.flow.async_init(
        DOMAIN, context={"source": config_entries.SOURCE_USER}
    )
    result = await hass.config_entries.flow.async_configure(
        result["flow_id"], {CONF_URL: BRIDGE_URL, CONF_API_TOKEN: API_TOKEN}
    )
    assert result["type"] is FlowResultType.FORM
    assert result["errors"] == {"base": "bridge_error"}
    assert result["description_placeholders"] == {"error": "boom"}


async def test_user_flow_sign_in_failed_then_retry(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker
) -> None:
    """Test a failed sign-in can be retried."""
    _mock_health(aioclient_mock)
    _mock_sessions(aioclient_mock)
    aioclient_mock.post(f"{API}/sessions/sign-in", status=201, json=SIGN_IN_ATTEMPT)
    aioclient_mock.get(
        f"{API}/sessions/sign-in/{SIGN_IN_ATTEMPT['id']}",
        json={"status": "error", "code": "timeout", "error": "Sign-in timed out"},
    )

    result = await hass.config_entries.flow.async_init(
        DOMAIN, context={"source": config_entries.SOURCE_USER}
    )
    result = await hass.config_entries.flow.async_configure(
        result["flow_id"], {CONF_URL: BRIDGE_URL, CONF_API_TOKEN: API_TOKEN}
    )
    assert result["type"] is FlowResultType.SHOW_PROGRESS
    await hass.async_block_till_done()
    result = await hass.config_entries.flow.async_configure(result["flow_id"])
    assert result["type"] is FlowResultType.FORM
    assert result["step_id"] == "sign_in_failed"
    assert result["description_placeholders"] == {"error": "Sign-in timed out"}

    aioclient_mock.clear_requests()
    _mock_sign_in(aioclient_mock)
    result = await hass.config_entries.flow.async_configure(result["flow_id"], {})
    result = await _finish_sign_in(hass, result)
    assert result["step_id"] == "details"


async def test_user_flow_reuses_bridge_of_existing_agent(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker, mock_config_entry: MockConfigEntry
) -> None:
    """Test another agent is added on the existing agent's bridge without asking for it."""
    mock_config_entry.add_to_hass(hass)
    _mock_health(aioclient_mock)
    _mock_sessions(aioclient_mock, [{"session_id": SESSION_ID, "account": ACCOUNT}])
    _mock_sign_in(aioclient_mock, account=OTHER_ACCOUNT)

    result = await hass.config_entries.flow.async_init(
        DOMAIN, context={"source": config_entries.SOURCE_USER}
    )
    assert result["type"] is FlowResultType.FORM
    assert result["step_id"] == "pick_session"
    assert result["description_placeholders"] == {"url": BRIDGE_URL}
    assert _select_values(result, CONF_PICK_SESSION) == [SESSION_ID, NEW_SESSION, OTHER_BRIDGE]

    result = await hass.config_entries.flow.async_configure(
        result["flow_id"], {CONF_PICK_SESSION: NEW_SESSION}
    )
    result = await _finish_sign_in(hass, result)
    assert result["step_id"] == "details"
    result = await hass.config_entries.flow.async_configure(
        result["flow_id"], {CONF_NAME: "Second", CONF_FOLDER: "Backups"}
    )
    assert result["type"] is FlowResultType.CREATE_ENTRY
    assert result["data"] == {
        CONF_URL: BRIDGE_URL,
        CONF_API_TOKEN: API_TOKEN,
        CONF_SESSION_ID: SIGN_IN_SESSION_ID,
        CONF_FOLDER: "Backups",
        CONF_ACCOUNT_ID: OTHER_ACCOUNT["uid"],
        CONF_ACCOUNT_EMAIL: OTHER_ACCOUNT["email"],
    }
    # Every request went to the bridge with the existing agent's token.
    assert {call[3]["Authorization"] for call in aioclient_mock.mock_calls} == {
        f"Bearer {API_TOKEN}"
    }


async def test_user_flow_existing_agent_connect_to_other_bridge(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker, mock_config_entry: MockConfigEntry
) -> None:
    """Test an agent can still be added on a bridge the existing agents do not use."""
    mock_config_entry.add_to_hass(hass)
    _mock_health(aioclient_mock)
    _mock_sessions(aioclient_mock)
    _mock_health(aioclient_mock, OTHER_API)
    _mock_sessions(
        aioclient_mock, [{"session_id": OTHER_SESSION_ID, "account": OTHER_ACCOUNT}], OTHER_API
    )

    result = await hass.config_entries.flow.async_init(
        DOMAIN, context={"source": config_entries.SOURCE_USER}
    )
    # No session to reuse, but the choice is still shown to offer a different bridge.
    assert result["step_id"] == "pick_session"
    assert _select_values(result, CONF_PICK_SESSION) == [NEW_SESSION, OTHER_BRIDGE]

    result = await hass.config_entries.flow.async_configure(
        result["flow_id"], {CONF_PICK_SESSION: OTHER_BRIDGE}
    )
    assert result["type"] is FlowResultType.FORM
    assert result["step_id"] == "user"
    assert _suggested_values(result) == {}

    result = await hass.config_entries.flow.async_configure(
        result["flow_id"], {CONF_URL: OTHER_BRIDGE_URL, CONF_API_TOKEN: OTHER_API_TOKEN}
    )
    assert result["step_id"] == "pick_session"
    assert result["description_placeholders"] == {"url": OTHER_BRIDGE_URL}
    # This bridge was entered by hand, so there is no other one to offer.
    assert _select_values(result, CONF_PICK_SESSION) == [OTHER_SESSION_ID, NEW_SESSION]

    result = await hass.config_entries.flow.async_configure(
        result["flow_id"], {CONF_PICK_SESSION: OTHER_SESSION_ID}
    )
    result = await hass.config_entries.flow.async_configure(
        result["flow_id"], {CONF_NAME: "Other", CONF_FOLDER: "Backups"}
    )
    assert result["type"] is FlowResultType.CREATE_ENTRY
    assert result["data"][CONF_URL] == OTHER_BRIDGE_URL
    assert result["data"][CONF_API_TOKEN] == OTHER_API_TOKEN
    assert result["data"][CONF_SESSION_ID] == OTHER_SESSION_ID


@pytest.mark.parametrize(
    ("health", "errors"),
    [
        (
            {"status": 403, "json": bridge_error("invalid_api_token", "bad")},
            {CONF_API_TOKEN: "invalid_api_token"},
        ),
        ({"exc": ClientConnectionError()}, {"base": "cannot_connect"}),
    ],
)
async def test_user_flow_existing_agent_bridge_fails(
    hass: HomeAssistant,
    aioclient_mock: AiohttpClientMocker,
    mock_config_entry: MockConfigEntry,
    health: dict[str, Any],
    errors: dict[str, str],
) -> None:
    """Test the stored bridge details are asked for, filled in, when they no longer work."""
    mock_config_entry.add_to_hass(hass)
    aioclient_mock.get(f"{API}/health", **health)

    result = await hass.config_entries.flow.async_init(
        DOMAIN, context={"source": config_entries.SOURCE_USER}
    )
    assert result["type"] is FlowResultType.FORM
    assert result["step_id"] == "user"
    assert result["errors"] == errors
    assert _suggested_values(result) == {CONF_URL: BRIDGE_URL, CONF_API_TOKEN: API_TOKEN}

    aioclient_mock.clear_requests()
    _mock_health(aioclient_mock)
    _mock_sessions(aioclient_mock)
    _mock_sign_in(aioclient_mock)
    result = await hass.config_entries.flow.async_configure(
        result["flow_id"], {CONF_URL: BRIDGE_URL, CONF_API_TOKEN: "new-token"}
    )
    result = await _finish_sign_in(hass, result)
    result = await hass.config_entries.flow.async_configure(
        result["flow_id"], {CONF_NAME: "Second", CONF_FOLDER: "Backups"}
    )
    assert result["type"] is FlowResultType.CREATE_ENTRY
    assert result["data"][CONF_API_TOKEN] == "new-token"


async def test_user_flow_pick_bridge(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker, mock_config_entry: MockConfigEntry
) -> None:
    """Test choosing between the bridges of the existing agents."""
    mock_config_entry.add_to_hass(hass)
    _add_agent_on_other_bridge(hass, mock_config_entry)
    _mock_health(aioclient_mock)
    _mock_sessions(aioclient_mock, [{"session_id": SESSION_ID, "account": ACCOUNT}])

    result = await hass.config_entries.flow.async_init(
        DOMAIN, context={"source": config_entries.SOURCE_USER}
    )
    assert result["type"] is FlowResultType.FORM
    assert result["step_id"] == "pick_bridge"
    *bridges, last = _select_values(result, CONF_PICK_BRIDGE)
    assert sorted(bridges) == sorted([BRIDGE_URL, OTHER_BRIDGE_URL])
    assert last == OTHER_BRIDGE

    result = await hass.config_entries.flow.async_configure(
        result["flow_id"], {CONF_PICK_BRIDGE: BRIDGE_URL}
    )
    assert result["step_id"] == "pick_session"
    assert result["description_placeholders"] == {"url": BRIDGE_URL}
    # The bridge was just chosen, so the account choice does not offer another one.
    assert _select_values(result, CONF_PICK_SESSION) == [SESSION_ID, NEW_SESSION]

    result = await hass.config_entries.flow.async_configure(
        result["flow_id"], {CONF_PICK_SESSION: SESSION_ID}
    )
    result = await hass.config_entries.flow.async_configure(
        result["flow_id"], {CONF_NAME: "Shared", CONF_FOLDER: "Backups"}
    )
    assert result["type"] is FlowResultType.CREATE_ENTRY
    assert result["data"][CONF_URL] == BRIDGE_URL
    assert result["data"][CONF_API_TOKEN] == API_TOKEN
    assert result["data"][CONF_SESSION_ID] == SESSION_ID


async def test_user_flow_pick_bridge_connect_to_other_bridge(
    hass: HomeAssistant, mock_config_entry: MockConfigEntry
) -> None:
    """Test the bridge choice also leads to entering a different bridge."""
    mock_config_entry.add_to_hass(hass)
    _add_agent_on_other_bridge(hass, mock_config_entry)

    result = await hass.config_entries.flow.async_init(
        DOMAIN, context={"source": config_entries.SOURCE_USER}
    )
    assert result["step_id"] == "pick_bridge"
    result = await hass.config_entries.flow.async_configure(
        result["flow_id"], {CONF_PICK_BRIDGE: OTHER_BRIDGE}
    )
    assert result["type"] is FlowResultType.FORM
    assert result["step_id"] == "user"
    assert _suggested_values(result) == {}


async def test_user_flow_reuses_token_of_loaded_agent(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker, mock_config_entry: MockConfigEntry
) -> None:
    """Test a loaded agent's token wins when the agents of one bridge hold different ones."""
    loaded = MockConfigEntry(
        domain=DOMAIN,
        title="Loaded",
        data=mock_config_entry.data,
        state=ConfigEntryState.LOADED,
    )
    loaded.add_to_hass(hass)
    # Newer, but its token was rejected at setup.
    MockConfigEntry(
        domain=DOMAIN,
        title="Stale",
        data={**mock_config_entry.data, CONF_API_TOKEN: "stale-token"},
        state=ConfigEntryState.SETUP_ERROR,
    ).add_to_hass(hass)
    _mock_health(aioclient_mock)
    _mock_sessions(aioclient_mock, [{"session_id": SESSION_ID, "account": ACCOUNT}])

    result = await hass.config_entries.flow.async_init(
        DOMAIN, context={"source": config_entries.SOURCE_USER}
    )
    assert result["step_id"] == "pick_session"
    result = await hass.config_entries.flow.async_configure(
        result["flow_id"], {CONF_PICK_SESSION: SESSION_ID}
    )
    result = await hass.config_entries.flow.async_configure(
        result["flow_id"], {CONF_NAME: "Third", CONF_FOLDER: "Backups"}
    )
    assert result["type"] is FlowResultType.CREATE_ENTRY
    assert result["data"][CONF_API_TOKEN] == API_TOKEN


async def test_user_flow_reuse_existing_session(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker
) -> None:
    """Test a new agent can reuse a Proton session already on the bridge."""
    _mock_health(aioclient_mock)
    _mock_sessions(aioclient_mock, [{"session_id": SESSION_ID, "account": ACCOUNT}])

    result = await hass.config_entries.flow.async_init(
        DOMAIN, context={"source": config_entries.SOURCE_USER}
    )
    result = await hass.config_entries.flow.async_configure(
        result["flow_id"], {CONF_URL: BRIDGE_URL, CONF_API_TOKEN: API_TOKEN}
    )
    assert result["type"] is FlowResultType.FORM
    assert result["step_id"] == "pick_session"

    result = await hass.config_entries.flow.async_configure(
        result["flow_id"], {CONF_PICK_SESSION: SESSION_ID}
    )
    assert result["type"] is FlowResultType.FORM
    assert result["step_id"] == "details"
    assert result["description_placeholders"] == {"email": ACCOUNT_EMAIL}

    result = await hass.config_entries.flow.async_configure(
        result["flow_id"], {CONF_NAME: "Shared", CONF_FOLDER: "Backups"}
    )
    assert result["type"] is FlowResultType.CREATE_ENTRY
    assert result["data"][CONF_SESSION_ID] == SESSION_ID
    assert result["data"][CONF_ACCOUNT_ID] == ACCOUNT_UID
    # Reusing a session must not start a new browser sign-in.
    assert not any(
        call[0] == "POST" and call[1].path == "/api/v1/sessions/sign-in"
        for call in aioclient_mock.mock_calls
    )


async def test_user_flow_pick_new_account(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker
) -> None:
    """Test choosing "new account" at the session step signs in fresh."""
    _mock_health(aioclient_mock)
    _mock_sessions(aioclient_mock, [{"session_id": SESSION_ID, "account": ACCOUNT}])
    _mock_sign_in(aioclient_mock)

    result = await hass.config_entries.flow.async_init(
        DOMAIN, context={"source": config_entries.SOURCE_USER}
    )
    result = await hass.config_entries.flow.async_configure(
        result["flow_id"], {CONF_URL: BRIDGE_URL, CONF_API_TOKEN: API_TOKEN}
    )
    assert result["step_id"] == "pick_session"
    result = await hass.config_entries.flow.async_configure(
        result["flow_id"], {CONF_PICK_SESSION: NEW_SESSION}
    )
    result = await _finish_sign_in(hass, result)
    assert result["step_id"] == "details"
    result = await hass.config_entries.flow.async_configure(
        result["flow_id"], {CONF_NAME: "Fresh", CONF_FOLDER: "Backups"}
    )
    assert result["type"] is FlowResultType.CREATE_ENTRY
    assert result["data"][CONF_SESSION_ID] == SIGN_IN_SESSION_ID


async def test_user_flow_abandoned_after_sign_in_discards_session(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker
) -> None:
    """Test abandoning the flow after signing in deletes the orphaned session."""
    _mock_health(aioclient_mock)
    _mock_sessions(aioclient_mock)
    _mock_sign_in(aioclient_mock)
    aioclient_mock.delete(f"{API}/sessions/{SIGN_IN_SESSION_ID}", status=204)

    result = await hass.config_entries.flow.async_init(
        DOMAIN, context={"source": config_entries.SOURCE_USER}
    )
    result = await hass.config_entries.flow.async_configure(
        result["flow_id"], {CONF_URL: BRIDGE_URL, CONF_API_TOKEN: API_TOKEN}
    )
    result = await _finish_sign_in(hass, result)
    assert result["step_id"] == "details"

    # Abandon the flow before naming the agent; the fresh session is orphaned.
    hass.config_entries.flow.async_abort(result["flow_id"])
    await hass.async_block_till_done()
    assert any(
        call[0] == "DELETE" and call[1].path == f"/api/v1/sessions/{SIGN_IN_SESSION_ID}"
        for call in aioclient_mock.mock_calls
    )


SIGN_IN_STATUS_URL = f"{API}/sessions/sign-in/{SIGN_IN_ATTEMPT['id']}"


async def _abandon_during_sign_in(hass: HomeAssistant, *, agent_exists: bool = False) -> None:
    """Start a sign-in and close the flow before it has polled the bridge.

    With an agent on the bridge the flow reuses its bridge, so the sign-in is
    chosen instead of entering the bridge.
    """
    result = await hass.config_entries.flow.async_init(
        DOMAIN, context={"source": config_entries.SOURCE_USER}
    )
    if agent_exists:
        assert result["step_id"] == "pick_session"
        user_input = {CONF_PICK_SESSION: NEW_SESSION}
    else:
        assert result["step_id"] == "user"
        user_input = {CONF_URL: BRIDGE_URL, CONF_API_TOKEN: API_TOKEN}
    result = await hass.config_entries.flow.async_configure(result["flow_id"], user_input)
    assert result["type"] is FlowResultType.SHOW_PROGRESS
    hass.config_entries.flow.async_abort(result["flow_id"])
    await hass.async_block_till_done()


def _deleted_paths(aioclient_mock: AiohttpClientMocker) -> list[str]:
    return [call[1].path for call in aioclient_mock.mock_calls if call[0] == "DELETE"]


async def test_user_flow_abandoned_during_sign_in_cancels_it(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker
) -> None:
    """Test abandoning the flow while signing in cancels the sign-in on the bridge."""
    _mock_health(aioclient_mock)
    _mock_sessions(aioclient_mock)
    aioclient_mock.post(f"{API}/sessions/sign-in", status=201, json=SIGN_IN_ATTEMPT)
    aioclient_mock.delete(SIGN_IN_STATUS_URL, status=204)
    aioclient_mock.get(
        SIGN_IN_STATUS_URL,
        json={"status": "error", "code": "cancelled", "error": "Sign-in cancelled"},
    )

    await _abandon_during_sign_in(hass)

    assert _deleted_paths(aioclient_mock) == [f"/api/v1/sessions/sign-in/{SIGN_IN_ATTEMPT['id']}"]


async def test_user_flow_abandoned_as_sign_in_completes_discards_session(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker
) -> None:
    """Test a sign-in that completed unseen by the abandoned flow leaves no session behind.

    The bridge cannot cancel a sign-in that is already done, so its session
    would stay signed in with no agent ever using it.
    """
    _mock_health(aioclient_mock)
    _mock_sessions(aioclient_mock)
    _mock_sign_in(aioclient_mock)
    aioclient_mock.delete(SIGN_IN_STATUS_URL, status=204)
    aioclient_mock.delete(f"{API}/sessions/{SIGN_IN_SESSION_ID}", status=204)

    await _abandon_during_sign_in(hass)

    assert _deleted_paths(aioclient_mock) == [
        f"/api/v1/sessions/sign-in/{SIGN_IN_ATTEMPT['id']}",
        f"/api/v1/sessions/{SIGN_IN_SESSION_ID}",
    ]


async def test_user_flow_abandoned_as_sign_in_completes_keeps_session_in_use(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker, mock_config_entry: MockConfigEntry
) -> None:
    """Test the clean-up of an abandoned sign-in never deletes a session an agent uses."""
    mock_config_entry.add_to_hass(hass)
    _mock_health(aioclient_mock)
    _mock_sessions(aioclient_mock)
    _mock_sign_in(aioclient_mock, session_id=SESSION_ID)
    aioclient_mock.delete(SIGN_IN_STATUS_URL, status=204)
    aioclient_mock.delete(f"{API}/sessions/{SESSION_ID}", status=204)

    await _abandon_during_sign_in(hass, agent_exists=True)

    assert _deleted_paths(aioclient_mock) == [f"/api/v1/sessions/sign-in/{SIGN_IN_ATTEMPT['id']}"]


def _discovery_info(token: str = API_TOKEN, uuid: str = "1234") -> HassioServiceInfo:
    return HassioServiceInfo(
        config={
            "host": "bridge.local",
            "port": 8099,
            "url": BRIDGE_URL,
            "api_token": token,
            "addon": "Proton Drive Bridge",
        },
        name="Proton Drive Bridge",
        slug="proton_drive_bridge",
        uuid=uuid,
    )


async def test_hassio_discovery(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker
) -> None:
    """Test setting up from Supervisor discovery."""
    _mock_health(aioclient_mock)
    _mock_sessions(aioclient_mock)
    _mock_sign_in(aioclient_mock)

    result = await hass.config_entries.flow.async_init(
        DOMAIN, context={"source": config_entries.SOURCE_HASSIO}, data=_discovery_info()
    )
    assert result["type"] is FlowResultType.FORM
    assert result["step_id"] == "hassio_confirm"
    assert result["description_placeholders"] == {"addon": "Proton Drive Bridge"}

    duplicate = await hass.config_entries.flow.async_init(
        DOMAIN, context={"source": config_entries.SOURCE_HASSIO}, data=_discovery_info(uuid="5678")
    )
    assert duplicate["type"] is FlowResultType.ABORT
    assert duplicate["reason"] == "already_in_progress"

    result = await hass.config_entries.flow.async_configure(result["flow_id"], {})
    result = await _finish_sign_in(hass, result)
    assert result["step_id"] == "details"
    result = await hass.config_entries.flow.async_configure(
        result["flow_id"], {CONF_NAME: ACCOUNT_EMAIL, CONF_FOLDER: "Backups"}
    )
    assert result["type"] is FlowResultType.CREATE_ENTRY
    assert result["data"][CONF_URL] == BRIDGE_URL
    assert result["data"][CONF_API_TOKEN] == API_TOKEN
    assert result["data"][CONF_SESSION_ID] == SIGN_IN_SESSION_ID


async def test_hassio_discovery_updates_token(
    hass: HomeAssistant, mock_config_entry: MockConfigEntry
) -> None:
    """Test a rediscovered bridge with a new token updates existing entries."""
    mock_config_entry.add_to_hass(hass)
    result = await hass.config_entries.flow.async_init(
        DOMAIN,
        context={"source": config_entries.SOURCE_HASSIO},
        data=_discovery_info(token="rotated-token"),
    )
    assert result["type"] is FlowResultType.ABORT
    assert result["reason"] == "already_configured"
    assert mock_config_entry.data[CONF_API_TOKEN] == "rotated-token"


async def test_hassio_discovery_invalid(hass: HomeAssistant) -> None:
    """Test discovery without a token aborts."""
    info = HassioServiceInfo(
        config={"host": "bridge.local", "port": 8099}, name="x", slug="x", uuid="1"
    )
    result = await hass.config_entries.flow.async_init(
        DOMAIN, context={"source": config_entries.SOURCE_HASSIO}, data=info
    )
    assert result["type"] is FlowResultType.ABORT
    assert result["reason"] == "discovery_invalid"


async def test_reauth_flow(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker, mock_config_entry: MockConfigEntry
) -> None:
    """Test re-authentication signs in a fresh session for the same account."""
    mock_config_entry.add_to_hass(hass)
    _mock_health(aioclient_mock)
    _mock_sign_in(aioclient_mock)
    aioclient_mock.delete(f"{API}/sessions/{SESSION_ID}", status=204)  # old session sign-out

    result = await mock_config_entry.start_reauth_flow(hass)
    assert result["type"] is FlowResultType.FORM
    assert result["step_id"] == "reauth_confirm"
    assert result["description_placeholders"]["email"] == ACCOUNT_EMAIL

    result = await hass.config_entries.flow.async_configure(
        result["flow_id"], {CONF_URL: BRIDGE_URL, CONF_API_TOKEN: "new-token"}
    )
    result = await _finish_sign_in(hass, result)
    assert result["type"] is FlowResultType.ABORT
    assert result["reason"] == "reauth_successful"
    assert mock_config_entry.data[CONF_API_TOKEN] == "new-token"
    assert mock_config_entry.data[CONF_SESSION_ID] == SIGN_IN_SESSION_ID
    # The replaced session is signed out on the bridge.
    assert any(
        call[0] == "DELETE" and call[1].path == f"/api/v1/sessions/{SESSION_ID}"
        for call in aioclient_mock.mock_calls
    )


async def test_reauth_flow_wrong_account(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker, mock_config_entry: MockConfigEntry
) -> None:
    """Test re-authentication with another Proton account aborts and is discarded."""
    mock_config_entry.add_to_hass(hass)
    _mock_health(aioclient_mock)
    _mock_sign_in(aioclient_mock, account=OTHER_ACCOUNT)
    aioclient_mock.delete(f"{API}/sessions/{SIGN_IN_SESSION_ID}", status=204)

    result = await mock_config_entry.start_reauth_flow(hass)
    result = await hass.config_entries.flow.async_configure(
        result["flow_id"], {CONF_URL: BRIDGE_URL, CONF_API_TOKEN: API_TOKEN}
    )
    result = await _finish_sign_in(hass, result)
    assert result["type"] is FlowResultType.ABORT
    assert result["reason"] == "wrong_account"
    assert result["description_placeholders"] == {"email": OTHER_ACCOUNT["email"]}
    # The wrong new session is discarded on the bridge.
    assert any(
        call[0] == "DELETE" and call[1].path == f"/api/v1/sessions/{SIGN_IN_SESSION_ID}"
        for call in aioclient_mock.mock_calls
    )


async def test_reauth_flow_shared_session_kept(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker, mock_config_entry: MockConfigEntry
) -> None:
    """Test reauth does not sign out a session another agent still shares."""
    mock_config_entry.add_to_hass(hass)
    sibling = MockConfigEntry(
        domain=DOMAIN,
        title="Sibling",
        data={**mock_config_entry.data, CONF_FOLDER: "Other"},
    )
    sibling.add_to_hass(hass)
    _mock_health(aioclient_mock)
    _mock_sign_in(aioclient_mock)
    aioclient_mock.delete(f"{API}/sessions/{SESSION_ID}", status=204)

    result = await mock_config_entry.start_reauth_flow(hass)
    result = await hass.config_entries.flow.async_configure(
        result["flow_id"], {CONF_URL: BRIDGE_URL, CONF_API_TOKEN: API_TOKEN}
    )
    result = await _finish_sign_in(hass, result)
    assert result["type"] is FlowResultType.ABORT
    assert result["reason"] == "reauth_successful"
    assert mock_config_entry.data[CONF_SESSION_ID] == SIGN_IN_SESSION_ID
    # The sibling still uses the old session, so it is left signed in.
    assert sibling.data[CONF_SESSION_ID] == SESSION_ID
    assert not any(
        call[0] == "DELETE" and call[1].path == f"/api/v1/sessions/{SESSION_ID}"
        for call in aioclient_mock.mock_calls
    )


async def test_reconfigure_flow(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker, mock_config_entry: MockConfigEntry
) -> None:
    """Test changing the name and folder through the reconfigure flow."""
    mock_config_entry.add_to_hass(hass)
    _mock_health(aioclient_mock)

    result = await mock_config_entry.start_reconfigure_flow(hass)
    assert result["type"] is FlowResultType.FORM
    assert result["step_id"] == "reconfigure"

    result = await hass.config_entries.flow.async_configure(
        result["flow_id"],
        {
            CONF_NAME: "Renamed",
            CONF_URL: BRIDGE_URL,
            CONF_API_TOKEN: API_TOKEN,
            CONF_FOLDER: "New/Folder",
        },
    )
    assert result["type"] is FlowResultType.ABORT
    assert result["reason"] == "reconfigure_successful"
    assert mock_config_entry.title == "Renamed"
    assert mock_config_entry.data[CONF_FOLDER] == "New/Folder"
    assert mock_config_entry.data[CONF_SESSION_ID] == SESSION_ID  # unchanged


async def test_reconfigure_flow_invalid_folder(
    hass: HomeAssistant, mock_config_entry: MockConfigEntry
) -> None:
    """Test an invalid folder is rejected during reconfiguration."""
    mock_config_entry.add_to_hass(hass)
    result = await mock_config_entry.start_reconfigure_flow(hass)
    result = await hass.config_entries.flow.async_configure(
        result["flow_id"],
        {CONF_NAME: "x", CONF_URL: BRIDGE_URL, CONF_API_TOKEN: API_TOKEN, CONF_FOLDER: "../x"},
    )
    assert result["type"] is FlowResultType.FORM
    assert result["errors"] == {CONF_FOLDER: "invalid_folder"}
