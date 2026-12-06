import { hostname } from 'node:os';

import type { Logger } from '@protontech/drive-sdk';

import { type BridgeConfig, DISCOVERY_SERVICE } from '../config';

const SUPERVISOR_DISCOVERY_URL = 'http://supervisor/discovery';

/**
 * Announces the bridge to Home Assistant through the Supervisor discovery
 * API, so the integration can be set up without typing the address and token.
 * The integration also copies a changed token into the entries it already
 * has, which is how a new API token reaches Home Assistant.
 * Only runs when started as an add-on (the Supervisor injects the token).
 */
export async function publishDiscovery(config: BridgeConfig, apiToken: string, logger: Logger): Promise<boolean> {
    if (!config.supervisorToken) {
        logger.debug('Not running under the Supervisor; skipping discovery');
        return false;
    }
    const host = config.discoveryHost ?? hostname();
    const payload = {
        service: DISCOVERY_SERVICE,
        config: {
            host,
            port: config.port,
            url: `http://${host}:${config.port}`,
            api_token: apiToken,
        },
    };

    const response = await fetch(SUPERVISOR_DISCOVERY_URL, {
        method: 'POST',
        headers: {
            authorization: `Bearer ${config.supervisorToken}`,
            'content-type': 'application/json',
        },
        body: JSON.stringify(payload),
    });
    if (!response.ok) {
        logger.warn(`Supervisor discovery failed: HTTP ${response.status} ${await response.text()}`);
        return false;
    }
    logger.info(`Announced bridge at http://${host}:${config.port} to Home Assistant`);
    return true;
}
