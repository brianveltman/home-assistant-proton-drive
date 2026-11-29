"""Client for the Proton Drive Bridge app.

The bridge exposes a generic file/folder store on top of Proton Drive. This
client is deliberately free of any backup-specific knowledge; the Home
Assistant backup convention lives in `backup_store.py`.
"""

from __future__ import annotations

import base64
from collections.abc import AsyncIterator, Callable, Coroutine
from dataclasses import dataclass
from datetime import datetime
import logging
from typing import Any, Literal

from aiohttp import ClientError, ClientResponse, ClientSession, ClientTimeout

_LOGGER = logging.getLogger(__name__)

API_PREFIX = "/api/v1"
HEADER_MODIFIED_TIME = "X-Modified-Time"

DEFAULT_TIMEOUT = ClientTimeout(total=60)
# Listing may need to decrypt many small files on the bridge.
LIST_TIMEOUT = ClientTimeout(total=15 * 60)
# Transfers can be many gigabytes; cap the total but detect stalled sockets.
TRANSFER_TIMEOUT = ClientTimeout(total=12 * 3600, sock_connect=30, sock_read=15 * 60)
DOWNLOAD_CHUNK_SIZE = 1024 * 1024

type OpenStream = Callable[[], Coroutine[Any, Any, AsyncIterator[bytes]]]


class BridgeError(Exception):
    """Base error for bridge communication."""

    def __init__(self, message: str, *, code: str = "unknown", status: int | None = None) -> None:
        """Initialize the error."""
        super().__init__(message)
        self.code = code
        self.status = status


class BridgeConnectionError(BridgeError):
    """The bridge could not be reached."""


class BridgeAuthError(BridgeError):
    """The bridge rejected the API token."""


class BridgeNotSignedInError(BridgeError):
    """The bridge has no valid Proton session."""


class BridgeNotFoundError(BridgeError):
    """The requested resource does not exist."""


@dataclass(frozen=True, kw_only=True)
class AccountInfo:
    """Proton account signed in on the bridge."""

    uid: str
    email: str
    name: str | None = None
    used_space: int | None = None
    max_space: int | None = None

    @classmethod
    def from_dict(cls, data: dict[str, Any]) -> AccountInfo:
        """Create from the bridge's JSON representation."""
        return cls(
            uid=str(data["uid"]),
            email=str(data["email"]),
            name=data.get("name") or None,
            used_space=data.get("used_space"),
            max_space=data.get("max_space"),
        )


@dataclass(frozen=True, kw_only=True)
class SessionStatus:
    """Sign-in state of the bridge."""

    signed_in: bool
    account: AccountInfo | None


@dataclass(frozen=True, kw_only=True)
class SignInAttempt:
    """A started browser sign-in."""

    id: str
    sign_in_url: str
    expires_in: int


@dataclass(frozen=True, kw_only=True)
class SignInStatus:
    """Progress of a browser sign-in."""

    status: Literal["pending", "done", "error"]
    account: AccountInfo | None = None
    error: str | None = None
    code: str | None = None


@dataclass(frozen=True, kw_only=True)
class FileEntry:
    """An entry (file or folder) returned by a folder listing."""

    name: str
    type: Literal["file", "folder"]
    uid: str
    size: int | None = None
    media_type: str | None = None
    # Present for small files when the listing was asked to inline content.
    content: bytes | None = None


@dataclass(frozen=True, kw_only=True)
class StoredFile:
    """A file stored in Proton Drive."""

    name: str
    uid: str
    size: int | None = None


def _parse_file_entry(data: dict[str, Any]) -> FileEntry | None:
    """Return a file entry, or None if the bridge sent an unusable item."""
    try:
        entry_type = data["type"]
        if entry_type not in ("file", "folder"):
            return None
        content: bytes | None = None
        raw_content = data.get("content_base64")
        if isinstance(raw_content, str):
            content = base64.b64decode(raw_content)
        return FileEntry(
            name=str(data["name"]),
            type=entry_type,
            uid=str(data["uid"]),
            size=data.get("size"),
            media_type=data.get("media_type"),
            content=content,
        )
    except (KeyError, TypeError, ValueError) as err:
        _LOGGER.warning("Ignoring file entry with invalid data from bridge: %s", err)
        return None


