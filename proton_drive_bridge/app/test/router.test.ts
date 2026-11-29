import { describe, expect, test } from 'bun:test';

import { Router } from '../src/http/router';

describe('Router', () => {
    const router = new Router()
        .add('GET', '/api/v1/files', () => new Response('list'))
        .add('GET', '/api/v1/files/:fileId/content', () => new Response('content'))
        .add('DELETE', '/api/v1/files/:fileId', () => new Response('deleted'));

    test('matches static routes', () => {
        const match = router.match('GET', '/api/v1/files');
        expect(match.kind).toBe('found');
    });

    test('extracts and decodes parameters', () => {
        const match = router.match('GET', '/api/v1/files/abc%20123/content');
        expect(match.kind).toBe('found');
        if (match.kind === 'found') {
            expect(match.params).toEqual({ fileId: 'abc 123' });
        }
    });

    test('reports method not allowed for known paths', () => {
        expect(router.match('POST', '/api/v1/files').kind).toBe('method_not_allowed');
    });

    test('reports not found for unknown paths', () => {
        expect(router.match('GET', '/nope').kind).toBe('not_found');
    });

    test('tolerates a trailing slash', () => {
        expect(router.match('DELETE', '/api/v1/files/x/').kind).toBe('found');
    });
});
