"""Tests for the Proton Drive Bridge client: what it accepts and buffers from the bridge."""

from __future__ import annotations

import base64
from typing import Any

import pytest
from pytest_homeassistant_custom_component.test_util.aiohttp import AiohttpClientMocker

from custom_components.proton_drive.api import (
    MAX_ERROR_BYTES,
    MAX_JSON_BYTES,
    MAX_LISTING_BYTES,
    BridgeError,
    BridgeResponseTooLargeError,
    ProtonDriveBridgeClient,
)
from homeassistant.core import HomeAssistant
from homeassistant.helpers.aiohttp_client import async_get_clientsession

from .conftest import API, API_TOKEN, BRIDGE_URL, FOLDER, SESSION_ID

LISTING_URL = f"{API}/sessions/{SESSION_ID}/files"


class FakeStream:
    """A response body that counts the bytes handed out; endless without data."""

    def __init__(self, data: bytes | None = None) -> None:
        """Initialize the stream."""
        self._data = data
        self.served = 0

    async def read(self, n: int = -1) -> bytes:
        """Return up to n bytes."""
        assert n > 0, "an unbounded read of an endless body would never return"
        if self._data is None:
            chunk = b"x" * n
        else:
            chunk = self._data[self.served : self.served + n]
        self.served += len(chunk)
        return chunk


class FakeResponse:
    """The parts of an aiohttp response the client uses."""

    def __init__(
        self, stream: FakeStream, *, status: int = 200, headers: dict[str, str] | None = None
    ) -> None:
        """Initialize the response."""
        self.status = status
        self.headers = headers or {}
        self.content = stream
        self.released = False

    def release(self) -> None:
        """Record that the response was released."""
        self.released = True


class FakeSession:
    """A client session that answers every request with one response."""

    def __init__(self, response: FakeResponse) -> None:
        """Initialize the session."""
        self._response = response

    async def request(self, method: str, url: str, **kwargs: Any) -> FakeResponse:
        """Return the prepared response."""
        return self._response


def _client_for(response: FakeResponse) -> ProtonDriveBridgeClient:
    return ProtonDriveBridgeClient(FakeSession(response), BRIDGE_URL, API_TOKEN, SESSION_ID)  # type: ignore[arg-type]


async def test_read_file_returns_content_up_to_the_limit() -> None:
    """Test a file of exactly the allowed size is read in full."""
    response = FakeResponse(FakeStream(b"a" * 4096))
    content = await _client_for(response).async_read_file(FOLDER, "x.json", max_bytes=4096)
    assert content == b"a" * 4096
    assert response.released


async def test_read_file_stops_reading_at_the_limit() -> None:
    """Test a body without a declared length is cut off, not buffered to its end."""
    stream = FakeStream()
    response = FakeResponse(stream)
    limit = 3 * 1024 * 1024 + 17
    with pytest.raises(BridgeResponseTooLargeError):
        await _client_for(response).async_read_file(FOLDER, "x.json", max_bytes=limit)
    # One byte past the limit is all it takes to know the file is too large.
    assert stream.served == limit + 1
    assert response.released


async def test_read_file_ignores_an_understated_length() -> None:
    """Test a declared length below the limit does not lift the limit."""
    stream = FakeStream()
    response = FakeResponse(stream, headers={"Content-Length": "100"})
    with pytest.raises(BridgeResponseTooLargeError):
        await _client_for(response).async_read_file(FOLDER, "x.json", max_bytes=4096)
    assert stream.served == 4097


async def test_read_file_refuses_a_declared_oversize_without_reading() -> None:
    """Test a declared length above the limit is refused before any byte is read."""
    stream = FakeStream()
    response = FakeResponse(stream, headers={"Content-Length": "4097"})
    with pytest.raises(BridgeResponseTooLargeError):
        await _client_for(response).async_read_file(FOLDER, "x.json", max_bytes=4096)
    assert stream.served == 0
    assert response.released


async def test_json_responses_are_limited() -> None:
    """Test JSON bodies are not buffered beyond their limit."""
    stream = FakeStream()
    with pytest.raises(BridgeResponseTooLargeError):
        await _client_for(FakeResponse(stream)).async_health()
    assert stream.served == MAX_JSON_BYTES + 1

    stream = FakeStream()
    with pytest.raises(BridgeResponseTooLargeError):
        await _client_for(FakeResponse(stream)).async_list_files(FOLDER, inline_max_bytes=1024)
    assert stream.served == MAX_LISTING_BYTES + 1


