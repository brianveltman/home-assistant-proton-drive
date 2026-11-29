import { describe, expect, test } from 'bun:test';

import { type Logger, type NodeEntity, NodeType, type ProtonDriveClient } from '@protontech/drive-sdk';

import { FolderResolver, nodeName } from '../src/drive/folders';

const silentLogger = {
    debug() {},
    info() {},
    warn() {},
    error() {},
} as unknown as Logger;

function node(uid: string, name: string, type: NodeType): NodeEntity {
    return { uid, type, name: { ok: true, value: name }, trashTime: undefined } as unknown as NodeEntity;
}

/**
 * Minimal SDK stub reproducing the real constraint: the server-side child
 * filter only accepts folders. Passing any other type must throw, exactly like
 * `@protontech/drive-sdk` does (see nodesAccess.ts `iterateFolderChildrenNodeUids`).
 * This is what makes the "files only" regression fail loudly.
 */
function stubSdk(children: NodeEntity[]): ProtonDriveClient {
    const byUid = new Map(children.map((child) => [child.uid, child] as const));
    return {
        async *iterateFolderChildrenNodeUids(_parent: unknown, filterOptions?: { type?: NodeType }) {
            if (filterOptions?.type !== undefined && filterOptions.type !== NodeType.Folder) {
                throw new Error('Filter options supports only folders');
            }
            const onlyFolders = filterOptions?.type === NodeType.Folder;
            for (const child of children) {
                if (onlyFolders && child.type !== NodeType.Folder) {
                    continue;
                }
                yield child.uid;
            }
        },
        async *iterateNodes(uids: string[]) {
            for (const uid of uids) {
                yield byUid.get(uid) ?? { missingUid: uid };
            }
        },
    } as unknown as ProtonDriveClient;
}

describe('FolderResolver.listChildren', () => {
    const children = [
        node('uid-tar', 'Core 2025.tar', NodeType.File),
        node('uid-meta', 'Core 2025.metadata.json', NodeType.File),
        node('uid-sub', 'Subfolder', NodeType.Folder),
    ];
    const parent = node('uid-parent', 'Home Assistant Backups', NodeType.Folder);

    test('lists files without tripping the folder-only server filter', async () => {
        const resolver = new FolderResolver(stubSdk(children), silentLogger);
        const files = await resolver.listChildren(parent, NodeType.File);
        expect(files.map(nodeName)).toEqual(['Core 2025.tar', 'Core 2025.metadata.json']);
    });

    test('uses the server-side filter for folders', async () => {
        const resolver = new FolderResolver(stubSdk(children), silentLogger);
        const folders = await resolver.listChildren(parent, NodeType.Folder);
        expect(folders.map(nodeName)).toEqual(['Subfolder']);
    });

    test('lists every child when no type filter is given', async () => {
        const resolver = new FolderResolver(stubSdk(children), silentLogger);
        const all = await resolver.listChildren(parent);
        expect(all.map(nodeName)).toEqual(['Core 2025.tar', 'Core 2025.metadata.json', 'Subfolder']);
    });
});
