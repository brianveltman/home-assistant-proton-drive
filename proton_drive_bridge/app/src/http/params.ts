import { BadRequestError } from '../errors';

/** Query parameter naming the Drive folder path (below "My files") to operate on. */
export function pathParam(url: URL): string {
    const path = url.searchParams.get('path')?.trim();
    if (!path) {
        throw new BadRequestError('Query parameter "path" is required', 'missing_path');
    }
    return path;
}

/** Required query parameter naming a file within a folder. */
export function nameParam(url: URL): string {
    const name = url.searchParams.get('name')?.trim();
    if (!name) {
        throw new BadRequestError('Query parameter "name" is required', 'missing_name');
    }
    return name;
}

/** Optional non-negative integer query parameter. */
export function optionalIntParam(url: URL, key: string): number | undefined {
    const raw = url.searchParams.get(key);
    if (raw === null) {
        return undefined;
    }
    const value = Number.parseInt(raw, 10);
    if (!Number.isSafeInteger(value) || value < 0) {
        throw new BadRequestError(`Query parameter "${key}" must be a non-negative integer`, 'invalid_query');
    }
    return value;
}

/**
 * The declared upload size, or null when the request is chunked (no
 * Content-Length). A known size lets the SDK verify the exact byte count; a
 * null size falls back to the SDK's streaming path.
 */
export function optionalContentLength(request: Request): number | null {
    const raw = request.headers.get('content-length');
    if (raw === null) {
        return null;
    }
    const size = Number.parseInt(raw, 10);
    if (!Number.isSafeInteger(size) || size < 0) {
        throw new BadRequestError('Invalid Content-Length', 'invalid_content_length');
    }
    return size;
}

/** RFC 6266 attachment header with an ASCII fallback and a UTF-8 file name. */
export function attachmentDisposition(fileName: string): string {
    const ascii = fileName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
    return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}
