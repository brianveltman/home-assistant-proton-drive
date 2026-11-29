import type { Logger } from '@protontech/drive-sdk';

import { AccountApiError } from 'proton-drive-sdk-account';

import type { BridgeConfig } from '../config';
import type { BackupStore } from '../drive/backups';
import type { DriveContext } from '../proton/drive';
import { createTokenGuard } from './access';
import { HttpError, toErrorPayload } from './errors';
import { errorResponse } from './respond';
import { Router } from './router';
import { registerBackupRoutes } from './routes/backups';
import { registerSessionRoutes } from './routes/session';
import { registerSystemRoutes } from './routes/system';

export const API_PREFIX = '/api/v1';

export interface BridgeServiceDeps {
    context: DriveContext;
    store: BackupStore;
    config: Pick<BridgeConfig, 'apiToken'>;
    logger: Logger;
}

export interface BridgeService {
    fetch(request: Request): Promise<Response>;
}

/**
 * Assembles the HTTP API used by the Home Assistant integration. Everything
 * except `/health` requires the configured API token.
 */
export function createBridgeService(deps: BridgeServiceDeps): BridgeService {
    const { context, store, logger } = deps;
    const router = new Router();
    registerSystemRoutes(router, API_PREFIX, context);
    registerSessionRoutes(router, API_PREFIX, context, logger);
    registerBackupRoutes(router, API_PREFIX, context, store);

    const isAuthorized = createTokenGuard(deps.config.apiToken);
    const publicPaths = new Set([`${API_PREFIX}/health`]);

    return {
        async fetch(request: Request): Promise<Response> {
            const url = new URL(request.url);
            const startedAt = Date.now();
            try {
                const match = router.match(request.method, url.pathname);
                if (match.kind === 'not_found') {
                    throw new HttpError(404, 'not_found', `No route for ${request.method} ${url.pathname}`);
                }
                if (match.kind === 'method_not_allowed') {
                    throw new HttpError(405, 'method_not_allowed', `${request.method} is not allowed for ${url.pathname}`);
                }
                if (!publicPaths.has(url.pathname) && !isAuthorized(request)) {
                    throw new HttpError(403, 'invalid_api_token', 'Missing or invalid API token');
                }
                const response = await match.handler({ request, url, params: match.params });
                logger.debug(`${request.method} ${url.pathname} -> ${response.status} (${Date.now() - startedAt} ms)`);
                return response;
            } catch (error: unknown) {
                const payload = toErrorPayload(error instanceof AccountApiError ? fromAccountApiError(error) : error);
                const summary = `${request.method} ${url.pathname} -> ${payload.status} ${payload.code}: ${payload.message}`;
                if (payload.status >= 500) {
                    logger.error(summary, error);
                } else {
                    logger.warn(summary);
                }
                return errorResponse(payload);
            }
        },
    };
}

function fromAccountApiError(error: AccountApiError): HttpError {
    if (error.httpCode === 401) {
        return new HttpError(401, 'not_logged_in', 'The Proton session is no longer valid');
    }
    if (error.httpCode === 429) {
        return new HttpError(429, 'rate_limited', error.message);
    }
    return new HttpError(502, 'proton_api_error', error.message);
}
