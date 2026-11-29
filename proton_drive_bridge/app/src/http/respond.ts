import type { ErrorPayload } from './errors';

const JSON_HEADERS = { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' };

export function jsonResponse(data: unknown, status = 200): Response {
    return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
}

export function noContent(): Response {
    return new Response(null, { status: 204 });
}

export function errorResponse(payload: ErrorPayload): Response {
    return jsonResponse({ error: { code: payload.code, message: payload.message } }, payload.status);
}
