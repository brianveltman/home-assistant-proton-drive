import type { Logger } from '@protontech/drive-sdk';

import { AccountApiError } from 'proton-drive-sdk-account';

import { errorMessage } from '../errors';
import type { AccountInfo } from './account';
import type { AccountContext } from './accountContext';
import type { StoredAccountInfo } from './credentials';
import { SignInError, type SignInErrorCode } from './signInError';

/** Proton's sign-in code is valid for ten minutes (see account module). */
export const WEB_LOGIN_TIMEOUT_SECONDS = 10 * 60;
const RETENTION_MS = 30 * 60 * 1000;

export type SignInState =
    | { status: 'pending'; signInUrl: string }
    | { status: 'done'; sessionId: string; account: AccountInfo | StoredAccountInfo }
    | { status: 'error'; code: SignInErrorCode; error: string };

interface SignInEntry {
    sessionId: string;
    controller: AbortController;
    state: SignInState;
    startedAt: number;
}

/** What the sign-in manager needs from the bridge to place a finished session. */
export interface SignInHost {
    createPendingContext(sessionId: string): Promise<AccountContext>;
    registerContext(context: AccountContext): void;
    discardSession(sessionId: string): Promise<void>;
}

/**
 * Browser based sign-in that produces a new bridge session. Each attempt is
 * bound to a freshly generated session id. Its session exists in memory only
 * until the attempt succeeds: it is then written to disk and registered with
 * the bridge. An attempt that fails or is cancelled is never registered, and
 * a session Proton had already issued for it is revoked. Only one attempt
 * runs at a time.
 */
export class SignInManager {
    private readonly entries = new Map<string, SignInEntry>();

    constructor(
        private readonly host: SignInHost,
        private readonly logger: Logger,
    ) {}

    async start(): Promise<{ id: string; signInUrl: string; expiresInSeconds: number }> {
        this.cancelAll();
        this.prune();

        const sessionId = crypto.randomUUID();
        const controller = new AbortController();
        const entry: SignInEntry = {
            sessionId,
            controller,
            state: { status: 'pending', signInUrl: '' },
            startedAt: Date.now(),
        };
        this.entries.set(sessionId, entry);

        const started = Promise.withResolvers<string>();
        void this.run(entry, started);

        const signInUrl = await started.promise;
        return { id: sessionId, signInUrl, expiresInSeconds: WEB_LOGIN_TIMEOUT_SECONDS };
    }

    getStatus(id: string): SignInState | undefined {
        return this.entries.get(id)?.state;
    }

    cancel(id: string): boolean {
        const entry = this.entries.get(id);
        if (!entry) {
            return false;
        }
        if (entry.state.status === 'pending') {
            entry.controller.abort(new SignInError('cancelled', 'Sign-in cancelled'));
            entry.state = { status: 'error', code: 'cancelled', error: 'Sign-in cancelled' };
            void this.host.discardSession(entry.sessionId);
        }
        return true;
    }

    cancelAll(): void {
        for (const id of this.entries.keys()) {
            this.cancel(id);
        }
    }

    private async run(entry: SignInEntry, started: PromiseWithResolvers<string>): Promise<void> {
        const { signal } = entry.controller;
        let context: AccountContext | undefined;
        try {
            context = await this.host.createPendingContext(entry.sessionId);
            const account = await context.signIn((signInUrl) => {
                if (entry.state.status === 'pending') {
                    entry.state = { status: 'pending', signInUrl };
                }
                started.resolve(signInUrl);
            }, signal);
            // A cancel can arrive while Proton is completing the sign-in, or
            // while the session is written to disk. It wins either way: from
            // the last check to the registration below nothing is awaited.
            signal.throwIfAborted();
            await context.persistSession();
            signal.throwIfAborted();
            this.host.registerContext(context);
            entry.state = { status: 'done', sessionId: entry.sessionId, account };
        } catch (error: unknown) {
            // Once cancelled, whatever else went wrong no longer matters.
            const mapped = toSignInError(signal.aborted ? signal.reason : error);
            if (entry.state.status === 'pending') {
                entry.state = { status: 'error', code: mapped.code, error: mapped.message };
            }
            if (mapped.code !== 'cancelled') {
                this.logger.warn(`Browser sign-in failed: ${mapped.message}`);
            }
            started.reject(mapped);
            await this.abandon(entry.sessionId, context);
        }
    }

    /** Cleans up after an attempt that will not be registered. */
    private async abandon(sessionId: string, context: AccountContext | undefined): Promise<void> {
        if (context?.isLoggedIn()) {
            // Proton already issued the session. Nothing will ever use it, so
            // revoke it instead of leaving it signed in.
            try {
                await context.signOutAndDelete();
            } catch (error: unknown) {
                this.logger.warn(`Could not revoke the session of an abandoned sign-in: ${errorMessage(error)}`);
            }
        }
        await this.host.discardSession(sessionId);
    }

    private prune(): void {
        const now = Date.now();
        for (const [id, entry] of this.entries) {
            if (entry.state.status !== 'pending' && now - entry.startedAt > RETENTION_MS) {
                this.entries.delete(id);
            }
        }
    }
}

function toSignInError(error: unknown): SignInError {
    if (error instanceof SignInError) {
        return error;
    }
    if (error instanceof AccountApiError && error.httpCode === 429) {
        return new SignInError('rate_limited', 'Too many sign-in attempts, try again later', { cause: error });
    }
    const message = errorMessage(error);
    if (/timed out/i.test(message)) {
        return new SignInError('timeout', 'Sign-in timed out', { cause: error });
    }
    return new SignInError('api_error', message, { cause: error });
}