class ProtonDriveBridgeClient:
    """Talks to the Proton Drive Bridge app over HTTP."""

    def __init__(self, session: ClientSession, url: str, api_token: str) -> None:
        """Initialize the client."""
        self._session = session
        self._base_url = url.rstrip("/") + API_PREFIX
        self._headers = {"Authorization": f"Bearer {api_token}"}

    @property
    def url(self) -> str:
        """Return the base URL of the bridge."""
        return self._base_url.removesuffix(API_PREFIX)

    async def _request(
        self,
        method: str,
        path: str,
        *,
        params: dict[str, str] | None = None,
        headers: dict[str, str] | None = None,
        data: Any = None,
        # aiohttp ClientTimeout is the idiomatic timeout here, not asyncio.timeout.
        timeout: ClientTimeout = DEFAULT_TIMEOUT,  # noqa: ASYNC109
    ) -> ClientResponse:
        """Perform a request and translate failures into bridge errors."""
        request_headers = {**self._headers, **(headers or {})}
        try:
            response = await self._session.request(
                method,
                f"{self._base_url}{path}",
                params=params,
                headers=request_headers,
                data=data,
                timeout=timeout,
            )
        except (ClientError, TimeoutError) as err:
            raise BridgeConnectionError(
                f"Cannot reach the Proton Drive Bridge: {err}", code="cannot_connect"
            ) from err
        if response.status < 400:
            return response
        await self._raise_for_error(response)
        raise AssertionError("unreachable")  # pragma: no cover

    async def _raise_for_error(self, response: ClientResponse) -> None:
        """Raise the bridge error matching an error response."""
        code = "unknown"
        message = f"HTTP {response.status}"
        try:
            payload = await response.json()
            error = payload.get("error", {})
            code = str(error.get("code", code))
            message = str(error.get("message", message))
        except (ClientError, ValueError, AttributeError):
            pass
        finally:
            response.release()

        if response.status == 403 and code == "invalid_api_token":
            raise BridgeAuthError(message, code=code, status=response.status)
        if response.status == 401:
            raise BridgeNotSignedInError(message, code=code, status=response.status)
        if response.status == 404:
            raise BridgeNotFoundError(message, code=code, status=response.status)
        raise BridgeError(message, code=code, status=response.status)

    async def _request_json(self, method: str, path: str, **kwargs: Any) -> dict[str, Any]:
        """Perform a request and decode the JSON body."""
        response = await self._request(method, path, **kwargs)
        try:
            if response.status == 204:
                return {}
            result = await response.json()
        except (ClientError, ValueError) as err:
            raise BridgeError(
                f"Invalid response from bridge: {err}", code="invalid_response"
            ) from err
        finally:
            response.release()
        if not isinstance(result, dict):
            raise BridgeError("Invalid response from bridge", code="invalid_response")
        return result

    # ------------------------------------------------------------------
    # System and session
    # ------------------------------------------------------------------

    async def async_health(self) -> dict[str, Any]:
        """Return the bridge health information (no token required)."""
        return await self._request_json("GET", "/health")

    async def async_session_status(self, *, verify: bool = False) -> SessionStatus:
        """Return whether the bridge is signed in to Proton."""
        params = {"verify": "1"} if verify else None
        data = await self._request_json(
            "GET",
            "/session",
            params=params,
            timeout=LIST_TIMEOUT if verify else DEFAULT_TIMEOUT,
        )
        account = data.get("account")
        return SessionStatus(
            signed_in=bool(data.get("signed_in")),
            account=AccountInfo.from_dict(account) if account else None,
        )

    async def async_start_sign_in(self) -> SignInAttempt:
        """Start a browser based Proton sign-in."""
        data = await self._request_json("POST", "/session/sign-in")
        return SignInAttempt(
            id=str(data["id"]),
            sign_in_url=str(data["sign_in_url"]),
            expires_in=int(data.get("expires_in", 600)),
        )

    async def async_sign_in_status(self, attempt_id: str) -> SignInStatus:
        """Return the progress of a browser sign-in."""
        data = await self._request_json("GET", f"/session/sign-in/{attempt_id}")
        status = data.get("status")
        if status not in ("pending", "done", "error"):
            raise BridgeError("Invalid sign-in status from bridge", code="invalid_response")
        account = data.get("account")
        return SignInStatus(
            status=status,
            account=AccountInfo.from_dict(account) if account else None,
            error=data.get("error"),
            code=data.get("code"),
        )

    async def async_cancel_sign_in(self, attempt_id: str) -> None:
        """Cancel a browser sign-in."""
        await self._request_json("DELETE", f"/session/sign-in/{attempt_id}")

    async def async_sign_out(self) -> None:
        """Sign out of Proton on the bridge."""
        await self._request_json("DELETE", "/session")

    # ------------------------------------------------------------------
    # Generic file store
    # ------------------------------------------------------------------

    async def async_list_files(
        self, path: str, *, inline_max_bytes: int | None = None
    ) -> list[FileEntry]:
        """List the entries in a folder, optionally inlining small files."""
        params = {"path": path}
        if inline_max_bytes is not None:
            params["inline_max_bytes"] = str(inline_max_bytes)
        data = await self._request_json("GET", "/files", params=params, timeout=LIST_TIMEOUT)
        return [
            entry
            for item in data.get("entries", [])
            if isinstance(item, dict) and (entry := _parse_file_entry(item)) is not None
        ]

    async def async_ensure_folder(self, path: str) -> None:
        """Create a folder (and any missing parents) if it does not exist."""
        await self._request_json("POST", "/files/folder", params={"path": path})

    async def async_upload_file(
        self,
        path: str,
        name: str,
        open_stream: OpenStream,
        *,
        size: int | None,
        media_type: str | None = None,
        modified: datetime | None = None,
    ) -> StoredFile:
        """Upload a file, streaming its content to the bridge."""
        headers: dict[str, str] = {}
        if media_type:
            headers["Content-Type"] = media_type
        if size is not None:
            headers["Content-Length"] = str(size)
        if modified is not None:
            headers[HEADER_MODIFIED_TIME] = modified.isoformat()
        data = await self._request_json(
            "PUT",
            "/files",
            params={"path": path, "name": name},
            headers=headers,
            data=await open_stream(),
            timeout=TRANSFER_TIMEOUT,
        )
        file = data.get("file")
        if not isinstance(file, dict):
            raise BridgeError("Invalid upload response from bridge", code="invalid_response")
        return StoredFile(
            name=str(file.get("name", name)), uid=str(file.get("uid", "")), size=file.get("size")
        )

    async def async_download_file(self, path: str, name: str) -> AsyncIterator[bytes]:
        """Download a file as a stream of bytes."""
        response = await self._request(
            "GET",
            "/files/content",
            params={"path": path, "name": name},
            timeout=TRANSFER_TIMEOUT,
        )

        async def _iterate() -> AsyncIterator[bytes]:
            try:
                async for chunk in response.content.iter_chunked(DOWNLOAD_CHUNK_SIZE):
                    yield chunk
            except (TimeoutError, ClientError) as err:
                raise BridgeConnectionError(
                    f"Download interrupted: {err}", code="download_interrupted"
                ) from err
            finally:
                response.release()

        return _iterate()

    async def async_delete_file(self, path: str, name: str) -> None:
        """Delete a file (or folder) by name."""
        await self._request_json(
            "DELETE", "/files", params={"path": path, "name": name}, timeout=LIST_TIMEOUT
        )
