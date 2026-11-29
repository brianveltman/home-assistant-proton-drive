import type { Logger } from '@protontech/drive-sdk';

import type { DriveContext } from '../../proton/drive';
import { HttpError } from '../errors';
import { jsonResponse, noContent } from '../respond';
import type { Router } from '../router';
import { accountJson } from './system';

/**
 * Session routes. Signing in happens in the user's browser on Proton's own
 * site (session fork); the bridge only hands out the sign-in URL and reports
 * when Proton has handed over the session.
 */
export function registerSessionRoutes(router: Router, prefix: string, context: DriveContext, logger: Logger): void {
    router.add('GET', `${prefix}/session`, async ({ url }) => {
        if (!context.isLoggedIn()) {
            return jsonResponse({ signed_in: false, account: null });
        }
        const verify = url.searchParams.get('verify') === '1';
        let account = context.account.getCachedAccountInfo();
        if (verify || !account) {
            try {
                account = await context.account.loadAccountInfo();
            } catch (error: unknown) {
                if (!context.isLoggedIn()) {
                    // Refreshing the session failed; the API client cleared it.
                    logger.warn('The stored Proton session is no longer valid');
                    return jsonResponse({ signed_in: false, account: null });
                }
                throw error;
            }
        }
        return jsonResponse({ signed_in: true, account: accountJson(account) });
    });

    router.add('POST', `${prefix}/session/sign-in`, async () => {
        const { id, signInUrl, expiresInSeconds } = await context.webLogin.start();
        return jsonResponse({ id, sign_in_url: signInUrl, expires_in: expiresInSeconds }, 201);
    });

    router.add('GET', `${prefix}/session/sign-in/:id`, ({ params }) => {
        const state = context.webLogin.getStatus(params.id);
        if (!state) {
            throw new HttpError(404, 'not_found', 'Unknown sign-in attempt');
        }
        switch (state.status) {
            case 'pending':
                return jsonResponse({ status: 'pending', sign_in_url: state.signInUrl });
            case 'done':
                return jsonResponse({ status: 'done', account: accountJson(state.account) });
            case 'error':
                return jsonResponse({ status: 'error', code: state.code, error: state.error });
        }
    });

    router.add('DELETE', `${prefix}/session/sign-in/:id`, ({ params }) => {
        if (!context.webLogin.cancel(params.id)) {
            throw new HttpError(404, 'not_found', 'Unknown sign-in attempt');
        }
        return noContent();
    });

    router.add('DELETE', `${prefix}/session`, async () => {
        await context.logout();
        return noContent();
    });
}
