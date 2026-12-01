import { describe, expect, test } from 'bun:test';

import { type Logger, type NodeEntity, NodeType, type ProtonDriveClient } from '@protontech/drive-sdk';

import { FileStore, MAX_INLINE_TOTAL_BYTES } from '../src/drive/files';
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
    /** UIDs of the files whose content was fetched. */
    downloaded: string[];
}

interface ExtraFile {
    name: string;
    bytes: Uint8Array;
    /** The size the uploader declared, when it differs from the real one. */
    claimedSize?: number;
}

/**
 * SDK stub holding one folder "Backups" with a tar and a metadata sidecar,
 * followed by any extra files (with the UID `extra-<index>`).
 */
function stubSdk(extraFiles: ExtraFile[] = []): Stub {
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
    extraFiles.forEach((file, index) => {
        const node = fileNode(`extra-${index}`, file.name, file.claimedSize ?? file.bytes.byteLength);
        nodes.set(node.uid, node);
        childrenByParent.get('backups')!.push(node);
        content.set(node.uid, file.bytes);
    });
    const trashed: string[] = [];
    const deleted: string[] = [];
    const downloaded: string[] = [];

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
            downloaded.push(uid);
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

    return { sdk: sdk as unknown as ProtonDriveClient, trashed, deleted, downloaded };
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

    test('inlines only files whose name ends with the requested suffix', async () => {
        const { sdk, downloaded } = stubSdk([{ name: 'notes.txt', bytes: new TextEncoder().encode('hello') }]);
        const entries = await makeStore(sdk, false).list('Backups', {
            inlineMaxBytes: 50,
            inlineSuffix: '.METADATA.json',
        });
        const inlined = entries.filter((entry) => entry.contentBase64 !== undefined).map((entry) => entry.name);
        expect(inlined).toEqual(['Core.metadata.json']);
        // Files that are not asked for are not even fetched from Proton.
        expect(downloaded).toEqual(['meta']);
    });

    test('does not inline a file that is larger than it claims', async () => {
        const { sdk } = stubSdk([{ name: 'liar.metadata.json', bytes: new Uint8Array(100), claimedSize: 10 }]);
        const entries = await makeStore(sdk, false).list('Backups', { inlineMaxBytes: 50 });
        const liar = entries.find((entry) => entry.name === 'liar.metadata.json');
        expect(liar).toEqual({ name: 'liar.metadata.json', type: 'file', uid: 'extra-0', size: 10 });
    });

    test('stops inlining once a listing holds the maximum amount of content', async () => {
        // Three files that each fit on their own, but not all in one listing.
        const fileBytes = Math.floor(MAX_INLINE_TOTAL_BYTES * 0.4);
        const { sdk, downloaded } = stubSdk(
            ['a', 'b', 'c'].map((name) => ({ name: `${name}.metadata.json`, bytes: new Uint8Array(fileBytes) })),
        );
        const entries = await makeStore(sdk, false).list('Backups', {
            inlineMaxBytes: fileBytes,
            inlineSuffix: '.metadata.json',
        });

        const inlined = entries.filter((entry) => entry.contentBase64 !== undefined).map((entry) => entry.name);
        expect(inlined).toEqual(['Core.metadata.json', 'a.metadata.json', 'b.metadata.json']);
        const total = entries.reduce((sum, entry) => sum + Buffer.from(entry.contentBase64 ?? '', 'base64').byteLength, 0);
        expect(total).toBeLessThanOrEqual(MAX_INLINE_TOTAL_BYTES);
        // The file over the limit is still listed, just without content and without a download.
        expect(entries.map((entry) => entry.name)).toContain('c.metadata.json');
        expect(downloaded).toEqual(['meta', 'extra-0', 'extra-1']);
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
