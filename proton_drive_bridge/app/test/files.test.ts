import { describe, expect, test } from 'bun:test';

import { type Logger, type NodeEntity, NodeType, type ProtonDriveClient } from '@protontech/drive-sdk';

import { FileStore } from '../src/drive/files';
import type { AccountContext } from '../src/proton/accountContext';

const silentLogger = {
    debug() {},
    info() {},
    warn() {},
    error() {},
} as unknown as Logger;

function folderNode(uid: string, name: string): NodeEntity {
    return { uid, name: { ok: true, value: name }, type: NodeType.Folder } as unknown as NodeEntity;
}

function fileNode(uid: string, name: string, size: number, mediaType?: string): NodeEntity {
    return {
        uid,
        name: { ok: true, value: name },
        type: NodeType.File,
        mediaType,
        activeRevision: { claimedSize: size },
    } as unknown as NodeEntity;
}

interface Stub {
    sdk: ProtonDriveClient;
    trashed: string[];
    deleted: string[];
}

/** SDK stub holding one folder "Backups" with a tar and a metadata sidecar. */
function stubSdk(): Stub {
    const root = folderNode('root', 'My files');
    const backups = folderNode('backups', 'Backups');
    const tar = fileNode('tar', 'Core.tar', 100, 'application/x-tar');
    const meta = fileNode('meta', 'Core.metadata.json', 7, 'application/json');

    const nodes = new Map<string, NodeEntity>([
        ['root', root],
        ['backups', backups],
        ['tar', tar],
        ['meta', meta],
    ]);
    const childrenByParent = new Map<string, NodeEntity[]>([
        ['root', [backups]],
        ['backups', [tar, meta]],
    ]);
    const content = new Map<string, Uint8Array>([['meta', new TextEncoder().encode('{"k":1}')]]);
    const trashed: string[] = [];
    const deleted: string[] = [];

    const sdk = {
        async getMyFilesRootFolder() {
            return root;
        },
        async getNode(uid: string) {
            const node = nodes.get(uid);
            if (!node) {
                throw new Error(`missing node ${uid}`);
            }
            return node;
        },
        async *iterateFolderChildrenNodeUids(parent: NodeEntity | string, filter?: { type?: NodeType }) {
            // Mirror the real SDK: the server-side filter only supports folders.
            if (filter?.type !== undefined && filter.type !== NodeType.Folder) {
                throw new Error('Filter options supports only folders');
            }
            const onlyFolders = filter?.type === NodeType.Folder;
            const parentUid = typeof parent === 'string' ? parent : parent.uid;
            for (const child of childrenByParent.get(parentUid) ?? []) {
                if (onlyFolders && child.type !== NodeType.Folder) {
                    continue;
                }
                yield child.uid;
            }
        },
        async *iterateNodes(uids: string[]) {
            for (const uid of uids) {
                yield nodes.get(uid) ?? { missingUid: uid };
            }
        },
        getFileDownloader(uid: string) {
            const bytes = content.get(uid) ?? new Uint8Array();
            return {
                getClaimedSizeInBytes: () => bytes.byteLength,
                downloadToStream: (writable: WritableStream<Uint8Array>) => ({
                    completion: async () => {
                        const writer = writable.getWriter();
                        await writer.write(bytes);
                        await writer.close();
                    },
                }),
            };
        },
        async *trashNodes(uids: string[]) {
            for (const uid of uids) {
                trashed.push(uid);
                yield { ok: true, uid };
            }
        },
        async *deleteNodes(uids: string[]) {
            for (const uid of uids) {
                deleted.push(uid);
                yield { ok: true, uid };
            }
        },
    };

    return { sdk: sdk as unknown as ProtonDriveClient, trashed, deleted };
}

function makeStore(sdk: ProtonDriveClient, permanentlyDelete: boolean): FileStore {
    return new FileStore({ sdk } as unknown as AccountContext, { permanentlyDelete }, silentLogger);
}

describe('FileStore', () => {
    test('lists entries with size and media type, without inlining by default', async () => {
        const { sdk } = stubSdk();
        const entries = await makeStore(sdk, false).list('Backups');
        expect(entries).toEqual([
            { name: 'Core.tar', type: 'file', uid: 'tar', size: 100, mediaType: 'application/x-tar' },
            { name: 'Core.metadata.json', type: 'file', uid: 'meta', size: 7, mediaType: 'application/json' },
        ]);
    });

    test('inlines only files within the requested size', async () => {
        const { sdk } = stubSdk();
        const entries = await makeStore(sdk, false).list('Backups', { inlineMaxBytes: 50 });
        const meta = entries.find((entry) => entry.name === 'Core.metadata.json');
        const tar = entries.find((entry) => entry.name === 'Core.tar');
        expect(meta?.contentBase64).toBe(Buffer.from('{"k":1}').toString('base64'));
        expect(tar?.contentBase64).toBeUndefined();
    });

    test('returns an empty listing for a folder that does not exist', async () => {
        const { sdk } = stubSdk();
        expect(await makeStore(sdk, false).list('Nope')).toEqual([]);
    });

    test('delete trashes a file and permanently deletes it when configured', async () => {
        const { sdk, trashed, deleted } = stubSdk();
        await makeStore(sdk, true).delete('Backups', 'Core.tar');
        expect(trashed).toEqual(['tar']);
        expect(deleted).toEqual(['tar']);
    });

    test('delete only trashes when permanent delete is off', async () => {
        const { sdk, trashed, deleted } = stubSdk();
        await makeStore(sdk, false).delete('Backups', 'Core.metadata.json');
        expect(trashed).toEqual(['meta']);
        expect(deleted).toEqual([]);
    });
});
