import { BadRequestError } from '../errors';

/** Query parameter naming the Drive folder (below "My files") to operate on. */
export function folderParam(url: URL): string {
    const folder = url.searchParams.get('folder')?.trim();
    if (!folder) {
        throw new BadRequestError('Query parameter "folder" is required', 'missing_folder');
    }
    return folder;
}

/** Decodes a header carrying base64 encoded UTF-8 (used for non-ASCII values). */
export function base64Header(request: Request, name: string): string | undefined {
    const raw = request.headers.get(name);
    if (!raw) {
        return undefined;
    }
    try {
        return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(raw.trim(), 'base64'));
    } catch {
        throw new BadRequestError(`Header "${name}" is not base64 encoded UTF-8`, 'invalid_header');
    }
}

export function jsonObjectHeader(request: Request, name: string): Record<string, unknown> {
    const decoded = base64Header(request, name);
    if (!decoded) {
        throw new BadRequestError(`Header "${name}" is required`, 'missing_header');
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(decoded);
    } catch {
        throw new BadRequestError(`Header "${name}" does not contain valid JSON`, 'invalid_header');
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new BadRequestError(`Header "${name}" must contain a JSON object`, 'invalid_header');
    }
    return parsed as Record<string, unknown>;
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
