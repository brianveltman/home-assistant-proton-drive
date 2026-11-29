"""Tests for the Proton Drive Backup config flow."""

from __future__ import annotations

from unittest.mock import AsyncMock

from aiohttp import ClientConnectionError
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
from homeassistant import config_entries
from homeassistant.const import CONF_URL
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
    FOLDER,
    OTHER_ACCOUNT,
    SIGN_IN_ATTEMPT,
    bridge_error,
)

pytestmark = pytest.mark.usefixtures("mock_setup_entry")


def _mock_health(aioclient_mock: AiohttpClientMocker) -> None:
    aioclient_mock.get(f"{API}/health", json={"status": "ok", "version": "0.1.0"})


def _mock_sign_in(aioclient_mock: AiohttpClientMocker, account: dict | None = ACCOUNT) -> None:
    aioclient_mock.post(f"{API}/session/sign-in", status=201, json=SIGN_IN_ATTEMPT)
    aioclient_mock.get(
        f"{API}/session/sign-in/{SIGN_IN_ATTEMPT['id']}",
        json={"status": "done", "account": account},
    )


async def _finish_sign_in(hass: HomeAssistant, result: dict) -> dict:
    """Drive the sign-in progress step until the next step is shown."""
    assert result["type"] is FlowResultType.SHOW_PROGRESS
    assert result["step_id"] == "sign_in"
    assert result["progress_action"] == "wait_for_sign_in"
    assert result["description_placeholders"] == {"url": SIGN_IN_ATTEMPT["sign_in_url"]}

    # The sign-in task resolves while idle; the next configure returns the
    # following step (folder form, or an abort).
    await hass.async_block_till_done()
    return await hass.config_entries.flow.async_configure(result["flow_id"])


async def test_user_flow_with_browser_sign_in(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker, mock_setup_entry: AsyncMock
) -> None:
    """Test the full manual flow with a browser sign-in."""
    _mock_health(aioclient_mock)
    aioclient_mock.get(f"{API}/session", json={"signed_in": False, "account": None})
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
    assert result["step_id"] == "folder"
    assert result["description_placeholders"] == {"email": ACCOUNT_EMAIL}

    result = await hass.config_entries.flow.async_configure(
        result["flow_id"], {CONF_FOLDER: " Backups / Home Assistant "}
    )
    assert result["type"] is FlowResultType.CREATE_ENTRY
    assert result["title"] == ACCOUNT_EMAIL
    assert result["data"] == {
        CONF_URL: BRIDGE_URL,
        CONF_API_TOKEN: API_TOKEN,
        CONF_FOLDER: "Backups/Home Assistant",
        CONF_ACCOUNT_ID: ACCOUNT_UID,
        CONF_ACCOUNT_EMAIL: ACCOUNT_EMAIL,
    }
    assert result["result"].unique_id == ACCOUNT_UID
    assert len(mock_setup_entry.mock_calls) == 1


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
    aioclient_mock.get(f"{API}/session", json={"signed_in": True, "account": ACCOUNT})
    result = await hass.config_entries.flow.async_configure(
        result["flow_id"], {CONF_URL: BRIDGE_URL, CONF_API_TOKEN: API_TOKEN}
    )
    assert result["type"] is FlowResultType.MENU
    assert result["step_id"] == "account"


async def test_user_flow_invalid_token(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker
) -> None:
    """Test a rejected API token."""
    _mock_health(aioclient_mock)
    aioclient_mock.get(
        f"{API}/session", status=403, json=bridge_error("invalid_api_token", "bad token")
    )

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
    _mock_health(aioclient_mock)
    aioclient_mock.get(f"{API}/session", status=502, json=bridge_error("proton_api_error", "boom"))

    result = await hass.config_entries.flow.async_init(
        DOMAIN, context={"source": config_entries.SOURCE_USER}
    )
    result = await hass.config_entries.flow.async_configure(
        result["flow_id"], {CONF_URL: BRIDGE_URL, CONF_API_TOKEN: API_TOKEN}
    )
    assert result["type"] is FlowResultType.FORM
    assert result["errors"] == {"base": "bridge_error"}
    assert result["description_placeholders"] == {"error": "boom"}


