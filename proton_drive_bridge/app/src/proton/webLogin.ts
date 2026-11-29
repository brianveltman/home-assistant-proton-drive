import type { Logger } from '@protontech/drive-sdk';

import { AccountApiError, type Auth } from 'proton-drive-sdk-account';

import { errorMessage } from '../errors';
import type { AccountInfo, AccountService } from './account';
import type { FileSessionCredentials } from './credentials';
import { SignInError, type SignInErrorCode } from './signInError';

/** Proton's sign-in code is valid for ten minutes (see account module). */
export const WEB_LOGIN_TIMEOUT_SECONDS = 10 * 60;
const RETENTION_MS = 30 * 60 * 1000;

export type WebLoginState =
    | { status: 'pending'; signInUrl: string }
    | { status: 'done'; account: AccountInfo }
    | { status: 'error'; code: SignInErrorCode; error: string };

interface WebLoginEntry {
    id: string;
    controller: AbortController;
    state: WebLoginState;
    startedAt: number;
}

export interface WebLoginDeps {
    auth: Auth;
    credentials: FileSessionCredentials;
    account: AccountService;
    logger: Logger;
    onLoggedIn?: () => Promise<void> | void;
}

/**
 * Browser based sign-in ("session fork"): the bridge asks Proton for a sign-in
 * code, the user completes the login on account.proton.me (handling 2FA,
 * passkeys, SSO...) and the bridge polls until the session is handed over.
 * Only one sign-in attempt is active at a time.
 */
export class WebLoginManager {
    private readonly entries = new Map<string, WebLoginEntry>();

    constructor(private readonly deps: WebLoginDeps) {}

    async start(): Promise<{ id: string; signInUrl: string; expiresInSeconds: number }> {
        this.cancelAll();
        this.prune();

        if (this.deps.credentials.isLoggedIn()) {
            this.deps.logger.info('Replacing existing Proton session');
            await this.deps.credentials.signOut();
        }

        const id = crypto.randomUUID();
        const controller = new AbortController();
        const entry: WebLoginEntry = { id, controller, state: { status: 'pending', signInUrl: '' }, startedAt: Date.now() };
        this.entries.set(id, entry);

        const started = Promise.withResolvers<string>();
        void this.run(entry, started);

        const signInUrl = await started.promise;
        return { id, signInUrl, expiresInSeconds: WEB_LOGIN_TIMEOUT_SECONDS };
    }

    getStatus(id: string): WebLoginState | undefined {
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
        }
        return true;
    }

    cancelAll(): void {
        for (const id of this.entries.keys()) {
            this.cancel(id);
        }
    }

    private async run(entry: WebLoginEntry, started: PromiseWithResolvers<string>): Promise<void> {
        const { auth, account, logger } = this.deps;
        try {
            await auth.authViaWeb((signInUrl) => {
                entry.state = { status: 'pending', signInUrl };
                started.resolve(signInUrl);
            }, entry.controller.signal);

            const info = await account.loadAccountInfo();
            entry.state = { status: 'done', account: info };
            await this.deps.onLoggedIn?.();
        } catch (error: unknown) {
            const mapped = toSignInError(error);
            if (entry.state.status === 'pending') {
                entry.state = { status: 'error', code: mapped.code, error: mapped.message };
            }
            if (mapped.code !== 'cancelled') {
                logger.warn(`Browser sign-in failed: ${mapped.message}`);
            }
            started.reject(mapped);
            // Never keep a half-initialised session around.
            if (this.deps.credentials.isLoggedIn() && entry.state.status === 'error') {
                await this.deps.credentials.signOut();
            }
        }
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
