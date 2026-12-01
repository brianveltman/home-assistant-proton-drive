import { type Logger, type NodeEntity, NodeType, type ProtonDriveClient } from '@protontech/drive-sdk';

import { errorMessage, NotFoundError } from '../errors';
import type { AccountContext } from '../proton/accountContext';
import { FolderResolver, nodeName } from './folders';
import { createCollector, createDownloadPipe } from './streams';

/** Hard cap on the size of a file whose content may be inlined into a listing. */
const MAX_INLINE_BYTES = 10 * 1024 * 1024;
/**
 * Hard cap on the content inlined into one listing. A listing is built in
 * memory, and how many small files a folder holds is not up to the bridge:
 * files beyond this are listed without their content.
 */
export const MAX_INLINE_TOTAL_BYTES = 16 * 1024 * 1024;

export interface FileEntry {
    name: string;
    type: 'file' | 'folder';
    uid: string;
    size?: number;
    mediaType?: string;
    /** Base64 content, present only for files small enough when inlining was requested. */
    contentBase64?: string;
}

export interface ListOptions {
    /** Inline the base64 content of files up to this size (e.g. small sidecars). */
    inlineMaxBytes?: number;
    /** Only inline files whose name ends with this (compared case-insensitively). */
    inlineSuffix?: string;
}

export interface UploadFileParams {
    name: string;
    /** Declared byte size, or null for a chunked upload of unknown size. */
    size: number | null;
    stream: ReadableStream<Uint8Array>;
    mediaType?: string;
    modificationTime?: Date;
}

export interface StoredFile {
    name: string;
    uid: string;
    size?: number;
}

export interface FileDownload {
    stream: ReadableStream<Uint8Array>;
    size?: number;
    fileName: string;
    mediaType?: string;
    /** Rejects when the download fails before it produced any data. */
    started: Promise<void>;
}

export interface FileStoreOptions {
    permanentlyDelete: boolean;
}

/**
 * A generic file and folder store on top of Proton Drive, below "My files".
 * It has no knowledge of Home Assistant backups: callers choose folder paths
 * and file names. A listing can optionally inline the content of small files
 * (such as metadata sidecars) so a client can read them without one request
 * per file.
 */
export class FileStore {
    private readonly resolvers = new WeakMap<ProtonDriveClient, FolderResolver>();

    constructor(
        private readonly context: AccountContext,
        private readonly options: FileStoreOptions,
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

    async ensureFolder(path: string): Promise<{ uid: string }> {
        const folder = await this.folders.resolve(path, { create: true });
        if (!folder) {
            throw new Error(`Failed to create folder "${path}"`);
        }
        return { uid: folder.uid };
    }

    async list(path: string, options: ListOptions = {}): Promise<FileEntry[]> {
        const folder = await this.folders.resolve(path, { create: false });
        if (!folder) {
            this.logger.debug(`Folder "${path}" does not exist yet`);
            return [];
        }
        const inlineLimit =
            options.inlineMaxBytes === undefined ? undefined : Math.min(options.inlineMaxBytes, MAX_INLINE_BYTES);
        const inlineSuffix = options.inlineSuffix?.toLowerCase() ?? '';
        let inlineBudget = MAX_INLINE_TOTAL_BYTES;

        const entries: FileEntry[] = [];
        for (const node of await this.folders.listChildren(folder)) {
            if (node.type === NodeType.Folder) {
                entries.push({ name: nodeName(node), type: 'folder', uid: node.uid });
                continue;
            }
            const size = node.activeRevision?.claimedSize;
            const entry: FileEntry = { name: nodeName(node), type: 'file', uid: node.uid };
            if (size !== undefined) {
                entry.size = size;
            }
            if (node.mediaType) {
                entry.mediaType = node.mediaType;
            }
            if (inlineLimit !== undefined && entry.name.toLowerCase().endsWith(inlineSuffix)) {
                // The claimed size is the uploader's word, so both limits also
                // apply to the bytes actually read (the collector refuses more).
                const readLimit = Math.min(inlineLimit, inlineBudget);
                if (size !== undefined && size <= readLimit) {
                    try {
                        const bytes = await this.readSmallFile(node.uid, readLimit);
                        entry.contentBase64 = Buffer.from(bytes).toString('base64');
                        inlineBudget -= bytes.byteLength;
                    } catch (error: unknown) {
                        this.logger.warn(`Failed to inline "${entry.name}": ${errorMessage(error)}`);
                    }
                }
            }
            entries.push(entry);
        }
        return entries;
    }

    async upload(path: string, params: UploadFileParams): Promise<StoredFile> {
        const folder = await this.folders.resolve(path, { create: true });
        if (!folder) {
            throw new Error(`Failed to create folder "${path}"`);
        }
        const uploader = await this.sdk.getFileUploader(folder, params.name, {
            mediaType: params.mediaType ?? 'application/octet-stream',
            expectedSize: params.size,
            ...(params.modificationTime ? { modificationTime: params.modificationTime } : {}),
        });
        const controller = await uploader.uploadFromStream(params.stream, []);
        const { nodeUid } = await controller.completion();
        return { name: params.name, uid: nodeUid, size: params.size ?? undefined };
    }

    async openDownload(path: string, name: string): Promise<FileDownload> {
        const node = await this.findNode(path, name);
        if (node.type === NodeType.Folder) {
            throw new NotFoundError(`"${name}" in "${path}" is a folder, not a file`);
        }
        const abortController = new AbortController();
        const downloader = await this.sdk.getFileDownloader(node.uid, abortController.signal);
        const size = downloader.getClaimedSizeInBytes();
        const pipe = createDownloadPipe({
            onCancel: (reason) => {
                this.logger.info(`Download of "${name}" cancelled by the client`);
                abortController.abort(reason);
            },
        });

        this.logger.info(`Downloading "${name}" from "${path}" (${size ?? 'unknown'} bytes)`);
        const controller = downloader.downloadToStream(pipe.writable);
        const completion = controller.completion().then(
            () => {
                this.logger.info(`Download of "${name}" finished`);
                pipe.finish();
            },
            (error: unknown) => {
                if (!abortController.signal.aborted) {
                    this.logger.error(`Download of "${name}" failed`, error);
                }
                pipe.fail(error);
                throw error;
            },
        );
        const started = Promise.race([pipe.started, completion]);
        completion.catch(() => undefined);

        return { stream: pipe.readable, size, fileName: name, mediaType: node.mediaType, started };
    }

    async delete(path: string, name: string): Promise<void> {
        const node = await this.findNode(path, name);
        this.logger.info(`Deleting "${name}" from "${path}"`);
        await this.removeNodes([node.uid]);
    }

    private async findNode(path: string, name: string): Promise<NodeEntity> {
        const folder = await this.folders.resolve(path, { create: false });
        if (!folder) {
            throw new NotFoundError(`Folder "${path}" not found`);
        }
        const node = await this.folders.findChild(folder, name);
        if (!node) {
            throw new NotFoundError(`"${name}" not found in "${path}"`);
        }
        return node;
    }

    private async readSmallFile(nodeUid: string, maxBytes: number): Promise<Uint8Array> {
        const downloader = await this.sdk.getFileDownloader(nodeUid);
        const collector = createCollector(maxBytes);
        await downloader.downloadToStream(collector.writable).completion();
        return collector.bytes();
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