async def test_user_flow_keep_existing_account(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker
) -> None:
    """Test using the account the bridge is already signed in with."""
    _mock_health(aioclient_mock)
    aioclient_mock.get(f"{API}/session", json={"signed_in": True, "account": ACCOUNT})

    result = await hass.config_entries.flow.async_init(
        DOMAIN, context={"source": config_entries.SOURCE_USER}
    )
    result = await hass.config_entries.flow.async_configure(
        result["flow_id"], {CONF_URL: BRIDGE_URL, CONF_API_TOKEN: API_TOKEN}
    )
    assert result["type"] is FlowResultType.MENU
    assert result["step_id"] == "account"
    assert result["menu_options"] == ["keep_account", "sign_in"]
    assert result["description_placeholders"] == {"email": ACCOUNT_EMAIL}

    result = await hass.config_entries.flow.async_configure(
        result["flow_id"], {"next_step_id": "keep_account"}
    )
    assert result["type"] is FlowResultType.FORM
    assert result["step_id"] == "folder"

    result = await hass.config_entries.flow.async_configure(result["flow_id"], {})
    assert result["type"] is FlowResultType.CREATE_ENTRY
    assert result["data"][CONF_FOLDER] == FOLDER
    assert result["result"].unique_id == ACCOUNT_UID


async def test_user_flow_sign_in_with_other_account(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker
) -> None:
    """Test choosing to sign in again although the bridge is signed in."""
    _mock_health(aioclient_mock)
    aioclient_mock.get(f"{API}/session", json={"signed_in": True, "account": OTHER_ACCOUNT})
    _mock_sign_in(aioclient_mock)

    result = await hass.config_entries.flow.async_init(
        DOMAIN, context={"source": config_entries.SOURCE_USER}
    )
    result = await hass.config_entries.flow.async_configure(
        result["flow_id"], {CONF_URL: BRIDGE_URL, CONF_API_TOKEN: API_TOKEN}
    )
    result = await hass.config_entries.flow.async_configure(
        result["flow_id"], {"next_step_id": "sign_in"}
    )
    result = await _finish_sign_in(hass, result)
    assert result["step_id"] == "folder"
    assert result["description_placeholders"] == {"email": ACCOUNT_EMAIL}


