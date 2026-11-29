import { describe, expect, test } from 'bun:test';

import { Router } from '../src/http/router';

describe('Router', () => {
    const router = new Router()
        .add('GET', '/api/v1/backups', () => new Response('list'))
        .add('GET', '/api/v1/backups/:backupId/content', () => new Response('content'))
        .add('DELETE', '/api/v1/backups/:backupId', () => new Response('deleted'));

    test('matches static routes', () => {
        const match = router.match('GET', '/api/v1/backups');
        expect(match.kind).toBe('found');
    });

    test('extracts and decodes parameters', () => {
        const match = router.match('GET', '/api/v1/backups/abc%20123/content');
        expect(match.kind).toBe('found');
        if (match.kind === 'found') {
            expect(match.params).toEqual({ backupId: 'abc 123' });
        }
    });

    test('reports method not allowed for known paths', () => {
        expect(router.match('POST', '/api/v1/backups').kind).toBe('method_not_allowed');
    });

    test('reports not found for unknown paths', () => {
        expect(router.match('GET', '/nope').kind).toBe('not_found');
    });

    test('tolerates a trailing slash', () => {
        expect(router.match('DELETE', '/api/v1/backups/x/').kind).toBe('found');
    });
});
