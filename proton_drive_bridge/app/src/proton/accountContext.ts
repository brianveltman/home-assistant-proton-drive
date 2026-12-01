import { CryptoProxy } from '@protontech/crypto';
import { computeKeyPassword, generateKeySalt, getRandomSrpVerifier, getSrp } from '@protontech/crypto/srp';
import {
    type CachedCryptoMaterial,
    FeatureFlags,
    type Logger,
    MemoryCache,
    OpenPGPCryptoWithCryptoProxy,
    ProtonDriveClient,
    VERSION as SDK_VERSION,
} from '@protontech/drive-sdk';

import { type AccountApi, type Addresses, ApiClient, type Auth, initAccount, type Srp } from 'proton-drive-sdk-account';

import { type BridgeConfig, PROTON_AUTH_CLIENT_ID } from '../config';
import { errorMessage, NotLoggedInError } from '../errors';
import type { ConsoleTelemetry } from '../logger';
import { type AccountInfo, AccountService } from './account';
import { DriveAccountAdapter } from './accountAdapter';
import { FileSessionCredentials, sessionFileName, type StoredAccountInfo } from './credentials';
import { createSdkRequirementsHook, createServerTimeHook } from './hooks';
import { DriveHttpClient } from './httpClient';

export { SDK_VERSION };

/**
 * One Proton session: credentials, account module and a Drive SDK client.
 * Several of these live side by side in the bridge, one per signed-in session
 * (keyed by a bridge-generated session id). Crypto is initialised once at the
 * bridge level before any context is created.
 */
export class AccountContext {
    private sdkInstance?: ProtonDriveClient;

    private constructor(
        readonly sessionId: string,
        readonly config: BridgeConfig,
        private readonly telemetry: ConsoleTelemetry,
        readonly logger: Logger,
        readonly credentials: FileSessionCredentials,
        readonly apiClient: ApiClient,
        readonly accountApi: AccountApi,
        readonly addresses: Addresses,
        readonly auth: Auth,
        readonly srp: Srp,
        readonly account: AccountService,
        private readonly clientUid: string,
    ) {}

    /**
     * `persist: false` creates the context for a session that is still being
     * signed in: nothing is written to disk until `persistSession()`.
     */
    static async create(
        sessionId: string,
        config: BridgeConfig,
        telemetry: ConsoleTelemetry,
        clientUid: string,
        options: { persist?: boolean } = {},
    ): Promise<AccountContext> {
        const logger = telemetry.getLogger(`session:${sessionId.slice(0, 8)}`);
        const credentials = new FileSessionCredentials(
            config.dataDir,
            telemetry.getLogger('session'),
            sessionFileName(sessionId),
            options,
        );
        await credentials.load();

        const apiClient = new ApiClient({
            baseUrl: config.protonBaseUrl,
            appVersion: config.appVersion,
            credentials,
            logger: telemetry.getLogger('api'),
            headers: { 'x-pm-drive-sdk-version': `js@${SDK_VERSION}` },
            afterResponseHooks: [createServerTimeHook(), createSdkRequirementsHook(SDK_VERSION, logger)],
        });

        const { auth, srp, addresses, accountApi } = await initAccount({
            authClientId: PROTON_AUTH_CLIENT_ID,
            apiClient,
            credentials,
            cryptoProxy: CryptoProxy,
            srpApi: { computeKeyPassword, generateKeySalt, getRandomSrpVerifier, getSrp },
            logger: telemetry.getLogger('account'),
            accountUrl: config.protonAccountUrl,
        });

        const account = new AccountService(accountApi, addresses, credentials, logger);
        return new AccountContext(
            sessionId,
            config,
            telemetry,
            logger,
            credentials,
            apiClient,
            accountApi,
            addresses,
            auth,
            srp,
            account,
            clientUid,
        );
    }

    isLoggedIn(): boolean {
        return this.credentials.isLoggedIn();
    }

    assertLoggedIn(): void {
        if (!this.isLoggedIn()) {
            throw new NotLoggedInError();
        }
    }

    cachedAccount(): StoredAccountInfo | undefined {
        return this.credentials.getAccountInfo();
    }

    /** The account identity; re-fetched from Proton when `verify` is set. */
    async accountInfo(verify = false): Promise<StoredAccountInfo | AccountInfo> {
        const cached = this.account.getCachedAccountInfo();
        if (!verify && cached) {
            return cached;
        }
        return this.account.loadAccountInfo();
    }

    /**
     * Runs the browser sign-in for this (empty) context and loads the account.
     *
     * Aborting `signal` only interrupts the wait between two polls of Proton, so
     * a poll that is under way can still hand over a session. The abort wins
     * then: this rejects with the abort reason while the context is logged in,
     * and it is up to the caller to revoke that session (`signOutAndDelete`).
     */
    async signIn(onSignInUrl: (url: string) => void, signal: AbortSignal): Promise<AccountInfo> {
        await this.auth.authViaWeb(onSignInUrl, signal);
        signal.throwIfAborted();
        const info = await this.account.loadAccountInfo();
        this.resetSdk();
        return info;
    }

    /** Writes the session to disk, for a context created with `persist: false`. */
    async persistSession(): Promise<void> {
        await this.credentials.enablePersistence();
    }

    get sdk(): ProtonDriveClient {
        this.assertLoggedIn();
        this.sdkInstance ??= this.createSdk();
        return this.sdkInstance;
    }

    resetSdk(): void {
        this.sdkInstance = undefined;
    }

    /** Revokes the Proton session and deletes the stored credentials. */
    async signOutAndDelete(): Promise<void> {
        if (this.credentials.uid && this.credentials.accessToken) {
            try {
                await this.apiClient.authenticatedRequest.delete(`${this.apiClient.baseUrlWithProtocol}/core/v4/auth`, {
                    retry: 0,
                });
            } catch (error: unknown) {
                this.logger.debug(`Failed to revoke Proton session on sign-out: ${errorMessage(error)}`);
            }
        }
        await this.credentials.signOut();
        this.resetSdk();
    }

    private createSdk(): ProtonDriveClient {
        this.logger.debug('Creating Proton Drive SDK client');
        return new ProtonDriveClient({
            httpClient: new DriveHttpClient(this.apiClient),
            entitiesCache: new MemoryCache<string>(),
            cryptoCache: new MemoryCache<CachedCryptoMaterial>(),
            account: new DriveAccountAdapter(this.addresses),
            openPGPCryptoModule: new OpenPGPCryptoWithCryptoProxy(CryptoProxy),
            srpModule: this.srp,
            config: { baseUrl: this.config.protonBaseUrl, clientUid: this.clientUid },
            telemetry: this.telemetry,
            featureFlagProvider: { isEnabled: async (flag) => flag === FeatureFlags.DriveSmallFileUpload },
        });
    }
}
