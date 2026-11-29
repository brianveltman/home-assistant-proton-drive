"""Client for the Proton Drive bridge add-on."""

from __future__ import annotations

import base64
from collections.abc import AsyncIterator, Callable, Coroutine
from dataclasses import dataclass
import json
import logging
from typing import Any, Literal

from aiohttp import ClientError, ClientResponse, ClientSession, ClientTimeout

from homeassistant.components.backup import AgentBackup

_LOGGER = logging.getLogger(__name__)

API_PREFIX = "/api/v1"
HEADER_BACKUP_METADATA = "X-Backup-Metadata"
HEADER_BACKUP_FILENAME = "X-Backup-Filename"

DEFAULT_TIMEOUT = ClientTimeout(total=60)
# Listing may need to decrypt many small files on the bridge.
LIST_TIMEOUT = ClientTimeout(total=15 * 60)
# Backups can be many gigabytes; cap the total but detect stalled sockets.
TRANSFER_TIMEOUT = ClientTimeout(total=12 * 3600, sock_connect=30, sock_read=15 * 60)
DOWNLOAD_CHUNK_SIZE = 1024 * 1024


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
class StoredBackup:
    """A backup stored in Proton Drive."""

    backup: AgentBackup
    tar_node_uid: str
    tar_name: str
    tar_size: int | None
    metadata_node_uid: str


def _encode_header(value: str) -> str:
    """Encode a header value as base64 so it may contain any UTF-8 text."""
    return base64.b64encode(value.encode()).decode("ascii")


def _parse_stored_backup(data: dict[str, Any]) -> StoredBackup | None:
    """Return a stored backup, or None if the bridge sent unusable metadata."""
    try:
        backup = AgentBackup.from_dict(data["backup"])
        return StoredBackup(
            backup=backup,
            tar_node_uid=str(data["tar_node_uid"]),
            tar_name=str(data["tar_name"]),
            tar_size=data.get("tar_size"),
            metadata_node_uid=str(data["metadata_node_uid"]),
        )
    except (KeyError, TypeError, ValueError) as err:
        _LOGGER.warning("Ignoring backup with invalid metadata from bridge: %s", err)
        return None


class ProtonDriveBridgeClient:
    """Talks to the Proton Drive bridge over HTTP."""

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
                f"Cannot reach the Proton Drive bridge: {err}", code="cannot_connect"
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

    async def async_list_backups(self, folder: str) -> list[StoredBackup]:
        """List the backups stored in the folder."""
        data = await self._request_json(
            "GET", "/backups", params={"folder": folder}, timeout=LIST_TIMEOUT
        )
        return [
            stored
            for item in data.get("backups", [])
            if isinstance(item, dict) and (stored := _parse_stored_backup(item)) is not None
        ]

    async def async_upload_backup(
        self,
        folder: str,
        backup: AgentBackup,
        filename: str,
        open_stream: Callable[[], Coroutine[Any, Any, AsyncIterator[bytes]]],
    ) -> StoredBackup:
        """Upload a backup, streaming its content to the bridge."""
        headers = {
            HEADER_BACKUP_METADATA: _encode_header(json.dumps(backup.as_dict())),
            HEADER_BACKUP_FILENAME: _encode_header(filename),
            "Content-Type": "application/x-tar",
            "Content-Length": str(backup.size),
        }
        data = await self._request_json(
            "PUT",
            "/backups",
            params={"folder": folder},
            headers=headers,
            data=await open_stream(),
            timeout=TRANSFER_TIMEOUT,
        )
        stored = _parse_stored_backup(data.get("backup", {}))
        if stored is None:
            raise BridgeError("Invalid upload response from bridge", code="invalid_response")
        return stored

    async def async_download_backup(self, folder: str, backup_id: str) -> AsyncIterator[bytes]:
        """Download a backup as a stream of bytes."""
        response = await self._request(
            "GET",
            f"/backups/{backup_id}/content",
            params={"folder": folder},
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

    async def async_delete_backup(self, folder: str, backup_id: str) -> None:
        """Delete a backup."""
        await self._request_json(
            "DELETE", f"/backups/{backup_id}", params={"folder": folder}, timeout=LIST_TIMEOUT
        )
