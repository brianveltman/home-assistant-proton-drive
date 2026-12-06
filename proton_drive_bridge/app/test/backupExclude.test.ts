import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { copyFile, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { BridgeConfig } from '../src/config';
import { createBridgeService } from '../src/http/service';
import { ConsoleTelemetry } from '../src/logger';
import { BridgeContext } from '../src/proton/bridgeContext';
import { SESSION_FILE, sessionFileName } from '../src/proton/credentials';

/**
 * Session files hold Proton credentials and must not end up in a Home
 * Assistant backup of the app. Supervisor leaves out of an app backup what
 * the app manifest lists under `backup_exclude`. These tests hold that list
 * against the files the bridge really writes, and run a bridge on what such a
 * backup restores.
 */

/** The app manifest, next to the `app` directory. */
const MANIFEST_PATH = path.join(import.meta.dir, '..', '..', 'config.yaml');
/** Everything else the bridge keeps in its data directory. It holds no credentials and is restored with the app. */
const BACKED_UP = ['client-uid.json'];

const API_TOKEN = 'test-api-token';
const KEY_PASSWORD = 'dummy-key-password';
const SESSION = { uid: 'dummy-session-uid', accessToken: 'dummy-access-token', refreshToken: 'dummy-refresh-token' };
const SECRETS = [KEY_PASSWORD, SESSION.accessToken, SESSION.refreshToken];

function bridgeConfig(dataDir: string): BridgeConfig {
    return {
        host: '127.0.0.1',
        port: 0,
        dataDir,
        logLevel: 'error',
        permanentlyDelete: true,
        protonBaseUrl: 'drive-api.proton.invalid',
        protonAccountUrl: 'account.proton.invalid',
        version: '0.0.0',
        appVersion: 'external-drive-test@0.0.0-alpha',
    };
}

async function backupExcludes(): Promise<string[]> {
    let manifest: string;
    try {
        manifest = await readFile(MANIFEST_PATH, 'utf8');
    } catch (error: unknown) {
        throw new Error(
            `Cannot read the app manifest ${MANIFEST_PATH}. Run the tests from a checkout of proton_drive_bridge, not of app alone.`,
            { cause: error },
        );
    }
    const { backup_exclude: patterns } = Bun.YAML.parse(manifest) as { backup_exclude?: unknown };
    if (!Array.isArray(patterns) || !patterns.every((pattern) => typeof pattern === 'string')) {
        throw new Error('The app manifest has no backup_exclude list');
    }
    return patterns;
}

/**
 * Supervisor tests every file against each pattern with Python's
 * `PurePath.match` on the full path of the file. For a pattern without a
 * slash that compares the file name alone, `*` standing for any run of
 * characters. Only such patterns are accepted here, so this cannot disagree
 * with Supervisor.
 */
function isExcluded(fileName: string, patterns: string[]): boolean {
    return patterns.some((pattern) => {
        if (!/^[\w.*-]+$/.test(pattern)) {
            throw new Error(`Unsupported backup_exclude pattern "${pattern}": use a file name with * wildcards only`);
        }
        const source = pattern
            .split('*')
            .map((literal) => literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
            .join('.*');
        return new RegExp(`^${source}$`).test(fileName);
    });
}

describe('app backups', () => {
    let dir: string;
    let restoredDir: string;
    const telemetry = new ConsoleTelemetry('error');

    beforeEach(async () => {
        dir = await mkdtemp(path.join(tmpdir(), 'bridge-backup-'));
        restoredDir = await mkdtemp(path.join(tmpdir(), 'bridge-restored-'));
    });

    afterEach(async () => {
        await rm(dir, { recursive: true, force: true });
        await rm(restoredDir, { recursive: true, force: true });
    });

    /** A bridge with one signed-in session, stored the way a completed sign-in stores it. */
    async function signedInBridge(): Promise<{ bridge: BridgeContext; sessionId: string }> {
        const bridge = await BridgeContext.create(bridgeConfig(dir), telemetry);
        const sessionId = crypto.randomUUID();
        const context = await bridge.createPendingContext(sessionId);
        await context.credentials.setUserKeyPassword(KEY_PASSWORD);
        await context.credentials.setSessionInfo(SESSION);
        await context.credentials.setAccountInfo({ uid: 'dummy-user', email: 'dummy@example.invalid' });
        await context.persistSession();
        bridge.registerContext(context);
        return { bridge, sessionId };
    }

    test('the manifest excludes every file that holds session credentials', async () => {
        const patterns = await backupExcludes();
        const sessionFile = sessionFileName(crypto.randomUUID());
        // A session, the temporary file it is written through, and the single
        // session file of pre-release builds.
        const names = [sessionFile, `${sessionFile}.tmp`, SESSION_FILE, `${SESSION_FILE}.tmp`];
        expect(names.filter((name) => !isExcluded(name, patterns))).toEqual([]);
    });

    test('the manifest keeps the state without credentials in backups', async () => {
        const patterns = await backupExcludes();
        // The app options are written to the data directory by Supervisor.
        expect([...BACKED_UP, 'options.json'].filter((name) => isExcluded(name, patterns))).toEqual([]);
    });

    test('nothing the bridge stores outside the excluded files holds credentials', async () => {
        const patterns = await backupExcludes();
        const { sessionId } = await signedInBridge();

        const stored = await readdir(dir);
        expect(stored).toContain(sessionFileName(sessionId));
        // A file that is new here has to be excluded in the manifest if it
        // holds credentials, and added to BACKED_UP if it does not.
        const backedUp = stored.filter((name) => !isExcluded(name, patterns)).sort();
        expect(backedUp).toEqual(BACKED_UP);
        for (const name of backedUp) {
            const content = await readFile(path.join(dir, name), 'utf8');
            expect(SECRETS.filter((secret) => content.includes(secret))).toEqual([]);
        }
    });

    test('an app restored from a backup starts without sessions and reports them as not signed in', async () => {
        const patterns = await backupExcludes();
        const { bridge, sessionId } = await signedInBridge();
        expect(bridge.listSessions().map((session) => session.sessionId)).toEqual([sessionId]);

        // What Supervisor puts back: the data directory without the excluded files.
        for (const name of await readdir(dir)) {
            if (!isExcluded(name, patterns)) {
                await copyFile(path.join(dir, name), path.join(restoredDir, name));
            }
        }
        const restored = await BridgeContext.create(bridgeConfig(restoredDir), telemetry);
        expect(restored.listSessions()).toEqual([]);
        // The installation is still recognised as the same client.
        expect(await readFile(path.join(restoredDir, 'client-uid.json'), 'utf8')).toBe(
            await readFile(path.join(dir, 'client-uid.json'), 'utf8'),
        );

        const service = createBridgeService({
            bridge: restored,
            apiToken: API_TOKEN,
            version: '0.0.0',
            logger: telemetry.getLogger('http'),
        });
        const send = (method: string, route: string) =>
            service.fetch(
                new Request(`http://bridge/api/v1${route}`, { method, headers: { authorization: `Bearer ${API_TOKEN}` } }),
            );

        // The integration asks to sign in again on either answer: "not signed
        // in" for the state of the session, and 401 from everything that needs it.
        const status = await send('GET', `/sessions/${sessionId}?verify=1`);
        expect(status.status).toBe(200);
        expect(await status.json()).toEqual({ session_id: sessionId, signed_in: false, account: null });

        const routes: [method: string, route: string][] = [
            ['DELETE', `/sessions/${sessionId}`],
            ['GET', `/sessions/${sessionId}/files?path=Backups`],
            ['POST', `/sessions/${sessionId}/files/folder?path=Backups`],
            ['PUT', `/sessions/${sessionId}/files?path=Backups&name=backup.tar`],
            ['GET', `/sessions/${sessionId}/files/content?path=Backups&name=backup.tar`],
            ['DELETE', `/sessions/${sessionId}/files?path=Backups&name=backup.tar`],
        ];
        for (const [method, route] of routes) {
            const response = await send(method, route);
            expect({ method, route, status: response.status, body: await response.json() }).toEqual({
                method,
                route,
                status: 401,
                body: {
                    error: {
                        code: 'unknown_session',
                        message: `The bridge holds no Proton session ${sessionId}; sign in again`,
                    },
                },
            });
        }
    });
});
