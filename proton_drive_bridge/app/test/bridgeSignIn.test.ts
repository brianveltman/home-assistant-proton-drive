import { afterEach, beforeEach, describe, expect, jest, type Mock, spyOn, test } from 'bun:test';
import { createCipheriv, randomBytes } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { CryptoProxy } from '@protontech/crypto';

import type { BridgeConfig } from '../src/config';
import { ConsoleTelemetry } from '../src/logger';
import { BridgeContext } from '../src/proton/bridgeContext';
import type { SignInState } from '../src/proton/signIn';

/**
 * Browser sign-in through the real bridge classes and the vendored account
 * module, with only Proton's HTTP API stubbed.
 */

/** The account module waits this long before its first poll, and again after every "not ready" answer. */
const FORK_POLL_INTERVAL_MS = 5000;
const KEY_PASSWORD = 'dummy-key-password';
const EMAIL = 'dummy@example.invalid';
const SESSION = { uid: 'dummy-session-uid', accessToken: 'dummy-access-token', refreshToken: 'dummy-refresh-token' };
const CANCELLED: SignInState = { status: 'error', code: 'cancelled', error: 'Sign-in cancelled' };

function bridgeConfig(dataDir: string): BridgeConfig {
    return {
        apiToken: 'test-api-token',
        host: '127.0.0.1',
        port: 0,
        dataDir,
        logLevel: 'error',
        permanentlyDelete: true,
        protonBaseUrl: 'drive-api.proton.invalid',
        protonAccountUrl: 'account.proton.invalid',
        appVersion: 'external-drive-test@0.0.0-alpha',
    };
}

let accountKey: Promise<string> | undefined;

/** A private key locked with the key password, the way Proton stores an account's keys. */
function dummyAccountKey(): Promise<string> {
    accountKey ??= (async () => {
        const privateKey = await CryptoProxy.generateKey({ userIDs: { name: 'Dummy', email: EMAIL } });
        return CryptoProxy.exportPrivateKey({ privateKey, passphrase: KEY_PASSWORD });
    })();
    return accountKey;
}

/** Encrypts the key password the way Proton's sign-in page does for the fork. */
function forkPayload(signInUrl: string): string {
    const fragment = decodeURIComponent(new URL(signInUrl).hash.replace('#payload=', ''));
    const key = Buffer.from(fragment.split(':')[2], 'base64');
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    cipher.setAAD(Buffer.from('fork', 'utf8'));
    const body = JSON.stringify({ keyPassword: KEY_PASSWORD });
    const ciphertext = Buffer.concat([cipher.update(body, 'utf8'), cipher.final()]);
    return Buffer.concat([nonce, ciphertext, cipher.getAuthTag()]).toString('base64');
}

interface SeenRequest {
    route: string;
    uid: string | null;
    authorization: string | null;
}

/** A stand-in for Proton's API that hands out one forked session once the user "approves". */
class FakeProton {
    readonly requests: SeenRequest[] = [];
    /** The account's key; without one the account cannot be loaded after signing in. */
    accountKey?: string;
    /** How many polls are answered with "not signed in yet" before one is kept open. */
    notReadyPolls = 0;
    /** Whether the bridge is waiting for the answer to a poll that is kept open until the user approves. */
    holdingPoll = false;
    private readonly approval = Promise.withResolvers<string>();
    private readonly hooks = new Map<string, () => void>();

    /** The user finishes signing in on Proton's page. */
    approve(signInUrl: string): void {
        this.approval.resolve(forkPayload(signInUrl));
    }

    /** Runs `hook` when a request for `route` (e.g. `GET /core/v4/users`) arrives. */
    on(route: string, hook: () => void): void {
        this.hooks.set(route, hook);
    }

    sent(route: string): SeenRequest[] {
        return this.requests.filter((request) => request.route === route);
    }

