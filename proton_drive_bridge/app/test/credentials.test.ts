import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
    FileSessionCredentials,
    listSessionIds,
    parseStoredSession,
    SESSION_FILE,
    sessionFileName,
} from '../src/proton/credentials';
import { ConsoleTelemetry } from '../src/logger';

const logger = new ConsoleTelemetry('error').getLogger('test');

describe('FileSessionCredentials', () => {
    let dir: string;

    beforeEach(async () => {
        dir = await mkdtemp(path.join(tmpdir(), 'bridge-creds-'));
    });

    afterEach(async () => {
        await rm(dir, { recursive: true, force: true });
    });

    test('persists only once both session and key password are known', async () => {
        const credentials = new FileSessionCredentials(dir, logger);
        await credentials.load();
        expect(credentials.isLoggedIn()).toBe(false);

        await credentials.setSessionInfo({ uid: 'uid', accessToken: 'access', refreshToken: 'refresh' });
        await expect(stat(path.join(dir, SESSION_FILE))).rejects.toThrow();

        await credentials.setUserKeyPassword('keypw');
        const info = await stat(path.join(dir, SESSION_FILE));
        expect(info.mode & 0o777).toBe(0o600);
        expect(credentials.isLoggedIn()).toBe(true);

        await credentials.setAccountInfo({ uid: 'user', email: 'me@proton.me' });
        const stored = JSON.parse(await readFile(path.join(dir, SESSION_FILE), 'utf8'));
        expect(stored.account).toEqual({ uid: 'user', email: 'me@proton.me' });
    });

    test('reloads a stored session and notifies listeners', async () => {
        const first = new FileSessionCredentials(dir, logger);
        await first.setSessionInfo({ uid: 'uid', accessToken: 'access' });
        await first.setUserKeyPassword('keypw');

        const second = new FileSessionCredentials(dir, logger);
        let notified = 0;
        second.on('sessionInfoChanged', () => notified++);
        await second.load();
        expect(second.isLoggedIn()).toBe(true);
        expect(second.uid).toBe('uid');
        expect(second.getUserKeyPassword()).toBe('keypw');
        expect(notified).toBe(1);
    });

    test('a session that is being signed in stays off disk until it is committed', async () => {
        const credentials = new FileSessionCredentials(dir, logger, SESSION_FILE, { persist: false });
        await credentials.load();
        await credentials.setUserKeyPassword('keypw');
        await credentials.setSessionInfo({ uid: 'uid', accessToken: 'access', refreshToken: 'refresh' });
        await credentials.setTelemetryEnabled(false);
        await credentials.setAccountInfo({ uid: 'user', email: 'me@proton.me' });
        expect(credentials.isLoggedIn()).toBe(true);
        expect(await readdir(dir)).toEqual([]);

        await credentials.enablePersistence();
        expect(await readdir(dir)).toEqual([SESSION_FILE]);
        const info = await stat(path.join(dir, SESSION_FILE));
        expect(info.mode & 0o777).toBe(0o600);
        const stored = JSON.parse(await readFile(path.join(dir, SESSION_FILE), 'utf8'));
        expect(stored.session).toEqual({ uid: 'uid', accessToken: 'access', refreshToken: 'refresh' });
        expect(stored.account).toEqual({ uid: 'user', email: 'me@proton.me' });

        // From here on changes are written as usual.
        await credentials.setSessionInfo({ uid: 'uid', accessToken: 'access-2', refreshToken: 'refresh-2' });
        const updated = JSON.parse(await readFile(path.join(dir, SESSION_FILE), 'utf8'));
        expect(updated.session.accessToken).toBe('access-2');
    });

    test('signing out of an uncommitted session leaves nothing behind', async () => {
        const credentials = new FileSessionCredentials(dir, logger, SESSION_FILE, { persist: false });
        await credentials.setUserKeyPassword('keypw');
        await credentials.setSessionInfo({ uid: 'uid', accessToken: 'access' });
        await credentials.signOut();
        expect(credentials.isLoggedIn()).toBe(false);
        // A write that arrives after the sign-out must not bring the file back.
        await credentials.setAccountInfo({ uid: 'user', email: 'me@proton.me' });
        expect(await readdir(dir)).toEqual([]);
    });

    test('sign out removes the file', async () => {
        const credentials = new FileSessionCredentials(dir, logger);
        await credentials.setSessionInfo({ uid: 'uid', accessToken: 'access' });
        await credentials.setUserKeyPassword('keypw');
        await credentials.signOut();
        expect(credentials.isLoggedIn()).toBe(false);
        await expect(stat(path.join(dir, SESSION_FILE))).rejects.toThrow();
        // Signing out twice must not fail.
        await credentials.signOut();
    });
});

describe('parseStoredSession', () => {
    test('rejects incomplete content', () => {
        expect(parseStoredSession('not json')).toBeNull();
        expect(parseStoredSession(JSON.stringify({ userKeyPassword: 'x' }))).toBeNull();
        expect(parseStoredSession(JSON.stringify({ userKeyPassword: 'x', session: { uid: 'u' } }))).toBeNull();
    });

    test('accepts a complete snapshot', () => {
        const parsed = parseStoredSession(
            JSON.stringify({ version: 1, userKeyPassword: 'x', session: { uid: 'u', accessToken: 'a' }, account: { uid: 'id', email: 'e' } }),
        );
        expect(parsed?.session).toEqual({ uid: 'u', accessToken: 'a' });
        expect(parsed?.account).toEqual({ uid: 'id', email: 'e' });
    });
});

describe('session files', () => {
    test('lists session ids, ignoring the legacy file and temp/unrelated files', async () => {
        const dir = await mkdtemp(path.join(tmpdir(), 'bridge-sessions-'));
        try {
            await writeFile(path.join(dir, sessionFileName('abc')), '{}');
            await writeFile(path.join(dir, sessionFileName('def-123')), '{}');
            await writeFile(path.join(dir, SESSION_FILE), '{}'); // legacy single-session file
            await writeFile(path.join(dir, 'client-uid.json'), '{}');
            await writeFile(path.join(dir, `${sessionFileName('x')}.tmp`), '{}');
            expect((await listSessionIds(dir)).sort()).toEqual(['abc', 'def-123']);
        } finally {
            await rm(dir, { recursive: true, force: true });
        }
    });

    test('tolerates a missing data directory', async () => {
        expect(await listSessionIds(path.join(tmpdir(), 'bridge-missing-xyz-123'))).toEqual([]);
    });
});
