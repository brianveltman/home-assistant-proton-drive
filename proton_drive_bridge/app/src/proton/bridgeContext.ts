import { unlink } from 'node:fs/promises';
import path from 'node:path';

import { CryptoProxy } from '@protontech/crypto';
import { Api as CryptoApi } from '@protontech/crypto/proxy/endpoint/api.ts';
import type { Logger } from '@protontech/drive-sdk';

import { type BridgeConfig, isErrno } from '../config';
import { FileStore } from '../drive/files';
import { UnknownSessionError } from '../errors';
import type { ConsoleTelemetry } from '../logger';
import { AccountContext } from './accountContext';
import { getOrCreateClientUid } from './clientUid';
import { listSessionIds, sessionFileName, type StoredAccountInfo } from './credentials';
import { SignInManager, type SignInHost } from './signIn';

let cryptoInitialised = false;

/**
 * The crypto library keeps its endpoint in module state; it must be
 * initialised exactly once per process before any key operation.
 */
function initCrypto(): void {
    if (cryptoInitialised) {
        return;
    }
    CryptoApi.init({});
    CryptoProxy.setEndpoint(new CryptoApi(), (endpoint) => endpoint.clearKeyStore());
    cryptoInitialised = true;
}

export interface SessionSummary {
    sessionId: string;
    account: StoredAccountInfo | undefined;
}

/**
 * Holds every signed-in Proton session, one `AccountContext` each, keyed by a
 * bridge-generated session id. A session can be shared by several Home Assistant
 * backup agents; the integration tracks that sharing and deletes the session
 * (via `DELETE /sessions/:id`) once the last agent using it is removed.
 */
export class BridgeContext implements SignInHost {
    private readonly contexts = new Map<string, AccountContext>();
    private readonly stores = new Map<string, FileStore>();
    readonly signIn: SignInManager;

    private constructor(
        readonly config: BridgeConfig,
        private readonly telemetry: ConsoleTelemetry,
        readonly logger: Logger,
        private readonly clientUid: string,
    ) {
        this.signIn = new SignInManager(this, telemetry.getLogger('signin'));
    }

    static async create(config: BridgeConfig, telemetry: ConsoleTelemetry): Promise<BridgeContext> {
        initCrypto();
        const logger = telemetry.getLogger('bridge');
        const clientUid = await getOrCreateClientUid(config.dataDir, logger);
        const bridge = new BridgeContext(config, telemetry, logger, clientUid);

        for (const sessionId of await listSessionIds(config.dataDir)) {
            try {
                const context = await AccountContext.create(sessionId, config, telemetry, clientUid);
                if (context.isLoggedIn()) {
                    bridge.contexts.set(sessionId, context);
                } else {
                    logger.warn(`Ignoring session ${sessionId}: no stored credentials`);
                }
            } catch (error: unknown) {
                logger.warn(`Failed to load session ${sessionId}: ${error instanceof Error ? error.message : error}`);
            }
        }
        logger.info(`Loaded ${bridge.contexts.size} Proton session(s)`);
        return bridge;
    }

    listSessions(): SessionSummary[] {
        return [...this.contexts.entries()].map(([sessionId, context]) => ({
            sessionId,
            account: context.cachedAccount(),
        }));
    }

    /** The session with this id, if the bridge holds it. */
    findContext(sessionId: string): AccountContext | undefined {
        return this.contexts.get(sessionId);
    }

    getContext(sessionId: string): AccountContext {
        const context = this.findContext(sessionId);
        if (!context) {
            throw new UnknownSessionError(sessionId);
        }
        return context;
    }

    getFileStore(sessionId: string): FileStore {
        const context = this.getContext(sessionId);
        let store = this.stores.get(sessionId);
        if (!store) {
            store = new FileStore(
                context,
                { permanentlyDelete: this.config.permanentlyDelete },
                this.telemetry.getLogger('files'),
            );
            this.stores.set(sessionId, store);
        }
        return store;
    }

    async removeSession(sessionId: string): Promise<void> {
        const context = this.getContext(sessionId);
        await context.signOutAndDelete();
        this.contexts.delete(sessionId);
        this.stores.delete(sessionId);
        await this.deleteSessionFiles(sessionId);
    }

    shutdown(): void {
        this.signIn.cancelAll();
    }

    // ---- SignInHost ----

    createPendingContext(sessionId: string): Promise<AccountContext> {
        // Kept in memory until the sign-in manager commits it, so a sign-in that
        // is cancelled or fails cannot leave a session file behind.
        return AccountContext.create(sessionId, this.config, this.telemetry, this.clientUid, { persist: false });
    }

    registerContext(context: AccountContext): void {
        this.contexts.set(context.sessionId, context);
        this.logger.info(`Registered Proton session ${context.sessionId}`);
    }

    async discardSession(sessionId: string): Promise<void> {
        this.contexts.delete(sessionId);
        this.stores.delete(sessionId);
        await this.deleteSessionFiles(sessionId);
    }

    private async deleteSessionFiles(sessionId: string): Promise<void> {
        const file = path.join(this.config.dataDir, sessionFileName(sessionId));
        for (const target of [file, `${file}.tmp`]) {
            try {
                await unlink(target);
            } catch (error: unknown) {
                if (!isErrno(error, 'ENOENT')) {
                    this.logger.debug(`Could not delete ${target}`);
                }
            }
        }
    }
}
