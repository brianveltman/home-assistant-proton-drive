import type { StoredFile } from '../../drive/files';
import { bytesToStream } from '../../drive/streams';
import type { BridgeContext } from '../../proton/bridgeContext';
import { attachmentDisposition, nameParam, optionalContentLength, optionalIntParam, pathParam } from '../params';
import { jsonResponse, noContent } from '../respond';
import type { Router } from '../router';

/** Optional ISO 8601 modification time for an uploaded file. */
export const HEADER_MODIFIED_TIME = 'x-modified-time';

function storedFileJson(file: StoredFile): Record<string, unknown> {
    return { name: file.name, uid: file.uid, size: file.size ?? null };
}

export function registerFileRoutes(router: Router, prefix: string, bridge: BridgeContext): void {
    const base = `${prefix}/sessions/:sessionId/files`;

    router.add('GET', base, async ({ url, params }) => {
        const store = bridge.getFileStore(params.sessionId);
        const folderPath = pathParam(url);
        const inlineMaxBytes = optionalIntParam(url, 'inline_max_bytes');
        const inlineSuffix = url.searchParams.get('inline_suffix') || undefined;
        const entries = await store.list(folderPath, { inlineMaxBytes, inlineSuffix });
        return jsonResponse({
            entries: entries.map((entry) => ({
                name: entry.name,
                type: entry.type,
                uid: entry.uid,
                size: entry.size ?? null,
                media_type: entry.mediaType ?? null,
                ...(entry.contentBase64 !== undefined ? { content_base64: entry.contentBase64 } : {}),
            })),
        });
    });

    router.add('POST', `${base}/folder`, async ({ url, params }) => {
        const store = bridge.getFileStore(params.sessionId);
        const folderPath = pathParam(url);
        const folder = await store.ensureFolder(folderPath);
        return jsonResponse({ folder: { path: folderPath, uid: folder.uid } }, 201);
    });

    router.add('PUT', base, async ({ request, url, params }) => {
        const store = bridge.getFileStore(params.sessionId);
        const folderPath = pathParam(url);
        const name = nameParam(url);
        const size = optionalContentLength(request);
        const mediaType = request.headers.get('content-type') ?? undefined;
        const modificationTime = parseModified(request.headers.get(HEADER_MODIFIED_TIME));
        const stored = await store.upload(folderPath, {
            name,
            size,
            mediaType,
            ...(modificationTime ? { modificationTime } : {}),
            stream: request.body ?? bytesToStream(new Uint8Array()),
        });
        return jsonResponse({ file: storedFileJson(stored) }, 201);
    });

    router.add('GET', `${base}/content`, async ({ url, params }) => {
        const store = bridge.getFileStore(params.sessionId);
        const folderPath = pathParam(url);
        const name = nameParam(url);
        const download = await store.openDownload(folderPath, name);
        // Fails here (with a proper status) if the download breaks before any data.
        await download.started;
        const headers = new Headers({
            'content-type': download.mediaType ?? 'application/octet-stream',
            'content-disposition': attachmentDisposition(download.fileName),
            'cache-control': 'no-store',
        });
        if (download.size !== undefined) {
            headers.set('content-length', String(download.size));
        }
        return new Response(download.stream, { status: 200, headers });
    });

    router.add('DELETE', base, async ({ url, params }) => {
        const store = bridge.getFileStore(params.sessionId);
        const folderPath = pathParam(url);
        const name = nameParam(url);
        await store.delete(folderPath, name);
        return noContent();
    });
}

function parseModified(value: string | null): Date | undefined {
    if (!value) {
        return undefined;
    }
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? undefined : date;
}