    readonly fetch = async (input: Request | URL | string, init?: RequestInit): Promise<Response> => {
        const request = input instanceof Request ? input : new Request(input, init);
        const route = `${request.method} ${new URL(request.url).pathname}`;
        this.requests.push({
            route,
            uid: request.headers.get('x-pm-uid'),
            authorization: request.headers.get('authorization'),
        });
        this.hooks.get(route)?.();
        const keys = this.accountKey ? [{ ID: 'dummy-key', Version: 3, PrivateKey: this.accountKey, Primary: 1, Active: 1 }] : [];
        switch (route) {
            case 'GET /auth/v4/sessions/forks':
                return Response.json({ Code: 1000, Selector: 'dummy-selector', UserCode: 'dummy-user-code' });
            case 'GET /auth/v4/sessions/forks/dummy-selector':
                if (this.sent(route).length <= this.notReadyPolls) {
                    return Response.json({ Code: 9100, Error: 'Fork not found or not ready' }, { status: 422 });
                }
                this.holdingPoll = true;
                return Response.json({
                    Code: 1000,
                    Payload: await this.approval.promise,
                    UID: SESSION.uid,
                    AccessToken: SESSION.accessToken,
                    RefreshToken: SESSION.refreshToken,
                });
            case 'GET /core/v4/settings':
                return Response.json({ Code: 1000, UserSettings: { Telemetry: 0 } });
            case 'GET /core/v4/users':
                return Response.json({ Code: 1000, User: { ID: 'dummy-user', Name: 'dummy', Keys: keys } });
            case 'GET /core/v4/addresses':
                return Response.json({
                    Code: 1000,
                    Addresses: this.accountKey ? [{ ID: 'dummy-address', Email: EMAIL, Keys: keys }] : [],
                });
            case 'DELETE /core/v4/auth':
                return Response.json({ Code: 1000 });
            default:
                return Response.json({ Code: 2501, Error: 'Not found' }, { status: 404 });
        }
    };
}

