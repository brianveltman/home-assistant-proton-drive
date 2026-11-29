import { type Logger, type NodeEntity, NodeType, type ProtonDriveClient } from '@protontech/drive-sdk';

import { BadRequestError, errorMessage, NotFoundError } from '../errors';
import type { DriveContext } from '../proton/drive';
import { FolderResolver, nodeName } from './folders';
import { buildBackupNames, METADATA_SUFFIX, metadataNameForBase, stripSuffix, tarNameForBase } from './names';
import { bytesToStream, createCollector, createDownloadPipe } from './streams';

export const METADATA_FORMAT = 'home-assistant-backup';
const MAX_METADATA_BYTES = 5 * 1024 * 1024;
const MAX_METADATA_CACHE_ENTRIES = 5000;

/** Home Assistant's `AgentBackup` as a plain JSON object. */
export interface BackupMetadata {
    backup_id: string;
    name?: string;
    date?: string;
    size?: number;
    [key: string]: unknown;
}

/** Content of the `.metadata.json` sidecar file stored next to the tar. */
export interface MetadataFile {
    format: typeof METADATA_FORMAT;
    version: 1;
    tar_file?: string;
    backup: BackupMetadata;
}

export interface StoredBackup {
    backup: BackupMetadata;
    tarNodeUid: string;
    tarName: string;
    tarSize?: number;
    metadataNodeUid: string;
    metadataName: string;
}

export interface UploadParams {
    metadata: BackupMetadata;
    /** File name suggested by Home Assistant (e.g. `Automatic backup ... .tar`). */
    fileName: string;
    /** Declared byte size, or null for a chunked upload of unknown size. */
    size: number | null;
    stream: ReadableStream<Uint8Array>;
    onProgress?: (uploadedBytes: number) => void;
}

export interface BackupDownload {
    stream: ReadableStream<Uint8Array>;
    size?: number;
    fileName: string;
    /** Rejects when the download fails before it produced any data. */
    started: Promise<void>;
}

export interface BackupStoreOptions {
    permanentlyDelete: boolean;
}

/**
 * Stores Home Assistant backups in a Proton Drive folder as `<name>.tar` plus a
 * `<name>.metadata.json` sidecar that holds the backup metadata. Parsed sidecar
 * contents are cached by revision UID: file revisions are immutable, so the
 * cache never goes stale.
 */
export class BackupStore {
    private readonly metadataCache = new Map<string, MetadataFile | null>();
    private readonly resolvers = new WeakMap<ProtonDriveClient, FolderResolver>();

    constructor(
        private readonly context: DriveContext,
        private readonly options: BackupStoreOptions,
        private readonly logger: Logger,
    ) {}

    private get sdk(): ProtonDriveClient {
        return this.context.sdk;
    }

    private get folders(): FolderResolver {
        const sdk = this.sdk;
        let resolver = this.resolvers.get(sdk);
        if (!resolver) {
            resolver = new FolderResolver(sdk, this.logger);
            this.resolvers.set(sdk, resolver);
        }
        return resolver;
    }

    async list(folderPath: string): Promise<StoredBackup[]> {
        const folder = await this.folders.resolve(folderPath, { create: false });
        if (!folder) {
            this.logger.debug(`Backup folder "${folderPath}" does not exist yet`);
            return [];
        }
        return this.listInFolder(folder);
    }

    async find(folderPath: string, backupId: string): Promise<StoredBackup | undefined> {
        const backups = await this.list(folderPath);
        return backups.find((entry) => entry.backup.backup_id === backupId);
    }

