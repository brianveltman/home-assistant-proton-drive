import { createHash, timingSafeEqual } from 'node:crypto';

/**
 * Returns a predicate that checks the `Authorization: Bearer` header against
 * the configured API token. Both sides are hashed so the comparison takes
 * constant time regardless of token length.
 */
export function createTokenGuard(apiToken: string): (request: Request) => boolean {
    const expected = digest(apiToken);
    return (request) => {
        const match = /^Bearer\s+(\S+)\s*$/i.exec(request.headers.get('authorization') ?? '');
        if (!match) {
            return false;
        }
        return timingSafeEqual(digest(match[1]), expected);
    };
}

function digest(value: string): Buffer {
    return createHash('sha256').update(value).digest();
}
