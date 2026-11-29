import {
    type Logger,
    type NodeEntity,
    NodeType,
    NodeWithSameNameExistsValidationError,
    type ProtonDriveClient,
} from '@protontech/drive-sdk';

import { BadRequestError, errorMessage } from '../errors';

/** Returns the decrypted node name, or the UID when the name is unreadable. */
export function nodeName(node: NodeEntity): string {
    return node.name.ok && node.name.value ? node.name.value : node.uid;
}

/** Splits `Home Assistant/Backups` into `["Home Assistant", "Backups"]`. */
export function splitFolderPath(folderPath: string): string[] {
    const segments = folderPath
        .split('/')
        .map((segment) => segment.trim())
        .filter((segment) => segment.length > 0);
    for (const segment of segments) {
        if (segment === '.' || segment === '..') {
            throw new BadRequestError(`Invalid folder path "${folderPath}"`, 'invalid_folder');
        }
    }
    return segments;
}

/**
 * Resolves folder paths below "My files" to Drive nodes, optionally creating
 * missing folders. Resolved UIDs are cached and revalidated on use.
 */
export class FolderResolver {
    private readonly uidByPath = new Map<string, string>();

    constructor(
        private readonly sdk: ProtonDriveClient,
        private readonly logger: Logger,
    ) {}

    async resolve(folderPath: string, options: { create: boolean }): Promise<NodeEntity | undefined> {
        const segments = splitFolderPath(folderPath);
        const key = segments.join('/');

        const cachedUid = this.uidByPath.get(key);
        if (cachedUid) {
            try {
                const node = await this.sdk.getNode(cachedUid);
                if (node.type === NodeType.Folder && !node.trashTime) {
                    return node;
                }
            } catch (error: unknown) {
                this.logger.debug(`Cached folder ${cachedUid} for "${key}" is gone: ${errorMessage(error)}`);
            }
            this.uidByPath.delete(key);
        }

        let node = await this.sdk.getMyFilesRootFolder();
        for (const segment of segments) {
            let child = await this.findChild(node, segment, NodeType.Folder);
            if (!child) {
                if (!options.create) {
                    return undefined;
                }
                this.logger.info(`Creating folder "${segment}" in "${nodeName(node)}"`);
                child = await this.createFolder(node, segment);
            }
            node = child;
        }
        this.uidByPath.set(key, node.uid);
        return node;
    }

    async listChildren(parent: NodeEntity, type?: NodeType): Promise<NodeEntity[]> {
        // The SDK's server-side child filter only supports folders: the Drive API
        // has no "files only" option yet, so passing { type: File } throws
        // "Filter options supports only folders". For any non-folder type we list
        // every child and filter client-side below.
        const serverFilter = type === NodeType.Folder ? { type: NodeType.Folder } : undefined;
        const uids = await Array.fromAsync(this.sdk.iterateFolderChildrenNodeUids(parent, serverFilter));
        if (uids.length === 0) {
            return [];
        }
        const nodes: NodeEntity[] = [];
        for await (const maybeNode of this.sdk.iterateNodes(uids)) {
            if ('missingUid' in maybeNode) {
                this.logger.debug(`Child ${maybeNode.missingUid} of ${parent.uid} is missing`);
                continue;
            }
            if (maybeNode.trashTime) {
                continue;
            }
            if (type !== undefined && maybeNode.type !== type) {
                continue;
            }
            nodes.push(maybeNode);
        }
        return nodes;
    }

    async findChild(parent: NodeEntity, name: string, type?: NodeType): Promise<NodeEntity | undefined> {
        const children = await this.listChildren(parent, type);
        return children.find((child) => child.name.ok && child.name.value === name);
    }

    private async createFolder(parent: NodeEntity, name: string): Promise<NodeEntity> {
        try {
            return await this.sdk.createFolder(parent, name);
        } catch (error: unknown) {
            if (error instanceof NodeWithSameNameExistsValidationError && error.existingNodeUid) {
                return this.sdk.getNode(error.existingNodeUid);
            }
            throw error;
        }
    }
}
