"""Backup platform for the Proton Drive Backup integration."""

from __future__ import annotations

from collections.abc import AsyncIterator, Callable, Coroutine
from functools import wraps
import logging
from time import time
from typing import Any, Concatenate

from homeassistant.components.backup import (
    AgentBackup,
    BackupAgent,
    BackupAgentError,
    BackupNotFound,
    OnProgressCallback,
    suggested_filename,
)
from homeassistant.core import HomeAssistant, callback

from . import ProtonDriveConfigEntry
from .api import (
    BridgeAuthError,
    BridgeConnectionError,
    BridgeError,
    BridgeNotFoundError,
    BridgeNotSignedInError,
)
from .backup_store import ProtonDriveBackupStore, StoredBackup
from .const import CONF_FOLDER, DATA_BACKUP_AGENT_LISTENERS, DEFAULT_FOLDER, DOMAIN

_LOGGER = logging.getLogger(__name__)

CACHE_TTL = 300


async def async_get_backup_agents(
    hass: HomeAssistant,
    **kwargs: Any,
) -> list[BackupAgent]:
    """Return a list of backup agents."""
    entries: list[ProtonDriveConfigEntry] = hass.config_entries.async_loaded_entries(DOMAIN)
    return [ProtonDriveBackupAgent(hass, entry) for entry in entries]


@callback
def async_register_backup_agents_listener(
    hass: HomeAssistant,
    *,
    listener: Callable[[], None],
    **kwargs: Any,
) -> Callable[[], None]:
    """Register a listener to be called when agents are added or removed.

    :return: A function to unregister the listener.
    """
    hass.data.setdefault(DATA_BACKUP_AGENT_LISTENERS, []).append(listener)

    @callback
    def remove_listener() -> None:
        """Remove the listener."""
        hass.data[DATA_BACKUP_AGENT_LISTENERS].remove(listener)
        if not hass.data[DATA_BACKUP_AGENT_LISTENERS]:
            del hass.data[DATA_BACKUP_AGENT_LISTENERS]

    return remove_listener


def handle_backup_errors[R, **P](
    func: Callable[Concatenate[ProtonDriveBackupAgent, P], Coroutine[Any, Any, R]],
) -> Callable[Concatenate[ProtonDriveBackupAgent, P], Coroutine[Any, Any, R]]:
    """Translate bridge errors into backup agent errors."""

    @wraps(func)
    async def wrapper(self: ProtonDriveBackupAgent, *args: P.args, **kwargs: P.kwargs) -> R:
        try:
            return await func(self, *args, **kwargs)
        except BridgeNotFoundError as err:
            raise BackupNotFound(str(err)) from err
        except (BridgeAuthError, BridgeNotSignedInError) as err:
            _LOGGER.warning("Proton Drive bridge needs re-authentication: %s", err)
            self._entry.async_start_reauth(self._hass)
            raise BackupAgentError(
                translation_domain=DOMAIN, translation_key="not_signed_in"
            ) from err
        except BridgeConnectionError as err:
            _LOGGER.error("Cannot reach the Proton Drive bridge: %s", err)
            raise BackupAgentError(
                translation_domain=DOMAIN, translation_key="cannot_connect"
            ) from err
        except BridgeError as err:
            _LOGGER.error("Proton Drive backup operation failed: %s", err)
            raise BackupAgentError(
                translation_domain=DOMAIN,
                translation_key="bridge_error",
                translation_placeholders={"error": str(err)},
            ) from err
        except TimeoutError as err:
            _LOGGER.error("Proton Drive backup operation timed out in %s", func.__name__)
            raise BackupAgentError(
                translation_domain=DOMAIN, translation_key="timeout"
            ) from err

    return wrapper