async def test_user_flow_sign_in_failed_then_retry(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker
) -> None:
    """Test a failed sign-in can be retried."""
    _mock_health(aioclient_mock)
    aioclient_mock.get(f"{API}/session", json={"signed_in": False, "account": None})
    aioclient_mock.post(f"{API}/session/sign-in", status=201, json=SIGN_IN_ATTEMPT)
    aioclient_mock.get(
        f"{API}/session/sign-in/{SIGN_IN_ATTEMPT['id']}",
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
    assert result["step_id"] == "folder"


async def test_user_flow_already_configured_bridge(
    hass: HomeAssistant, mock_config_entry: MockConfigEntry
) -> None:
    """Test a bridge URL that is already configured aborts."""
    mock_config_entry.add_to_hass(hass)
    result = await hass.config_entries.flow.async_init(
        DOMAIN, context={"source": config_entries.SOURCE_USER}
    )
    result = await hass.config_entries.flow.async_configure(
        result["flow_id"], {CONF_URL: BRIDGE_URL, CONF_API_TOKEN: "other"}
    )
    assert result["type"] is FlowResultType.ABORT
    assert result["reason"] == "already_configured"


async def test_user_flow_already_configured_account(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker, mock_config_entry: MockConfigEntry
) -> None:
    """Test a Proton account that is already configured aborts."""
    mock_config_entry.add_to_hass(hass)
    other_url = "http://other-bridge:8099"
    aioclient_mock.get(f"{other_url}/api/v1/health", json={"status": "ok"})
    aioclient_mock.get(
        f"{other_url}/api/v1/session", json={"signed_in": True, "account": ACCOUNT}
    )

    result = await hass.config_entries.flow.async_init(
        DOMAIN, context={"source": config_entries.SOURCE_USER}
    )
    result = await hass.config_entries.flow.async_configure(
        result["flow_id"], {CONF_URL: other_url, CONF_API_TOKEN: API_TOKEN}
    )
    result = await hass.config_entries.flow.async_configure(
        result["flow_id"], {"next_step_id": "keep_account"}
    )
    result = await hass.config_entries.flow.async_configure(result["flow_id"], {})
    assert result["type"] is FlowResultType.ABORT
    assert result["reason"] == "already_configured"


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
    aioclient_mock.get(f"{API}/session", json={"signed_in": False, "account": None})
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
    assert result["step_id"] == "folder"
    result = await hass.config_entries.flow.async_configure(result["flow_id"], {})
    assert result["type"] is FlowResultType.CREATE_ENTRY
    assert result["data"][CONF_URL] == BRIDGE_URL
    assert result["data"][CONF_API_TOKEN] == API_TOKEN
    assert result["result"].unique_id == ACCOUNT_UID


async def test_hassio_discovery_updates_token(
    hass: HomeAssistant, mock_config_entry: MockConfigEntry
) -> None:
    """Test a rediscovered bridge with a new token updates the entry."""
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


async def test_reauth_flow_session_still_valid(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker, mock_config_entry: MockConfigEntry
) -> None:
    """Test re-authentication with a new token when the bridge is signed in."""
    mock_config_entry.add_to_hass(hass)
    _mock_health(aioclient_mock)
    aioclient_mock.get(f"{API}/session", json={"signed_in": True, "account": ACCOUNT})

    result = await mock_config_entry.start_reauth_flow(hass)
    assert result["type"] is FlowResultType.FORM
    assert result["step_id"] == "reauth_confirm"
    # Home Assistant adds a "name" placeholder for reauth flows automatically.
    assert result["description_placeholders"]["email"] == ACCOUNT_EMAIL

    result = await hass.config_entries.flow.async_configure(
        result["flow_id"], {CONF_URL: BRIDGE_URL, CONF_API_TOKEN: "new-token"}
    )
    assert result["type"] is FlowResultType.ABORT
    assert result["reason"] == "reauth_successful"
    assert mock_config_entry.data[CONF_API_TOKEN] == "new-token"
    assert mock_config_entry.data[CONF_FOLDER] == FOLDER


async def test_reauth_flow_sign_in_again(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker, mock_config_entry: MockConfigEntry
) -> None:
    """Test re-authentication when the Proton session expired."""
    mock_config_entry.add_to_hass(hass)
    _mock_health(aioclient_mock)
    aioclient_mock.get(f"{API}/session", json={"signed_in": False, "account": None})
    _mock_sign_in(aioclient_mock)

    result = await mock_config_entry.start_reauth_flow(hass)
    result = await hass.config_entries.flow.async_configure(
        result["flow_id"], {CONF_URL: BRIDGE_URL, CONF_API_TOKEN: API_TOKEN}
    )
    result = await _finish_sign_in(hass, result)
    assert result["type"] is FlowResultType.ABORT
    assert result["reason"] == "reauth_successful"


async def test_reauth_flow_wrong_account(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker, mock_config_entry: MockConfigEntry
) -> None:
    """Test re-authentication with another Proton account aborts."""
    mock_config_entry.add_to_hass(hass)
    _mock_health(aioclient_mock)
    aioclient_mock.get(f"{API}/session", json={"signed_in": False, "account": None})
    _mock_sign_in(aioclient_mock, account=OTHER_ACCOUNT)

    result = await mock_config_entry.start_reauth_flow(hass)
    result = await hass.config_entries.flow.async_configure(
        result["flow_id"], {CONF_URL: BRIDGE_URL, CONF_API_TOKEN: API_TOKEN}
    )
    result = await _finish_sign_in(hass, result)
    assert result["type"] is FlowResultType.ABORT
    assert result["reason"] == "wrong_account"
    assert result["description_placeholders"] == {"email": OTHER_ACCOUNT["email"]}


async def test_reconfigure_flow(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker, mock_config_entry: MockConfigEntry
) -> None:
    """Test changing the folder through the reconfigure flow."""
    mock_config_entry.add_to_hass(hass)
    _mock_health(aioclient_mock)
    aioclient_mock.get(f"{API}/session", json={"signed_in": True, "account": ACCOUNT})

    result = await mock_config_entry.start_reconfigure_flow(hass)
    assert result["type"] is FlowResultType.FORM
    assert result["step_id"] == "reconfigure"

    result = await hass.config_entries.flow.async_configure(
        result["flow_id"],
        {CONF_URL: BRIDGE_URL, CONF_API_TOKEN: API_TOKEN, CONF_FOLDER: "New/Folder"},
    )
    assert result["type"] is FlowResultType.ABORT
    assert result["reason"] == "reconfigure_successful"
    assert mock_config_entry.data[CONF_FOLDER] == "New/Folder"


async def test_reconfigure_flow_invalid_folder(
    hass: HomeAssistant, mock_config_entry: MockConfigEntry
) -> None:
    """Test an invalid folder is rejected during reconfiguration."""
    mock_config_entry.add_to_hass(hass)
    result = await mock_config_entry.start_reconfigure_flow(hass)
    result = await hass.config_entries.flow.async_configure(
        result["flow_id"],
        {CONF_URL: BRIDGE_URL, CONF_API_TOKEN: API_TOKEN, CONF_FOLDER: "../x"},
    )
    assert result["type"] is FlowResultType.FORM
    assert result["errors"] == {CONF_FOLDER: "invalid_folder"}
