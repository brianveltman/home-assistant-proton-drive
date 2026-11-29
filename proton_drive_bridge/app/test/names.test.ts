import { describe, expect, test } from 'bun:test';

import { buildBackupNames, sanitizeName, stripSuffix } from '../src/drive/names';

describe('sanitizeName', () => {
    test('removes slashes and control characters', () => {
        expect(sanitizeName('a/b\\c\u0000d ')).toBe('a_b_c' + 'd');
    });

    test('rejects dot names', () => {
        expect(sanitizeName('..')).toBe('');
    });
});

describe('stripSuffix', () => {
    test('strips a matching suffix case-insensitively', () => {
        expect(stripSuffix('Backup.TAR', '.tar')).toBe('Backup');
        expect(stripSuffix('x.metadata.json', '.metadata.json')).toBe('x');
    });

    test('returns undefined when the suffix does not match or is the whole name', () => {
        expect(stripSuffix('backup.zip', '.tar')).toBeUndefined();
        expect(stripSuffix('.tar', '.tar')).toBeUndefined();
    });
});

describe('buildBackupNames', () => {
    test('uses the suggested name when free', () => {
        const names = buildBackupNames('Automatic backup 2026.11.29 2026-11-29 03.00 00000000.tar', 'abc123', new Set());
        expect(names.tarName).toBe('Automatic backup 2026.11.29 2026-11-29 03.00 00000000.tar');
        expect(names.metadataName).toBe('Automatic backup 2026.11.29 2026-11-29 03.00 00000000.metadata.json');
    });

    test('appends a counter when either file name is taken', () => {
        const taken = new Set(['Backup.tar', 'backup (1).metadata.json']);
        const names = buildBackupNames('Backup.tar', 'abc123', taken);
        expect(names.tarName).toBe('Backup (2).tar');
        expect(names.metadataName).toBe('Backup (2).metadata.json');
    });

    test('falls back to the backup id when the name has no usable characters', () => {
        expect(buildBackupNames('..', 'abc123', new Set()).tarName).toBe('backup-abc123.tar');
        expect(buildBackupNames('   ', 'abc123', new Set()).tarName).toBe('backup-abc123.tar');
    });

    test('truncates very long names but keeps the suffixes', () => {
        const names = buildBackupNames(`${'x'.repeat(400)}.tar`, 'abc123', new Set());
        expect(new TextEncoder().encode(names.tarName).byteLength).toBeLessThanOrEqual(255);
        expect(names.tarName.endsWith('.tar')).toBe(true);
    });
});
