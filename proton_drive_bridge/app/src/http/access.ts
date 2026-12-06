import { timingSafeEqual } from 'node:crypto';

/**
 * Returns a predicate that checks the `Authorization: Bearer` header against
 * the API token in constant time.
 *
 * The token is compared as is, not hashed. The bridge and Home Assistant keep
 * the token itself in plain text and no hash of it is stored, so hashing here
 * would protect nothing. A slow password hash would only let any caller spend
 * CPU on every request.
 */
export function createTokenGuard(apiToken: string): (request: Request) => boolean {
    const expected = Buffer.from(apiToken, 'utf8');
    return (request) => {
        const match = /^Bearer\s+(\S+)\s*$/i.exec(request.headers.get('authorization') ?? '');
        if (!match) {
            return false;
        }
        return constantTimeEquals(Buffer.from(match[1], 'utf8'), expected);
    };
}

/**
 * `timingSafeEqual` only compares buffers of the same length. On a length
 * mismatch the expected token is compared with itself, so a token of the wrong
 * length takes as long to reject as a wrong token of the right length.
 */
function constantTimeEquals(presented: Buffer, expected: Buffer): boolean {
    const sameLength = presented.length === expected.length;
    const sameBytes = timingSafeEqual(sameLength ? presented : expected, expected);
    return sameLength && sameBytes;
}
