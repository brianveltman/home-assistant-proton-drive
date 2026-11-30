import { describe, expect, test } from 'bun:test';

import type { AccountInfo } from '../src/proton/account';
import type { AccountContext } from '../src/proton/accountContext';
import { SignInManager, type SignInHost } from '../src/proton/signIn';
import { ConsoleTelemetry } from '../src/logger';

const logger = new ConsoleTelemetry('error').getLogger('test');
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function fakeContext(
    sessionId: string,
    signIn: (onUrl: (url: string) => void) => Promise<AccountInfo>,
): AccountContext {
    return { sessionId, signIn: (onUrl: (url: string) => void) => signIn(onUrl) } as unknown as AccountContext;
}

describe('SignInManager', () => {
    test('completes a sign-in and registers the new session context', async () => {
        const registered: string[] = [];
        const discarded: string[] = [];
        const host: SignInHost = {
            createPendingContext: (id) =>
                Promise.resolve(
                    fakeContext(id, async (onUrl) => {
                        onUrl('https://account.proton.me/sign-in');
                        return { uid: 'u1', email: 'a@proton.me' };
                    }),
                ),
            registerContext: (context) => void registered.push(context.sessionId),
            discardSession: (id) => {
                discarded.push(id);
                return Promise.resolve();
            },
        };
        const manager = new SignInManager(host, logger);

        const { id, signInUrl } = await manager.start();
        expect(signInUrl).toBe('https://account.proton.me/sign-in');
        await settle();

        expect(manager.getStatus(id)).toEqual({
            status: 'done',
            sessionId: id,
            account: { uid: 'u1', email: 'a@proton.me' },
        });
        expect(registered).toEqual([id]);
        expect(discarded).toEqual([]);
    });

    test('marks an error and discards the pending session when sign-in fails after the URL', async () => {
        const discarded: string[] = [];
        const host: SignInHost = {
            createPendingContext: (id) =>
                Promise.resolve(
                    fakeContext(id, async (onUrl) => {
                        onUrl('https://account.proton.me/sign-in');
                        throw new Error('boom');
                    }),
                ),
            registerContext: () => {
                throw new Error('must not register a failed session');
            },
            discardSession: (id) => {
                discarded.push(id);
                return Promise.resolve();
            },
        };
        const manager = new SignInManager(host, logger);

        const { id } = await manager.start();
        await settle();
        expect(manager.getStatus(id)?.status).toBe('error');
        expect(discarded).toEqual([id]);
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
});