async def test_error_bodies_are_limited() -> None:
    """Test an oversized error body is cut off and not echoed into the error."""
    stream = FakeStream()
    response = FakeResponse(stream, status=500)
    with pytest.raises(BridgeError) as err:
        await _client_for(response).async_health()
    assert stream.served == MAX_ERROR_BYTES + 1
    assert str(err.value) == "HTTP 500"
    assert err.value.status == 500
    assert response.released


def _inline(content: bytes) -> str:
    return base64.b64encode(content).decode()


async def test_list_files_accepts_only_the_inlined_content_it_asked_for(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker
) -> None:
    """Test inlined content is kept for matching files within the limit only."""
    limit = 16
    entries = [
        {"name": "a.metadata.json", "type": "file", "uid": "1", "size": 2,
         "content_base64": _inline(b"{}")},
        {"name": "B.METADATA.JSON", "type": "file", "uid": "2", "size": limit,
         "content_base64": _inline(b"x" * limit)},
        # Not a sidecar: nothing was asked for, so nothing is kept.
        {"name": "photo.jpg", "type": "file", "uid": "3", "size": 2,
         "content_base64": _inline(b"hi")},
        # Larger than requested, with a size that claims otherwise.
        {"name": "big.metadata.json", "type": "file", "uid": "4", "size": 2,
         "content_base64": _inline(b"x" * (limit + 1))},
        {"name": "broken.metadata.json", "type": "file", "uid": "5", "size": None,
         "content_base64": "not base64!"},
        {"name": "folder.metadata.json", "type": "folder", "uid": "6",
         "content_base64": _inline(b"{}")},
        {"name": "odd.tar", "type": "file", "uid": "7", "size": "12"},
        {"name": "negative.tar", "type": "file", "uid": "8", "size": -1},
        "not an entry",
    ]
    aioclient_mock.get(LISTING_URL, json={"entries": entries})
    client = ProtonDriveBridgeClient(
        async_get_clientsession(hass), BRIDGE_URL, API_TOKEN, SESSION_ID
    )

    listed = await client.async_list_files(
        FOLDER, inline_max_bytes=limit, inline_suffix=".metadata.json"
    )

    assert [entry.name for entry in listed] == [
        "a.metadata.json",
        "B.METADATA.JSON",
        "photo.jpg",
        "big.metadata.json",
        "broken.metadata.json",
        "folder.metadata.json",
        "odd.tar",
        "negative.tar",
    ]
    assert [entry.content for entry in listed] == [
        b"{}", b"x" * limit, None, None, None, None, None, None
    ]
    assert [entry.size for entry in listed] == [2, limit, 2, 2, None, None, None, None]
    query = aioclient_mock.mock_calls[-1][1].query
    assert query["inline_max_bytes"] == str(limit)
    assert query["inline_suffix"] == ".metadata.json"


async def test_list_files_keeps_no_content_unless_asked(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker
) -> None:
    """Test content the bridge inlines unasked is dropped."""
    aioclient_mock.get(
        LISTING_URL,
        json={"entries": [{"name": "a.metadata.json", "type": "file", "uid": "1", "size": 2,
                           "content_base64": _inline(b"{}")}]},
    )
    client = ProtonDriveBridgeClient(
        async_get_clientsession(hass), BRIDGE_URL, API_TOKEN, SESSION_ID
    )

    listed = await client.async_list_files(FOLDER)

    assert [entry.content for entry in listed] == [None]
    query = aioclient_mock.mock_calls[-1][1].query
    assert "inline_max_bytes" not in query
    assert "inline_suffix" not in query


async def test_list_files_rejects_a_malformed_listing(
    hass: HomeAssistant, aioclient_mock: AiohttpClientMocker
) -> None:
    """Test a listing whose entries are not a list is an invalid response."""
    aioclient_mock.get(LISTING_URL, json={"entries": 5})
    client = ProtonDriveBridgeClient(
        async_get_clientsession(hass), BRIDGE_URL, API_TOKEN, SESSION_ID
    )
    with pytest.raises(BridgeError) as err:
        await client.async_list_files(FOLDER)
    assert err.value.code == "invalid_response"
