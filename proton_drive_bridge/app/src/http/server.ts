import type { Logger } from '@protontech/drive-sdk';

import { errorResponse } from './respond';
import type { BridgeService } from './service';

/** Backups can be many gigabytes; effectively disable Bun's body size limit. */
const MAX_REQUEST_BODY_BYTES = 1024 * 1024 * 1024 * 1024;

export interface ServerOptions {
    host: string;
    port: number;
    logger: Logger;
}

export function startServer(service: BridgeService, options: ServerOptions) {
    const server = Bun.serve({
        hostname: options.host,
        port: options.port,
        // Uploads and downloads can stall for a while between chunks while
        // the SDK encrypts or fetches blocks; never drop them as idle.
        idleTimeout: 0,
        maxRequestBodySize: MAX_REQUEST_BODY_BYTES,
        fetch: (request) => service.fetch(request),
        error(error) {
            options.logger.error('Unhandled server error', error);
            return errorResponse({ status: 500, code: 'internal_error', message: 'Internal server error' });
        },
    });
    options.logger.info(`Listening on http://${server.hostname}:${server.port}`);
    return server;
}
