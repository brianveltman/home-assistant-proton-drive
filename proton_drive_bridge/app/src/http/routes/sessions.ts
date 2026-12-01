import type { Logger } from '@protontech/drive-sdk';

import type { BridgeContext } from '../../proton/bridgeContext';
import { HttpError } from '../errors';
import { jsonResponse, noContent } from '../respond';
import type { Router } from '../router';
import { accountJson } from './system';

/**
 * Session routes. A session is created by signing in to Proton in the user's
 * browser (session fork). One or more Home Assistant backup agents can share a
 * session; it is deleted once the last agent using it is removed.
 */
export function registerSessionRoutes(router: Router, prefix: string, bridge: BridgeContext, logger: Logger): void {
    router.add('GET', `${prefix}/sessions`, () =>
        jsonResponse({
            sessions: bridge.listSessions().map((session) => ({
                session_id: session.sessionId,
                account: session.account ? accountJson(session.account) : null,
            })),
        }),
    );

    router.add('POST', `${prefix}/sessions/sign-in`, async () => {
        const { id, signInUrl, expiresInSeconds } = await bridge.signIn.start();
        return jsonResponse({ id, sign_in_url: signInUrl, expires_in: expiresInSeconds }, 201);
    });

    router.add('GET', `${prefix}/sessions/sign-in/:id`, ({ params }) => {
        const state = bridge.signIn.getStatus(params.id);
        if (!state) {
            throw new HttpError(404, 'not_found', 'Unknown sign-in attempt');
        }
        switch (state.status) {
            case 'pending':
                return jsonResponse({ status: 'pending', sign_in_url: state.signInUrl });
            case 'done':
                return jsonResponse({ status: 'done', session_id: state.sessionId, account: accountJson(state.account) });
            case 'error':
                return jsonResponse({ status: 'error', code: state.code, error: state.error });
        }
    });

    router.add('DELETE', `${prefix}/sessions/sign-in/:id`, ({ params }) => {
        if (!bridge.signIn.cancel(params.id)) {
            throw new HttpError(404, 'not_found', 'Unknown sign-in attempt');
        }
        return noContent();
    });

    router.add('GET', `${prefix}/sessions/:sessionId`, async ({ params, url }) => {
        const context = bridge.findContext(params.sessionId);
        if (!context) {
            // A session this bridge does not hold is not signed in. That is the
            // case after the app was restored from a backup (which holds no
            // session files) or reinstalled, and for a session that expired
            // before the last start.
            logger.warn(`Session ${params.sessionId} is not on this bridge and has to be signed in again`);
            return jsonResponse({ session_id: params.sessionId, signed_in: false, account: null });
        }
        const verify = url.searchParams.get('verify') === '1';
        try {
            const account = await context.accountInfo(verify);
            return jsonResponse({ session_id: params.sessionId, signed_in: true, account: accountJson(account) });
        } catch (error: unknown) {
            if (!context.isLoggedIn()) {
                logger.warn(`Session ${params.sessionId} is no longer valid`);
                return jsonResponse({ session_id: params.sessionId, signed_in: false, account: null });
            }
            throw error;
        }
    });

    router.add('DELETE', `${prefix}/sessions/:sessionId`, async ({ params }) => {
        await bridge.removeSession(params.sessionId);
        return noContent();
    });
}
