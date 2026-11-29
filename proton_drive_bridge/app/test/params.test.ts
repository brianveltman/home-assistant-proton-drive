import { describe, expect, test } from 'bun:test';

import {
    attachmentDisposition,
    nameParam,
    optionalContentLength,
    optionalIntParam,
    pathParam,
} from '../src/http/params';

describe('request parameters', () => {
    test('pathParam requires a non-empty path', () => {
        expect(pathParam(new URL('http://x/?path=Home%20Assistant%20Backups'))).toBe('Home Assistant Backups');
        expect(() => pathParam(new URL('http://x/?path=%20'))).toThrow('path');
        expect(() => pathParam(new URL('http://x/'))).toThrow('path');
    });

    test('nameParam requires a non-empty name', () => {
        expect(nameParam(new URL('http://x/?name=Core%20backup.tar'))).toBe('Core backup.tar');
        expect(() => nameParam(new URL('http://x/'))).toThrow('name');
    });

    test('optionalIntParam parses non-negative integers and tolerates absence', () => {
        expect(optionalIntParam(new URL('http://x/?inline_max_bytes=1048576'), 'inline_max_bytes')).toBe(1048576);
        expect(optionalIntParam(new URL('http://x/'), 'inline_max_bytes')).toBeUndefined();
        expect(() => optionalIntParam(new URL('http://x/?n=-1'), 'n')).toThrow('non-negative');
    });

    test('optionalContentLength reads the header and tolerates its absence', () => {
        expect(
            optionalContentLength(new Request('http://x/', { method: 'PUT', headers: { 'content-length': '12' } })),
        ).toBe(12);
        // A chunked upload has no Content-Length; that is allowed.
        expect(optionalContentLength(new Request('http://x/'))).toBeNull();
        expect(() => optionalContentLength(new Request('http://x/', { headers: { 'content-length': '-1' } }))).toThrow(
            'Invalid',
        );
    });

    test('attachmentDisposition escapes names', () => {
        const value = attachmentDisposition('été "x".tar');
        expect(value.startsWith('attachment; filename="_t_ _x_.tar"')).toBe(true);
        expect(value).toContain("filename*=UTF-8''%C3%A9t%C3%A9%20%22x%22.tar");
    });
});
