"""The Home Assistant backup convention, stored on the generic file store.

Each backup is stored as two files in the chosen folder: `<name>.tar` (the
archive, exactly as Home Assistant produced it) and `<name>.metadata.json` (a
sidecar holding the backup metadata, so backups can be listed without
downloading the archives). This mirrors the WebDAV backup agent and keeps the
Proton Drive Bridge app itself free of any backup-specific logic.
"""

from __future__ import annotations

from collections.abc import AsyncIterator
from contextlib import suppress
from dataclasses import dataclass
from datetime import datetime
import json
import logging
import re

from homeassistant.components.backup import AgentBackup

from .api import (
    BridgeError,
    BridgeResponseTooLargeError,
    FileEntry,
    OpenStream,
    ProtonDriveBridgeClient,
)

_LOGGER = logging.getLogger(__name__)

METADATA_FORMAT = "home-assistant-backup"
TAR_SUFFIX = ".tar"
METADATA_SUFFIX = ".metadata.json"
# Metadata sidecars are tiny; this bounds each one, inlined in a listing or read on its own.
MAX_METADATA_BYTES = 5 * 1024 * 1024
# What one listing reads of them in total. Anyone who can write to the folder
# decides how many sidecars there are, so their number must not decide how much
# memory Home Assistant spends on them.
MAX_FOLDER_METADATA_BYTES = 16 * 1024 * 1024
# Proton Drive limits names to 255 bytes; leave room for " (n)" and the suffixes.
_MAX_BASE_NAME_BYTES = 200
_MAX_NAME_ATTEMPTS = 1000
_CONTROL_CHARS = re.compile(r"[\x00-\x1f\x7f]")


@dataclass(frozen=True, kw_only=True)
class BackupNames:
    """Chosen file names for a backup."""

    base: str
    tar_name: str
    metadata_name: str


@dataclass(frozen=True, kw_only=True)
class StoredBackup:
    """A backup stored in Proton Drive as a tar plus a metadata sidecar."""

    backup: AgentBackup
    tar_name: str
    tar_node_uid: str
    tar_size: int | None
    metadata_name: str
    metadata_node_uid: str


def sanitize_name(name: str) -> str:
    """Remove characters that are not allowed in Proton Drive node names."""
    cleaned = _CONTROL_CHARS.sub("", name)
    cleaned = re.sub(r"[\\/]", "_", cleaned).strip()
    if cleaned in (".", ".."):
        return ""
    return cleaned


def strip_suffix(name: str, suffix: str) -> str | None:
    """Return the name without a trailing suffix, matched case-insensitively."""
    if len(name) > len(suffix) and name.lower().endswith(suffix):
        return name[: -len(suffix)]
    return None


def tar_name_for_base(base: str) -> str:
    """Return the tar file name for a base name."""
    return f"{base}{TAR_SUFFIX}"


def metadata_name_for_base(base: str) -> str:
    """Return the metadata sidecar name for a base name."""
    return f"{base}{METADATA_SUFFIX}"


def _truncate_utf8(value: str, max_bytes: int) -> str:
    """Truncate a string so its UTF-8 encoding fits within max_bytes."""
    if len(value.encode()) <= max_bytes:
        return value
    result: list[str] = []
    total = 0
    for char in value:
        size = len(char.encode())
        if total + size > max_bytes:
            break
        result.append(char)
        total += size
    return "".join(result).strip()


def build_backup_names(
    desired_file_name: str, backup_id: str, taken_names: set[str]
) -> BackupNames:
    """Pick non-colliding `<base>.tar` and `<base>.metadata.json` names."""
    desired = sanitize_name(desired_file_name)
    base = _truncate_utf8(
        strip_suffix(desired, TAR_SUFFIX) or desired, _MAX_BASE_NAME_BYTES
    ) or f"backup-{sanitize_name(backup_id) or 'unknown'}"
    taken = {name.lower() for name in taken_names}

    for attempt in range(_MAX_NAME_ATTEMPTS):
        candidate = base if attempt == 0 else f"{base} ({attempt})"
        tar_name = tar_name_for_base(candidate)
        metadata_name = metadata_name_for_base(candidate)
        if tar_name.lower() not in taken and metadata_name.lower() not in taken:
            return BackupNames(base=candidate, tar_name=tar_name, metadata_name=metadata_name)
    raise BridgeError(
        f'Could not find a free file name for "{base}" in the backup folder', code="conflict"
    )


