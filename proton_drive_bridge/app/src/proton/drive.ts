import { CryptoProxy } from '@protontech/crypto';
import { Api as CryptoApi } from '@protontech/crypto/proxy/endpoint/api.ts';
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

import {
    type AccountApi,
    type Addresses,
    ApiClient,
    type Auth,
    initAccount,
    type Srp,
} from 'proton-drive-sdk-account';

import { type BridgeConfig, PROTON_AUTH_CLIENT_ID } from '../config';
import { errorMessage, NotLoggedInError } from '../errors';
import type { ConsoleTelemetry } from '../logger';
import { AccountService } from './account';
import { DriveAccountAdapter } from './accountAdapter';
import { getOrCreateClientUid } from './clientUid';
import { FileSessionCredentials } from './credentials';
import { createSdkRequirementsHook, createServerTimeHook } from './hooks';
import { DriveHttpClient } from './httpClient';
import { WebLoginManager } from './webLogin';

export { SDK_VERSION };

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

/**
 * Wires the account module, crypto, caches and the Proton Drive SDK together
 * for one Proton session (the official CLI's `init.ts` is the reference).
 */
export class DriveContext {
    private sdkInstance?: ProtonDriveClient;

    private constructor(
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
        readonly webLogin: WebLoginManager,
        private readonly clientUid: string,
    ) {}

    static async create(config: BridgeConfig, telemetry: ConsoleTelemetry): Promise<DriveContext> {
        initCrypto();
        const logger = telemetry.getLogger('bridge');

        const credentials = new FileSessionCredentials(config.dataDir, telemetry.getLogger('session'));
        const apiClient = new ApiClient({
            baseUrl: config.protonBaseUrl,
            appVersion: config.appVersion,
            credentials,
            logger: telemetry.getLogger('api'),
            headers: {
                'x-pm-drive-sdk-version': `js@${SDK_VERSION}`,
            },
            afterResponseHooks: [createServerTimeHook(), createSdkRequirementsHook(SDK_VERSION, logger)],
        });

        const { auth, srp, addresses, accountApi } = await initAccount({
            authClientId: PROTON_AUTH_CLIENT_ID,
            apiClient,
            credentials,
            cryptoProxy: CryptoProxy,
            // Inject the SRP primitives so the account module shares the
            // crypto endpoint initialised above (see SrpApiInterface).
            srpApi: { computeKeyPassword, generateKeySalt, getRandomSrpVerifier, getSrp },
            logger: telemetry.getLogger('account'),
            accountUrl: config.protonAccountUrl,
        });

        const clientUid = await getOrCreateClientUid(config.dataDir, logger);
        const account = new AccountService(accountApi, addresses, credentials, logger);

        let context: DriveContext | undefined;
        const onLoggedIn = () => context?.resetSdk();
        const webLogin = new WebLoginManager({
            auth,
            credentials,
            account,
            logger: telemetry.getLogger('login'),
            onLoggedIn,
        });

        context = new DriveContext(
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
            webLogin,
            clientUid,
        );
        return context;
    }

    isLoggedIn(): boolean {
        return this.credentials.isLoggedIn();
    }

    assertLoggedIn(): void {
        if (!this.isLoggedIn()) {
            throw new NotLoggedInError();
        }
    }

    /** The Drive SDK client for the current session, created lazily. */
    get sdk(): ProtonDriveClient {
        this.assertLoggedIn();
        this.sdkInstance ??= this.createSdk();
        return this.sdkInstance;
    }

    /** Drops the SDK instance and its in-memory caches (after login/logout). */
    resetSdk(): void {
        this.sdkInstance = undefined;
    }

    async logout(): Promise<void> {
        this.webLogin.cancelAll();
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
            config: {
                baseUrl: this.config.protonBaseUrl,
                clientUid: this.clientUid,
            },
            telemetry: this.telemetry,
            featureFlagProvider: {
                isEnabled: async (flag) => flag === FeatureFlags.DriveSmallFileUpload,
            },
        });
    }
}