    async upload(folderPath: string, params: UploadParams): Promise<StoredBackup> {
        if (!params.metadata.backup_id) {
            throw new BadRequestError('Backup metadata is missing "backup_id"', 'invalid_metadata');
        }
        const folder = await this.folders.resolve(folderPath, { create: true });
        if (!folder) {
            throw new Error(`Failed to create backup folder "${folderPath}"`);
        }

        const existing = await this.listInFolder(folder);
        const replaced = existing.filter((entry) => entry.backup.backup_id === params.metadata.backup_id);
        const taken = new Set((await this.folders.listChildren(folder)).map(nodeName));
        const names = buildBackupNames(params.fileName, params.metadata.backup_id, taken);
        const modificationTime = parseDate(params.metadata.date);

        const sizeLabel = params.size === null ? "unknown size" : `${params.size} bytes`;
        this.logger.info(`Uploading backup ${params.metadata.backup_id} as "${names.tarName}" (${sizeLabel})`);
        const uploader = await this.sdk.getFileUploader(folder, names.tarName, {
            mediaType: 'application/x-tar',
            expectedSize: params.size,
            ...(modificationTime ? { modificationTime } : {}),
        });
        const controller = await uploader.uploadFromStream(params.stream, [], params.onProgress);
        const { nodeUid: tarNodeUid } = await controller.completion();

        const metadataFile: MetadataFile = {
            format: METADATA_FORMAT,
            version: 1,
            tar_file: names.tarName,
            backup: params.metadata,
        };
        const metadataBytes = new TextEncoder().encode(JSON.stringify(metadataFile, null, 2));
        let metadataNodeUid: string;
        try {
            const metadataUploader = await this.sdk.getFileUploader(folder, names.metadataName, {
                mediaType: 'application/json',
                expectedSize: metadataBytes.byteLength,
                ...(modificationTime ? { modificationTime } : {}),
            });
            const metadataController = await metadataUploader.uploadFromStream(bytesToStream(metadataBytes), []);
            const result = await metadataController.completion();
            metadataNodeUid = result.nodeUid;
            this.rememberMetadata(result.nodeRevisionUid, metadataFile);
        } catch (error: unknown) {
            this.logger.error(`Metadata upload failed, removing "${names.tarName}" again`, error);
            await this.removeNodes([tarNodeUid]).catch((cleanupError: unknown) => {
                this.logger.warn(`Failed to remove "${names.tarName}": ${errorMessage(cleanupError)}`);
            });
            throw error;
        }

        for (const old of replaced) {
            this.logger.info(`Replacing previous copy of backup ${old.backup.backup_id} ("${old.tarName}")`);
            await this.removeNodes([old.tarNodeUid, old.metadataNodeUid]).catch((error: unknown) => {
                this.logger.warn(`Failed to remove previous copy "${old.tarName}": ${errorMessage(error)}`);
            });
        }

        this.logger.info(`Uploaded backup ${params.metadata.backup_id}`);
        return {
            backup: params.metadata,
            tarNodeUid,
            tarName: names.tarName,
            tarSize: params.size ?? undefined,
            metadataNodeUid,
            metadataName: names.metadataName,
        };
    }

    async openDownload(folderPath: string, backupId: string): Promise<BackupDownload> {
        const stored = await this.find(folderPath, backupId);
        if (!stored) {
            throw new NotFoundError(`Backup ${backupId} not found`);
        }

        const abortController = new AbortController();
        const downloader = await this.sdk.getFileDownloader(stored.tarNodeUid, abortController.signal);
        const size = downloader.getClaimedSizeInBytes();
        const pipe = createDownloadPipe({
            onCancel: (reason) => {
                this.logger.info(`Download of backup ${backupId} cancelled by the client`);
                abortController.abort(reason);
            },
        });

        this.logger.info(`Downloading backup ${backupId} ("${stored.tarName}", ${size ?? 'unknown'} bytes)`);
        const controller = downloader.downloadToStream(pipe.writable);
        const completion = controller.completion().then(
            () => {
                this.logger.info(`Download of backup ${backupId} finished`);
                pipe.finish();
            },
            (error: unknown) => {
                if (!abortController.signal.aborted) {
                    this.logger.error(`Download of backup ${backupId} failed`, error);
                }
                pipe.fail(error);
                throw error;
            },
        );

        // Surface failures that happen before any data was produced so the
        // HTTP layer can still answer with an error status.
        const started = Promise.race([pipe.started, completion]);
        completion.catch(() => undefined);

        return { stream: pipe.readable, size, fileName: stored.tarName, started };
    }

    async delete(folderPath: string, backupId: string): Promise<void> {
        const stored = await this.find(folderPath, backupId);
        if (!stored) {
            throw new NotFoundError(`Backup ${backupId} not found`);
        }
        this.logger.info(`Deleting backup ${backupId} ("${stored.tarName}")`);
        await this.removeNodes([stored.tarNodeUid, stored.metadataNodeUid]);
    }

