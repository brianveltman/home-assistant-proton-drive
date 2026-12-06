import { describe, expect, test } from 'bun:test';

import { createTokenGuard } from '../src/http/access';

describe('createTokenGuard', () => {
    const guard = createTokenGuard('correct-horse-battery-staple');

    test('accepts the configured token', () => {
        expect(guard(new Request('http://x/', { headers: { authorization: 'Bearer correct-horse-battery-staple' } }))).toBe(true);
        expect(guard(new Request('http://x/', { headers: { authorization: 'bearer correct-horse-battery-staple' } }))).toBe(true);
    });

    test('rejects missing, malformed or wrong tokens', () => {
        expect(guard(new Request('http://x/'))).toBe(false);
        expect(guard(new Request('http://x/', { headers: { authorization: 'Basic abc' } }))).toBe(false);
        expect(guard(new Request('http://x/', { headers: { authorization: 'Bearer nope' } }))).toBe(false);
        expect(guard(new Request('http://x/', { headers: { authorization: 'Bearer correct-horse-battery-staple extra' } }))).toBe(false);
    });

    test('rejects a prefix, an extension or a same-length variant of the token', () => {
        for (const token of ['correct-horse-battery-stapl', 'correct-horse-battery-staples', 'correct-horse-battery-staplf']) {
            expect(guard(new Request('http://x/', { headers: { authorization: `Bearer ${token}` } }))).toBe(false);
        }
    });
});
