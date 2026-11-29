import { describe, expect, test } from 'bun:test';

import {
    attachmentDisposition,
    base64Header,
    folderParam,
    jsonObjectHeader,
    optionalContentLength,
} from '../src/http/params';

const b64 = (value: string) => Buffer.from(value, 'utf8').toString('base64');

describe('request parameters', () => {
    test('folderParam requires a non-empty folder', () => {
        expect(folderParam(new URL('http://x/?folder=Home%20Assistant%20Backups'))).toBe('Home Assistant Backups');
        expect(() => folderParam(new URL('http://x/?folder=%20'))).toThrow('folder');
    });

    test('base64Header decodes UTF-8', () => {
        const request = new Request('http://x/', { headers: { 'x-name': b64('Sauvegarde été.tar') } });
        expect(base64Header(request, 'x-name')).toBe('Sauvegarde été.tar');
        expect(base64Header(request, 'x-missing')).toBeUndefined();
    });

    test('jsonObjectHeader parses objects and rejects other values', () => {
        const ok = new Request('http://x/', { headers: { 'x-meta': b64('{"backup_id":"a"}') } });
        expect(jsonObjectHeader(ok, 'x-meta')).toEqual({ backup_id: 'a' });
        const list = new Request('http://x/', { headers: { 'x-meta': b64('[1]') } });
        expect(() => jsonObjectHeader(list, 'x-meta')).toThrow('JSON object');
        expect(() => jsonObjectHeader(new Request('http://x/'), 'x-meta')).toThrow('required');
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