    private async listInFolder(folder: NodeEntity): Promise<StoredBackup[]> {
        const files = await this.folders.listChildren(folder, NodeType.File);
        const byName = new Map<string, NodeEntity>();
        for (const file of files) {
            byName.set(nodeName(file), file);
        }

        const backups: StoredBackup[] = [];
        for (const file of files) {
            const name = nodeName(file);
            const base = stripSuffix(name, METADATA_SUFFIX);
            if (base === undefined) {
                continue;
            }
            const metadata = await this.readMetadata(file);
            if (!metadata) {
                continue;
            }
            const tarNode =
                (metadata.tar_file ? byName.get(metadata.tar_file) : undefined) ?? byName.get(tarNameForBase(base));
            if (!tarNode) {
                this.logger.warn(`Ignoring "${name}": backup file "${metadata.tar_file ?? tarNameForBase(base)}" is missing`);
                continue;
            }
            backups.push({
                backup: metadata.backup,
                tarNodeUid: tarNode.uid,
                tarName: nodeName(tarNode),
                tarSize: tarNode.activeRevision?.claimedSize,
                metadataNodeUid: file.uid,
                metadataName: name,
            });
        }
        return backups;
    }

    private async readMetadata(node: NodeEntity): Promise<MetadataFile | null> {
        const cacheKey = node.activeRevision?.uid ?? node.uid;
        const cached = this.metadataCache.get(cacheKey);
        if (cached !== undefined) {
            return cached;
        }

        const claimedSize = node.activeRevision?.claimedSize;
        let parsed: MetadataFile | null = null;
        if (claimedSize !== undefined && claimedSize > MAX_METADATA_BYTES) {
            this.logger.warn(`Ignoring "${nodeName(node)}": metadata file is too large (${claimedSize} bytes)`);
        } else {
            try {
                const bytes = await this.readSmallFile(node.uid);
                parsed = parseMetadataFile(new TextDecoder().decode(bytes));
                if (!parsed) {
                    this.logger.warn(`Ignoring "${nodeName(node)}": not a valid backup metadata file`);
                }
            } catch (error: unknown) {
                // Transient failures must not be cached as "invalid".
                this.logger.warn(`Failed to read metadata file "${nodeName(node)}": ${errorMessage(error)}`);
                return null;
            }
        }
        this.rememberMetadata(cacheKey, parsed);
        return parsed;
    }

    private async readSmallFile(nodeUid: string): Promise<Uint8Array> {
        const downloader = await this.sdk.getFileDownloader(nodeUid);
        const collector = createCollector(MAX_METADATA_BYTES);
        await downloader.downloadToStream(collector.writable).completion();
        return collector.bytes();
    }

    private rememberMetadata(key: string, value: MetadataFile | null): void {
        if (this.metadataCache.size >= MAX_METADATA_CACHE_ENTRIES) {
            const oldest = this.metadataCache.keys().next().value;
            if (oldest !== undefined) {
                this.metadataCache.delete(oldest);
            }
        }
        this.metadataCache.set(key, value);
    }

    private async removeNodes(nodeUids: string[]): Promise<void> {
        const failures: string[] = [];
        for await (const result of this.sdk.trashNodes(nodeUids)) {
            if (!result.ok) {
                failures.push(`${result.uid}: ${result.error.message}`);
            }
        }
        if (failures.length) {
            throw new Error(`Failed to trash ${failures.length} item(s): ${failures.join('; ')}`);
        }
        if (!this.options.permanentlyDelete) {
            return;
        }
        for await (const result of this.sdk.deleteNodes(nodeUids)) {
            if (!result.ok) {
                this.logger.warn(`Trashed ${result.uid} but could not delete it permanently: ${result.error.message}`);
            }
        }
    }
}

/**
 * Accepts the bridge's own sidecar format as well as a bare Home Assistant
 * `AgentBackup` object (the format used by the WebDAV agent).
 */
export function parseMetadataFile(content: string): MetadataFile | null {
    let parsed: unknown;
    try {
        parsed = JSON.parse(content);
    } catch {
        return null;
    }
    if (!isRecord(parsed)) {
        return null;
    }
    if (parsed.format === METADATA_FORMAT) {
        if (!isBackupMetadata(parsed.backup)) {
            return null;
        }
        return {
            format: METADATA_FORMAT,
            version: 1,
            ...(typeof parsed.tar_file === 'string' ? { tar_file: parsed.tar_file } : {}),
            backup: parsed.backup,
        };
    }
    if (isBackupMetadata(parsed)) {
        return { format: METADATA_FORMAT, version: 1, backup: parsed };
    }
    return null;
}

function isBackupMetadata(value: unknown): value is BackupMetadata {
    return isRecord(value) && typeof value.backup_id === 'string' && value.backup_id.length > 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseDate(value: unknown): Date | undefined {
    if (typeof value !== 'string') {
        return undefined;
    }
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? undefined : date;
}

export { metadataNameForBase };