def parse_metadata_file(content: bytes) -> dict | None:
    """Parse a metadata sidecar (bridge format or a bare AgentBackup)."""
    try:
        parsed = json.loads(content)
    except (ValueError, TypeError):
        return None
    if not isinstance(parsed, dict):
        return None
    if parsed.get("format") == METADATA_FORMAT:
        backup = parsed.get("backup")
        if not _is_backup_metadata(backup):
            return None
        tar_file = parsed.get("tar_file")
        return {"tar_file": tar_file if isinstance(tar_file, str) else None, "backup": backup}
    if _is_backup_metadata(parsed):
        return {"tar_file": None, "backup": parsed}
    return None


def _is_backup_metadata(value: object) -> bool:
    """Return whether a value looks like Home Assistant backup metadata."""
    return (
        isinstance(value, dict)
        and isinstance(value.get("backup_id"), str)
        and len(value["backup_id"]) > 0
    )


def _parse_date(value: object) -> datetime | None:
    """Parse an ISO 8601 date string, tolerating anything unexpected."""
    if not isinstance(value, str):
        return None
    try:
        return datetime.fromisoformat(value)
    except ValueError:
        return None


def _bytes_open_stream(data: bytes) -> OpenStream:
    """Return an open_stream callable that yields the given bytes once."""

    async def _open() -> AsyncIterator[bytes]:
        async def _iter() -> AsyncIterator[bytes]:
            yield data

        return _iter()

    return _open


