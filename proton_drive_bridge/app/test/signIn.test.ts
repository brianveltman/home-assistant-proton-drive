import { describe, expect, test } from 'bun:test';

import type { AccountInfo } from '../src/proton/account';
import type { AccountContext } from '../src/proton/accountContext';
import { SignInManager, type SignInHost, type SignInState } from '../src/proton/signIn';
import { ConsoleTelemetry } from '../src/logger';

const logger = new ConsoleTelemetry('error').getLogger('test');
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const SIGN_IN_URL = 'https://account.proton.me/sign-in';
const ACCOUNT: AccountInfo = { uid: 'u1', email: 'a@proton.me' };
const CANCELLED: SignInState = { status: 'error', code: 'cancelled', error: 'Sign-in cancelled' };

/** What happened to the sessions of a fake bridge, in order. */
interface Recorder {
    host: SignInHost;
    events: string[];
}

interface FakeSignIn {
    /** Stands in for the browser sign-in; `issueSession` marks the moment Proton hands over a session. */
    signIn: (onUrl: (url: string) => void, issueSession: () => void) => Promise<AccountInfo>;
    /** Stands in for writing the session file. */
    persist?: () => Promise<void>;
}

function fakeBridge(fake: FakeSignIn): Recorder {
    const events: string[] = [];
    const host: SignInHost = {
        createPendingContext: (sessionId) => {
            let loggedIn = false;
            const context = {
                sessionId,
                signIn: (onUrl: (url: string) => void) => fake.signIn(onUrl, () => void (loggedIn = true)),
                isLoggedIn: () => loggedIn,
                persistSession: async () => {
                    await fake.persist?.();
                    events.push('persisted');
                },
                signOutAndDelete: async () => {
                    loggedIn = false;
                    events.push('revoked');
                },
            };
            return Promise.resolve(context as unknown as AccountContext);
        },
        registerContext: () => void events.push('registered'),
        discardSession: () => {
            events.push('discarded');
            return Promise.resolve();
        },
    };
    return { host, events };
}

describe('SignInManager', () => {
    test('completes a sign-in: the session is written to disk, then registered', async () => {
        const { host, events } = fakeBridge({
            signIn: async (onUrl, issueSession) => {
                onUrl(SIGN_IN_URL);
                issueSession();
                return ACCOUNT;
            },
        });
        const manager = new SignInManager(host, logger);

        const { id, signInUrl } = await manager.start();
        expect(signInUrl).toBe(SIGN_IN_URL);
        await settle();

        expect(manager.getStatus(id)).toEqual({ status: 'done', sessionId: id, account: ACCOUNT });
        expect(events).toEqual(['persisted', 'registered']);
    });

    test('marks an error and discards the pending session when sign-in fails after the URL', async () => {
        const { host, events } = fakeBridge({
            signIn: async (onUrl) => {
                onUrl(SIGN_IN_URL);
                throw new Error('boom');
            },
        });
        const manager = new SignInManager(host, logger);

        const { id } = await manager.start();
        await settle();
        expect(manager.getStatus(id)).toEqual({ status: 'error', code: 'api_error', error: 'boom' });
        // No session was issued, so there is nothing to revoke.
        expect(events).toEqual(['discarded']);
    });

    test('revokes the session when sign-in fails after Proton issued it', async () => {
        const { host, events } = fakeBridge({
            signIn: async (onUrl, issueSession) => {
                onUrl(SIGN_IN_URL);
                issueSession();
                throw new Error('could not load the account');
            },
        });
        const manager = new SignInManager(host, logger);

        const { id } = await manager.start();
        await settle();
        expect(manager.getStatus(id)?.status).toBe('error');
        expect(events).toEqual(['revoked', 'discarded']);
    });

    test('rejects start when the attempt fails before producing a URL', async () => {
        const host: SignInHost = {
            createPendingContext: () => Promise.reject(new Error('no network')),
            registerContext: () => {},
            discardSession: () => Promise.resolve(),
        };
        const manager = new SignInManager(host, logger);
        await expect(manager.start()).rejects.toThrow('no network');
    });

    test('a sign-in cancelled while Proton completes it is revoked, never registered', async () => {
        // The cancel lands while the last poll of Proton is under way; that
        // poll then succeeds and hands over a session.
        const protonAnswers = Promise.withResolvers<void>();
        const { host, events } = fakeBridge({
            signIn: async (onUrl, issueSession) => {
                onUrl(SIGN_IN_URL);
                await protonAnswers.promise;
                issueSession();
                return ACCOUNT;
            },
        });
        const manager = new SignInManager(host, logger);
        const { id } = await manager.start();

        expect(manager.cancel(id)).toBe(true);
        expect(manager.getStatus(id)).toEqual(CANCELLED);

        protonAnswers.resolve();
        await settle();

        expect(manager.getStatus(id)).toEqual(CANCELLED);
        expect(events).not.toContain('registered');
        expect(events).not.toContain('persisted');
        // 'discarded' once by the cancel itself, once when the attempt ended.
        expect(events).toEqual(['discarded', 'revoked', 'discarded']);
    });

    test('a sign-in cancelled while its session is written to disk is revoked, never registered', async () => {
        const written = Promise.withResolvers<void>();
        const writing = Promise.withResolvers<void>();
        const { host, events } = fakeBridge({
            signIn: async (onUrl, issueSession) => {
                onUrl(SIGN_IN_URL);
                issueSession();
                return ACCOUNT;
            },
            persist: () => {
                writing.resolve();
                return written.promise;
            },
        });
        const manager = new SignInManager(host, logger);
        const { id } = await manager.start();
        await writing.promise;

        manager.cancel(id);
        written.resolve();
        await settle();

        expect(manager.getStatus(id)).toEqual(CANCELLED);
        expect(events).toEqual(['discarded', 'persisted', 'revoked', 'discarded']);
    });

    test('starting a new sign-in cancels the one before it', async () => {
        const protonAnswers = Promise.withResolvers<void>();
        let attempts = 0;
        const { host, events } = fakeBridge({
            signIn: async (onUrl, issueSession) => {
                const first = ++attempts === 1;
                onUrl(SIGN_IN_URL);
                if (first) {
                    await protonAnswers.promise;
                }
                issueSession();
                return ACCOUNT;
            },
        });
        const manager = new SignInManager(host, logger);
        const first = await manager.start();
        const second = await manager.start();
        protonAnswers.resolve();
        await settle();

        expect(manager.getStatus(first.id)?.status).toBe('error');
        expect(manager.getStatus(second.id)?.status).toBe('done');
        expect(events.filter((event) => event === 'registered')).toHaveLength(1);
        expect(events.filter((event) => event === 'revoked')).toHaveLength(1);
    });

    test('cancelling a finished sign-in leaves its session alone', async () => {
        const { host, events } = fakeBridge({
            signIn: async (onUrl, issueSession) => {
                onUrl(SIGN_IN_URL);
                issueSession();
                return ACCOUNT;
            },
        });
        const manager = new SignInManager(host, logger);
        const { id } = await manager.start();
        await settle();

        expect(manager.cancel(id)).toBe(true);
        await settle();
        expect(manager.getStatus(id)?.status).toBe('done');
        expect(events).toEqual(['persisted', 'registered']);
        expect(manager.cancel('unknown')).toBe(false);
    });
});
