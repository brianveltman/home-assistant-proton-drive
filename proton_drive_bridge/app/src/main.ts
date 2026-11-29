import { mkdir } from 'node:fs/promises';

import { BRIDGE_VERSION, ConfigError, loadConfig } from './config';
import { BackupStore } from './drive/backups';
import { errorMessage } from './errors';
import { startServer } from './http/server';
import { createBridgeService } from './http/service';
import { ConsoleTelemetry } from './logger';
import { DriveContext, SDK_VERSION } from './proton/drive';
import { publishDiscovery } from './supervisor/discovery';

async function main(): Promise<void> {
    const config = await loadConfig();
    const telemetry = new ConsoleTelemetry(config.logLevel);
    const logger = telemetry.getLogger('main');

    logger.info(`Proton Drive bridge for Home Assistant ${BRIDGE_VERSION} (Proton Drive SDK js@${SDK_VERSION})`);
    logger.info('This is a third-party application not officially supported by Proton.');
    if (config.apiToken.length < 16) {
        logger.warn('The configured API token is short; use at least 16 random characters.');
    }

    await mkdir(config.dataDir, { recursive: true });
    const context = await DriveContext.create(config, telemetry);
    if (context.isLoggedIn()) {
        logger.info(`Proton session restored for ${context.account.getCachedAccountInfo()?.email ?? 'unknown account'}`);
    } else {
        logger.info('No Proton session yet; sign in through the Home Assistant integration');
    }

    const store = new BackupStore(context, { permanentlyDelete: config.permanentlyDelete }, telemetry.getLogger('backups'));
    const service = createBridgeService({ context, store, config, logger: telemetry.getLogger('http') });
    const server = startServer(service, { host: config.host, port: config.port, logger });

    publishDiscovery(config, logger).catch((error: unknown) => {
        logger.warn(`Supervisor discovery failed: ${errorMessage(error)}`);
    });

    const shutdown = (signal: string) => {
        logger.info(`Received ${signal}, shutting down`);
        context.webLogin.cancelAll();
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
