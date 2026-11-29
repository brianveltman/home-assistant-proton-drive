import { describe, expect, test } from 'bun:test';

import { METADATA_FORMAT, parseMetadataFile } from '../src/drive/backups';

describe('parseMetadataFile', () => {
    test('parses the bridge format', () => {
        const parsed = parseMetadataFile(
            JSON.stringify({ format: METADATA_FORMAT, version: 1, tar_file: 'a.tar', backup: { backup_id: 'id1', name: 'x' } }),
        );
        expect(parsed).toEqual({ format: METADATA_FORMAT, version: 1, tar_file: 'a.tar', backup: { backup_id: 'id1', name: 'x' } });
    });

    test('accepts a bare AgentBackup object (WebDAV style)', () => {
        const parsed = parseMetadataFile(JSON.stringify({ backup_id: 'id2', size: 1 }));
        expect(parsed?.backup.backup_id).toBe('id2');
        expect(parsed?.tar_file).toBeUndefined();
    });

    test('rejects invalid content', () => {
        expect(parseMetadataFile('')).toBeNull();
        expect(parseMetadataFile('[]')).toBeNull();
        expect(parseMetadataFile('{"backup_id": 5}')).toBeNull();
        expect(parseMetadataFile(JSON.stringify({ format: METADATA_FORMAT, backup: {} }))).toBeNull();
    });
});
