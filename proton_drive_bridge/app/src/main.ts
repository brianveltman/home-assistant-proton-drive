import { mkdir } from 'node:fs/promises';

import { ConfigError, loadConfig } from './config';
import { errorMessage } from './errors';
import { ensureApiToken } from './http/apiToken';
import { startServer } from './http/server';
import { createBridgeService } from './http/service';
import { ConsoleTelemetry } from './logger';
import { SDK_VERSION } from './proton/accountContext';
import { BridgeContext } from './proton/bridgeContext';
import { publishDiscovery } from './supervisor/discovery';

async function main(): Promise<void> {
    const config = await loadConfig();
    const telemetry = new ConsoleTelemetry(config.logLevel);
    const logger = telemetry.getLogger('main');

    logger.info(`Proton Drive bridge for Home Assistant ${config.version} (Proton Drive SDK js@${SDK_VERSION})`);
    logger.info(`App version reported to Proton: ${config.appVersion}`);
    logger.info('This is a third-party application not officially supported by Proton.');

    await mkdir(config.dataDir, { recursive: true });
    const apiToken = await ensureApiToken(config, logger);
    const bridge = await BridgeContext.create(config, telemetry);
    const sessionCount = bridge.listSessions().length;
    logger.info(
        sessionCount > 0
            ? `Restored ${sessionCount} Proton session(s)`
            : 'No Proton sessions yet; sign in through the Home Assistant integration',
    );

    const service = createBridgeService({ bridge, apiToken, version: config.version, logger: telemetry.getLogger('http') });
    const server = startServer(service, { host: config.host, port: config.port, logger });

    publishDiscovery(config, apiToken, logger).catch((error: unknown) => {
        logger.warn(`Supervisor discovery failed: ${errorMessage(error)}`);
    });

    const shutdown = (signal: string) => {
        logger.info(`Received ${signal}, shutting down`);
        bridge.shutdown();
        void server.stop();
        setTimeout(() => process.exit(0), 5000).unref();
    };
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
}

main().catch((error: unknown) => {
    if (error instanceof ConfigError) {
        console.error(`Configuration error: ${error.message}`);
    } else {
        console.error('Fatal error during startup', error);
    }
    process.exit(1);
});
