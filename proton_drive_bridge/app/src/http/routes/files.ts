import type { FileStore, StoredFile } from '../../drive/files';
import { bytesToStream } from '../../drive/streams';
import type { DriveContext } from '../../proton/drive';
import { attachmentDisposition, nameParam, optionalContentLength, optionalIntParam, pathParam } from '../params';
import { jsonResponse, noContent } from '../respond';
import type { Router } from '../router';

/** Optional ISO 8601 modification time for an uploaded file. */
export const HEADER_MODIFIED_TIME = 'x-modified-time';

function storedFileJson(file: StoredFile): Record<string, unknown> {
    return { name: file.name, uid: file.uid, size: file.size ?? null };
}

export function registerFileRoutes(router: Router, prefix: string, context: DriveContext, store: FileStore): void {
    router.add('GET', `${prefix}/files`, async ({ url }) => {
        const path = pathParam(url);
        context.assertLoggedIn();
        const inlineMaxBytes = optionalIntParam(url, 'inline_max_bytes');
        const entries = await store.list(path, { inlineMaxBytes });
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

    router.add('POST', `${prefix}/files/folder`, async ({ url }) => {
        const path = pathParam(url);
        context.assertLoggedIn();
        const folder = await store.ensureFolder(path);
        return jsonResponse({ folder: { path, uid: folder.uid } }, 201);
    });

    router.add('PUT', `${prefix}/files`, async ({ request, url }) => {
        const path = pathParam(url);
        const name = nameParam(url);
        context.assertLoggedIn();
        const size = optionalContentLength(request);
        const mediaType = request.headers.get('content-type') ?? undefined;
        const modificationTime = parseModified(request.headers.get(HEADER_MODIFIED_TIME));
        const stored = await store.upload(path, {
            name,
            size,
            mediaType,
            ...(modificationTime ? { modificationTime } : {}),
            stream: request.body ?? bytesToStream(new Uint8Array()),
        });
        return jsonResponse({ file: storedFileJson(stored) }, 201);
    });

    router.add('GET', `${prefix}/files/content`, async ({ url }) => {
        const path = pathParam(url);
        const name = nameParam(url);
        context.assertLoggedIn();
        const download = await store.openDownload(path, name);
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

    router.add('DELETE', `${prefix}/files`, async ({ url }) => {
        const path = pathParam(url);
        const name = nameParam(url);
        context.assertLoggedIn();
        await store.delete(path, name);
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
