import type { BackupMetadata, BackupStore, StoredBackup } from '../../drive/backups';
import { bytesToStream } from '../../drive/streams';
import { BadRequestError } from '../../errors';
import type { DriveContext } from '../../proton/drive';
import {
    attachmentDisposition,
    base64Header,
    folderParam,
    jsonObjectHeader,
    optionalContentLength,
} from '../params';
import { jsonResponse, noContent } from '../respond';
import type { Router } from '../router';

/** Base64 encoded JSON of Home Assistant's `AgentBackup`. */
export const HEADER_BACKUP_METADATA = 'x-backup-metadata';
/** Base64 encoded suggested file name for the tar. */
export const HEADER_BACKUP_FILENAME = 'x-backup-filename';

export function storedBackupJson(stored: StoredBackup): Record<string, unknown> {
    return {
        backup: stored.backup,
        tar_node_uid: stored.tarNodeUid,
        tar_name: stored.tarName,
        tar_size: stored.tarSize ?? null,
        metadata_node_uid: stored.metadataNodeUid,
        metadata_name: stored.metadataName,
    };
}

export function registerBackupRoutes(router: Router, prefix: string, context: DriveContext, store: BackupStore): void {
    router.add('GET', `${prefix}/backups`, async ({ url }) => {
        const folder = folderParam(url);
        context.assertLoggedIn();
        const backups = await store.list(folder);
        return jsonResponse({ backups: backups.map(storedBackupJson) });
    });

    router.add('PUT', `${prefix}/backups`, async ({ request, url }) => {
        const folder = folderParam(url);
        context.assertLoggedIn();
        const metadata = jsonObjectHeader(request, HEADER_BACKUP_METADATA);
        if (typeof metadata.backup_id !== 'string' || !metadata.backup_id) {
            throw new BadRequestError('Backup metadata is missing "backup_id"', 'invalid_metadata');
        }
        const fileName = base64Header(request, HEADER_BACKUP_FILENAME) ?? `${metadata.backup_id}.tar`;
        const size = optionalContentLength(request);
        const stored = await store.upload(folder, {
            metadata: metadata as BackupMetadata,
            fileName,
            size,
            stream: request.body ?? bytesToStream(new Uint8Array()),
        });
        return jsonResponse({ backup: storedBackupJson(stored) }, 201);
    });

    router.add('GET', `${prefix}/backups/:backupId/content`, async ({ params, url }) => {
        const folder = folderParam(url);
        context.assertLoggedIn();
        const download = await store.openDownload(folder, params.backupId);
        // Fails here (with a proper status) if the download breaks before any data.
        await download.started;
        const headers = new Headers({
            'content-type': 'application/x-tar',
            'content-disposition': attachmentDisposition(download.fileName),
            'cache-control': 'no-store',
        });
        if (download.size !== undefined) {
            headers.set('content-length', String(download.size));
        }
        return new Response(download.stream, { status: 200, headers });
    });

    router.add('DELETE', `${prefix}/backups/:backupId`, async ({ params, url }) => {
        const folder = folderParam(url);
        context.assertLoggedIn();
        await store.delete(folder, params.backupId);
        return noContent();
    });
}