describe('browser sign-in on the bridge', () => {
    let dir: string;
    let bridge: BridgeContext;
    let proton: FakeProton;
    let fetchSpy: Mock<typeof fetch>;
    let consoleError: Mock<typeof console.error>;
    /** Every clean-up of an attempt's session; an attempt ends with one, or by being registered. */
    let discards: Promise<void>[];
    let registered: boolean;

    beforeEach(async () => {
        dir = await mkdtemp(path.join(tmpdir(), 'bridge-signin-'));
        proton = new FakeProton();
        fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(proton.fetch as typeof fetch);
        consoleError = spyOn(console, 'error').mockImplementation(() => {});

        bridge = await BridgeContext.create(bridgeConfig(dir), new ConsoleTelemetry('error'));
        discards = [];
        registered = false;
        const discardSession = bridge.discardSession.bind(bridge);
        bridge.discardSession = (sessionId) => {
            const discard = discardSession(sessionId);
            discards.push(discard);
            return discard;
        };
        const registerContext = bridge.registerContext.bind(bridge);
        bridge.registerContext = (context) => {
            registered = true;
            registerContext(context);
        };
    });

    afterEach(async () => {
        jest.useRealTimers();
        fetchSpy.mockRestore();
        consoleError.mockRestore();
        await rm(dir, { recursive: true, force: true });
    });

    const tick = () => new Promise((resolve) => setTimeout(resolve, 1));
    /** Lets pending work run while timers are faked (`setImmediate` is not). */
    const macrotask = () => new Promise((resolve) => setImmediate(resolve));

    /** Starts a sign-in and runs it until the bridge waits for Proton's answer to its poll. */
    async function signInUntilPolling() {
        jest.useFakeTimers();
        const attempt = await bridge.signIn.start();
        while (!proton.holdingPoll) {
            jest.advanceTimersByTime(FORK_POLL_INTERVAL_MS);
            await macrotask();
        }
        jest.useRealTimers();
        return attempt;
    }

    /** Waits until the attempt has been cleaned up `count` times (or, wrongly, was registered). */
    async function discarded(count: number): Promise<void> {
        while (!registered && discards.length < count) {
            await tick();
        }
        await Promise.all(discards);
    }

    const sessionFiles = async () => (await readdir(dir)).filter((name) => name.startsWith('proton-session'));
    const restartedBridge = () => BridgeContext.create(bridgeConfig(dir), new ConsoleTelemetry('error'));
    const revocation = { route: 'DELETE /core/v4/auth', uid: SESSION.uid, authorization: `Bearer ${SESSION.accessToken}` };

    test('a completed sign-in is registered and stored for the next start', async () => {
        proton.accountKey = await dummyAccountKey();
        const { id, signInUrl } = await signInUntilPolling();
        expect(await sessionFiles()).toEqual([]);

        proton.approve(signInUrl);
        while (bridge.signIn.getStatus(id)?.status === 'pending') {
            await tick();
        }

        const account = { uid: 'dummy-user', email: EMAIL, name: 'dummy' };
        expect(bridge.signIn.getStatus(id)).toEqual({ status: 'done', sessionId: id, account });
        expect(bridge.listSessions()).toEqual([{ sessionId: id, account }]);
        expect(proton.sent('DELETE /core/v4/auth')).toEqual([]);

        const file = path.join(dir, `proton-session-${id}.json`);
        expect(await sessionFiles()).toEqual([path.basename(file)]);
        expect((await stat(file)).mode & 0o777).toBe(0o600);
        expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({
            userKeyPassword: KEY_PASSWORD,
            session: SESSION,
            account,
        });
        expect((await restartedBridge()).listSessions()).toEqual([{ sessionId: id, account }]);
    });

    test('a sign-in keeps polling while Proton reports that the user has not signed in yet', async () => {
        proton.accountKey = await dummyAccountKey();
        proton.notReadyPolls = 2;
        const { id, signInUrl } = await signInUntilPolling();
        expect(bridge.signIn.getStatus(id)).toEqual({ status: 'pending', signInUrl });

        proton.approve(signInUrl);
        while (bridge.signIn.getStatus(id)?.status === 'pending') {
            await tick();
        }

        expect(bridge.signIn.getStatus(id)?.status).toBe('done');
        expect(proton.sent('GET /auth/v4/sessions/forks/dummy-selector')).toHaveLength(3);
        expect(bridge.listSessions()).toHaveLength(1);
    });

    test('a sign-in cancelled while Proton hands over the session leaves nothing behind', async () => {
        proton.accountKey = await dummyAccountKey();
        const { id, signInUrl } = await signInUntilPolling();

        // The user approves on Proton's page at the moment the sign-in is cancelled.
        expect(bridge.signIn.cancel(id)).toBe(true);
        proton.approve(signInUrl);
        await discarded(2);

        expect(bridge.signIn.getStatus(id)).toEqual(CANCELLED);
        expect(bridge.listSessions()).toEqual([]);
        expect(await sessionFiles()).toEqual([]);
        // The session Proton issued is revoked with its own credentials,
        // without loading the account with it first.
        expect(proton.sent('DELETE /core/v4/auth')).toEqual([revocation]);
        expect(proton.sent('GET /core/v4/users')).toEqual([]);
        expect((await restartedBridge()).listSessions()).toEqual([]);
    });

    test('a sign-in cancelled while its account is loaded leaves nothing behind', async () => {
        proton.accountKey = await dummyAccountKey();
        const { id, signInUrl } = await signInUntilPolling();

        proton.on('GET /core/v4/addresses', () => bridge.signIn.cancel(id));
        proton.approve(signInUrl);
        await discarded(2);

        expect(proton.sent('GET /core/v4/addresses')).toHaveLength(1);
        expect(bridge.signIn.getStatus(id)).toEqual(CANCELLED);
        expect(bridge.listSessions()).toEqual([]);
        expect(await sessionFiles()).toEqual([]);
        expect(proton.sent('DELETE /core/v4/auth')).toEqual([revocation]);
        expect((await restartedBridge()).listSessions()).toEqual([]);
    });

    test('a sign-in that fails after Proton issued the session revokes it', async () => {
        // No account key: the session is issued, but the account cannot be loaded with it.
        const { id, signInUrl } = await signInUntilPolling();

        proton.approve(signInUrl);
        await discarded(1);

        expect(bridge.signIn.getStatus(id)).toMatchObject({ status: 'error', code: 'api_error' });
        expect(bridge.listSessions()).toEqual([]);
        expect(await sessionFiles()).toEqual([]);
        expect(proton.sent('DELETE /core/v4/auth')).toEqual([revocation]);
    });

    test('the session of a pending sign-in is kept in memory until it is committed', async () => {
        const context = await bridge.createPendingContext('pending-session');
        await context.credentials.setUserKeyPassword(KEY_PASSWORD);
        await context.credentials.setSessionInfo(SESSION);
        expect(context.isLoggedIn()).toBe(true);
        expect(await sessionFiles()).toEqual([]);

        await context.persistSession();
        expect(await sessionFiles()).toEqual(['proton-session-pending-session.json']);
    });
});