class ProtonDriveBackupStore:
    """Stores Home Assistant backups in a Proton Drive folder via the bridge."""

    def __init__(self, client: ProtonDriveBridgeClient, folder: str) -> None:
        """Initialize the store for a folder."""
        self._client = client
        self._folder = folder

    async def async_list(self) -> list[StoredBackup]:
        """List the backups stored in the folder."""
        return await self._pair(await self._list_entries())

    async def _list_entries(self) -> list[FileEntry]:
        """List the folder, with the content of the metadata sidecars inlined."""
        return await self._client.async_list_files(
            self._folder, inline_max_bytes=MAX_METADATA_BYTES, inline_suffix=METADATA_SUFFIX
        )

    async def async_upload(
        self, backup: AgentBackup, suggested_name: str, open_stream: OpenStream
    ) -> StoredBackup:
        """Upload a backup as a tar plus a metadata sidecar."""
        entries = await self._list_entries()
        existing = await self._pair(entries)
        taken = {entry.name for entry in entries}
        names = build_backup_names(suggested_name, backup.backup_id, taken)
        modified = _parse_date(backup.date)

        stored_tar = await self._client.async_upload_file(
            self._folder,
            names.tar_name,
            open_stream,
            size=backup.size,
            media_type="application/x-tar",
            modified=modified,
        )

        metadata_bytes = json.dumps(
            {
                "format": METADATA_FORMAT,
                "version": 1,
                "tar_file": names.tar_name,
                "backup": backup.as_dict(),
            },
            indent=2,
        ).encode()
        try:
            stored_metadata = await self._client.async_upload_file(
                self._folder,
                names.metadata_name,
                _bytes_open_stream(metadata_bytes),
                size=len(metadata_bytes),
                media_type="application/json",
                modified=modified,
            )
        except BridgeError:
            _LOGGER.error('Metadata upload failed, removing "%s" again', names.tar_name)
            with suppress(BridgeError):
                await self._client.async_delete_file(self._folder, names.tar_name)
            raise

        for old in existing:
            if old.backup.backup_id == backup.backup_id:
                _LOGGER.info(
                    'Replacing previous copy of backup %s ("%s")',
                    old.backup.backup_id,
                    old.tar_name,
                )
                with suppress(BridgeError):
                    await self._delete_stored(old)

        return StoredBackup(
            backup=backup,
            tar_name=names.tar_name,
            tar_node_uid=stored_tar.uid,
            tar_size=backup.size,
            metadata_name=names.metadata_name,
            metadata_node_uid=stored_metadata.uid,
        )

    async def async_download(self, stored: StoredBackup) -> AsyncIterator[bytes]:
        """Download a stored backup's tar as a stream of bytes."""
        return await self._client.async_download_file(self._folder, stored.tar_name)

    async def async_delete(self, stored: StoredBackup) -> None:
        """Delete a stored backup's tar and metadata sidecar."""
        await self._delete_stored(stored)

    async def _delete_stored(self, stored: StoredBackup) -> None:
        """Remove both files that make up a stored backup."""
        await self._client.async_delete_file(self._folder, stored.tar_name)
        await self._client.async_delete_file(self._folder, stored.metadata_name)

    async def _pair(self, entries: list[FileEntry]) -> list[StoredBackup]:
        """Pair metadata sidecars with their tar files into stored backups."""
        files_by_name = {entry.name: entry for entry in entries if entry.type == "file"}
        backups: list[StoredBackup] = []
        async for entry, base, content in self._sidecars(entries):
            metadata = parse_metadata_file(content)
            if metadata is None:
                continue
            tar_name = metadata["tar_file"] or tar_name_for_base(base)
            tar_entry = files_by_name.get(tar_name)
            if tar_entry is None:
                _LOGGER.warning('Ignoring "%s": backup file "%s" is missing', entry.name, tar_name)
                continue
            try:
                agent_backup = AgentBackup.from_dict(metadata["backup"])
            except (KeyError, TypeError, ValueError) as err:
                _LOGGER.warning('Ignoring backup with invalid metadata "%s": %s', entry.name, err)
                continue
            backups.append(
                StoredBackup(
                    backup=agent_backup,
                    tar_name=tar_name,
                    tar_node_uid=tar_entry.uid,
                    tar_size=tar_entry.size,
                    metadata_name=entry.name,
                    metadata_node_uid=entry.uid,
                )
            )
        return backups

    async def _sidecars(
        self, entries: list[FileEntry]
    ) -> AsyncIterator[tuple[FileEntry, str, bytes]]:
        """Yield each metadata sidecar with its base name and its content.

        One sidecar is limited to MAX_METADATA_BYTES and all of them together to
        MAX_FOLDER_METADATA_BYTES, whatever the folder holds.
        """
        budget = MAX_FOLDER_METADATA_BYTES
        for entry in entries:
            if entry.type != "file":
                continue
            base = strip_suffix(entry.name, METADATA_SUFFIX)
            if base is None:
                continue
            if budget <= 0:
                _LOGGER.warning(
                    'The metadata files in "%s" exceed %s bytes in total; ignoring "%s" '
                    "and any further ones",
                    self._folder,
                    MAX_FOLDER_METADATA_BYTES,
                    entry.name,
                )
                return
            try:
                content = await self._read_sidecar(entry)
            except BridgeResponseTooLargeError:
                _LOGGER.warning(
                    'Ignoring "%s": metadata file is larger than %s bytes',
                    entry.name,
                    MAX_METADATA_BYTES,
                )
                # What was read before giving up counts towards the total as well.
                budget -= MAX_METADATA_BYTES
                continue
            if content is None:
                continue
            budget -= len(content)
            yield entry, base, content

    async def _read_sidecar(self, entry: FileEntry) -> bytes | None:
        """Return the content of a sidecar, using what the listing inlined if present.

        The size a listing reports is whatever the uploader declared and may be
        missing, so it only serves to skip a file early. MAX_METADATA_BYTES is
        enforced on the bytes that arrive: reading stops, and
        BridgeResponseTooLargeError is raised, once there are more.
        """
        if entry.content is not None:
            if len(entry.content) > MAX_METADATA_BYTES:
                raise BridgeResponseTooLargeError(MAX_METADATA_BYTES)
            return entry.content
        if entry.size is not None and entry.size > MAX_METADATA_BYTES:
            _LOGGER.warning(
                'Ignoring "%s": metadata file is too large (%s bytes)', entry.name, entry.size
            )
            return None
        try:
            return await self._client.async_read_file(
                self._folder, entry.name, max_bytes=MAX_METADATA_BYTES
            )
        except BridgeResponseTooLargeError:
            raise
        except BridgeError as err:
            _LOGGER.warning('Failed to read metadata file "%s": %s', entry.name, err)
            return None