class ProtonDriveBackupAgent(BackupAgent):
    """Backup agent storing backups in Proton Drive through the bridge."""

    domain = DOMAIN

    def __init__(self, hass: HomeAssistant, entry: ProtonDriveConfigEntry) -> None:
        """Initialize the agent."""
        super().__init__()
        self._hass = hass
        self._entry = entry
        self._client = entry.runtime_data
        self._folder: str = entry.data.get(CONF_FOLDER, DEFAULT_FOLDER)
        self._store = ProtonDriveBackupStore(self._client, self._folder)
        self.name = entry.title
        # The config entry id: stable across re-authentication (the bound
        # session id changes), and unique per agent so the same Proton account
        # can back several agents.
        self.unique_id = entry.entry_id
        self._cache: dict[str, StoredBackup] = {}
        self._cache_expiration = time()

    @handle_backup_errors
    async def async_download_backup(
        self,
        backup_id: str,
        **kwargs: Any,
    ) -> AsyncIterator[bytes]:
        """Download a backup file.

        :param backup_id: The ID of the backup that was returned in async_list_backups.
        :return: An async iterator that yields bytes.
        """
        stored = await self._async_find_backup(backup_id)
        return await self._store.async_download(stored)

    @handle_backup_errors
    async def async_upload_backup(
        self,
        *,
        open_stream: Callable[[], Coroutine[Any, Any, AsyncIterator[bytes]]],
        backup: AgentBackup,
        on_progress: OnProgressCallback,
        **kwargs: Any,
    ) -> None:
        """Upload a backup.

        :param open_stream: A function returning an async iterator that yields bytes.
        :param backup: Metadata about the backup that should be uploaded.
        :param on_progress: A callback to report the number of uploaded bytes.
        """
        bytes_uploaded = 0

        @wraps(open_stream)
        async def wrapped_open_stream() -> AsyncIterator[bytes]:
            stream = await open_stream()

            async def _progress_stream() -> AsyncIterator[bytes]:
                nonlocal bytes_uploaded
                position = 0
                async for chunk in stream:
                    yield chunk
                    position += len(chunk)
                    # A retried upload reopens the stream from the start; only
                    # report progress once it passes what was already sent.
                    if position > bytes_uploaded:
                        bytes_uploaded = position
                        on_progress(bytes_uploaded=bytes_uploaded)

            return _progress_stream()

        stored = await self._store.async_upload(
            backup, suggested_filename(backup), wrapped_open_stream
        )
        _LOGGER.debug("Uploaded backup %s as %s", backup.backup_id, stored.tar_name)
        self._invalidate_cache()

    @handle_backup_errors
    async def async_delete_backup(
        self,
        backup_id: str,
        **kwargs: Any,
    ) -> None:
        """Delete a backup file.

        :param backup_id: The ID of the backup that was returned in async_list_backups.
        """
        stored = await self._async_find_backup(backup_id)
        await self._store.async_delete(stored)
        _LOGGER.debug("Deleted backup %s", backup_id)
        self._invalidate_cache()

    @handle_backup_errors
    async def async_list_backups(self, **kwargs: Any) -> list[AgentBackup]:
        """List backups."""
        return [stored.backup for stored in (await self._async_cached_backups()).values()]

    @handle_backup_errors
    async def async_get_backup(
        self,
        backup_id: str,
        **kwargs: Any,
    ) -> AgentBackup:
        """Return a backup."""
        return (await self._async_find_backup(backup_id)).backup

    async def _async_cached_backups(self) -> dict[str, StoredBackup]:
        """Return the backups in the folder, cached for a short while."""
        if time() <= self._cache_expiration:
            return self._cache
        backups = await self._store.async_list()
        self._cache = {stored.backup.backup_id: stored for stored in backups}
        self._cache_expiration = time() + CACHE_TTL
        return self._cache

    async def _async_find_backup(self, backup_id: str) -> StoredBackup:
        """Find a backup by its ID."""
        backups = await self._async_cached_backups()
        if stored := backups.get(backup_id):
            return stored
        raise BackupNotFound(f"Backup {backup_id} not found")

    def _invalidate_cache(self) -> None:
        """Force the next listing to query the bridge."""
        self._cache_expiration = time()
