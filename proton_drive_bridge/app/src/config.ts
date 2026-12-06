import { readFile } from 'node:fs/promises';

/** Keep equal to `version` in package.json and in the app manifest (config.yaml); a test checks this. */
export const BRIDGE_VERSION = '0.2.0';

/** GitHub repository (`owner/name`) a build reports when its build arguments do not name one. */
const DEFAULT_BUILD_REPOSITORY = 'brianveltman/home-assistant-proton-drive';

/** Client ID used for the browser based login flow of third-party clients. */
export const PROTON_AUTH_CLIENT_ID = 'external-drive';

/** Service name used for Supervisor discovery; must match the integration domain. */
export const DISCOVERY_SERVICE = 'proton_drive';

export type LogLevelName = 'debug' | 'info' | 'warning' | 'error';

export interface BridgeConfig {
    /** Shared secret that Home Assistant must send as bearer token. */
    apiToken: string;
    host: string;
    port: number;
    /** Directory for persistent state (Proton session, client UID). */
    dataDir: string;
    logLevel: LogLevelName;
    /** Permanently delete backups instead of only moving them to trash. */
    permanentlyDelete: boolean;
    protonBaseUrl: string;
    protonAccountUrl: string;
    /** Value of the `x-pm-appversion` header; see `protonAppVersion`. */
    appVersion: string;
    /** Present when running as a Home Assistant add-on with `hassio_api: true`. */
    supervisorToken?: string;
    /** Host name announced to Home Assistant via Supervisor discovery. */
    discoveryHost?: string;
}

type AddonOptions = {
    api_token?: unknown;
    log_level?: unknown;
    permanently_delete?: unknown;
};

const LOG_LEVELS: LogLevelName[] = ['debug', 'info', 'warning', 'error'];

export class ConfigError extends Error {
    override name = 'ConfigError';
}

/**
 * Loads the configuration from the Home Assistant add-on options file
 * (`/data/options.json`) and environment variables. Environment variables
 * take precedence so the bridge can also run as a plain container.
 */
export async function loadConfig(
    env: NodeJS.ProcessEnv = process.env,
    optionsPath: string = env.BRIDGE_OPTIONS_FILE ?? '/data/options.json',
): Promise<BridgeConfig> {
    const options = await readOptions(optionsPath);

    const apiToken = firstString(env.BRIDGE_API_TOKEN, options.api_token)?.trim() ?? '';
    if (!apiToken) {
        throw new ConfigError(
            'No API token configured. Set the "api_token" add-on option or the BRIDGE_API_TOKEN environment variable.',
        );
    }

    const logLevel = parseLogLevel(firstString(env.BRIDGE_LOG_LEVEL, options.log_level) ?? 'info');
    const permanentlyDelete = parseBoolean(firstDefined(env.BRIDGE_PERMANENTLY_DELETE, options.permanently_delete), true);
    const port = parsePort(env.BRIDGE_PORT ?? '8099');
    const protonBaseUrl = stripProtocol(env.PROTON_DRIVE_BASE_URL || 'drive-api.proton.me');

    return {
        apiToken,
        host: env.BRIDGE_HOST || '0.0.0.0',
        port,
        dataDir: env.BRIDGE_DATA_DIR || '/data',
        logLevel,
        permanentlyDelete,
        protonBaseUrl,
        protonAccountUrl: stripProtocol(env.PROTON_ACCOUNT_URL || accountUrlFromBaseUrl(protonBaseUrl)),
        appVersion: protonAppVersion({
            repository: env.BRIDGE_BUILD_REPOSITORY || DEFAULT_BUILD_REPOSITORY,
            branch: env.BRIDGE_BUILD_BRANCH || undefined,
            commit: env.BRIDGE_BUILD_COMMIT || undefined,
        }),
        supervisorToken: env.SUPERVISOR_TOKEN || undefined,
        discoveryHost: env.BRIDGE_DISCOVERY_HOST || undefined,
    };
}

/** Where a build of the bridge comes from. The image gets it as build arguments (see the Dockerfile). */
interface BuildInfo {
    /** GitHub repository as `owner/name`. */
    repository: string;
    /** Branch the build was made from, when the build passes it. */
    branch?: string;
    /** Commit the build was made from, when the build passes it. */
    commit?: string;
}

/**
 * Value of the `x-pm-appversion` header. Proton requires third-party clients
 * to identify their build honestly as
 * `external-drive-{name}@{semver}-{channel}+{suffix}`, with a name of
 * lowercase letters and underscores and, optionally, a short commit hash as
 * the suffix. See https://github.com/ProtonDriveApps/sdk#operational-requirements
 *
 * The bridge sends `external-drive-{owner}_{repository}@{version}-{channel}+{commit}`.
 * The channel is `stable` for a build of the main branch and `beta` for any
 * other build, which includes a build that does not pass its branch. The
 * commit is left out when the build does not pass it.
 */
function protonAppVersion(build: BuildInfo): string {
    const parts = build.repository.split('/');
    if (parts.length !== 2 || parts.includes('')) {
        throw new ConfigError(`Invalid build repository "${build.repository}". Expected "owner/name".`);
    }
    const name = parts.map(appNamePart).join('_');
    const channel = build.branch?.replace(/^refs\/heads\//, '') === 'main' ? 'stable' : 'beta';
    const appVersion = `external-drive-${name}@${BRIDGE_VERSION}-${channel}`;
    if (build.commit === undefined) {
        return appVersion;
    }
    if (!/^[0-9a-f]{7,40}$/i.test(build.commit)) {
        throw new ConfigError(`Invalid build commit "${build.commit}". Expected a git commit hash.`);
    }
    return `${appVersion}+${build.commit.slice(0, 7).toLowerCase()}`;
}

/**
 * Proton asks for lowercase letters and underscores. GitHub names can also
 * hold capitals, hyphens and dots, so the part is lowercased and every
 * character other than a letter, digit or underscore becomes an underscore:
 * `home-assistant-proton-drive` becomes `home_assistant_proton_drive`.
 */
function appNamePart(part: string): string {
    return part.toLowerCase().replace(/[^a-z0-9_]/g, '_');
}

async function readOptions(path: string): Promise<AddonOptions> {
    try {
        const content = await readFile(path, 'utf8');
        const parsed: unknown = JSON.parse(content);
        if (parsed && typeof parsed === 'object') {
            return parsed as AddonOptions;
        }
        return {};
    } catch (error: unknown) {
        if (isErrno(error, 'ENOENT')) {
            return {};
        }
        throw new ConfigError(`Failed to read options file ${path}: ${describe(error)}`);
    }
}

function parseLogLevel(value: string): LogLevelName {
    const normalized = value.toLowerCase();
    if (normalized === 'warn') {
        return 'warning';
    }
    if ((LOG_LEVELS as string[]).includes(normalized)) {
        return normalized as LogLevelName;
    }
    throw new ConfigError(`Invalid log level "${value}". Expected one of: ${LOG_LEVELS.join(', ')}.`);
}

function parsePort(value: string): number {
    const port = Number.parseInt(value, 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new ConfigError(`Invalid port "${value}".`);
    }
    return port;
}

function parseBoolean(value: unknown, defaultValue: boolean): boolean {
    if (value === undefined || value === null || value === '') {
        return defaultValue;
    }
    if (typeof value === 'boolean') {
        return value;
    }
    const normalized = String(value).trim().toLowerCase();
    if (['1', 'true', 'yes', 'y', 'on'].includes(normalized)) {
        return true;
    }
    if (['0', 'false', 'no', 'n', 'off'].includes(normalized)) {
        return false;
    }
    throw new ConfigError(`Invalid boolean value "${String(value)}".`);
}

function firstString(...values: unknown[]): string | undefined {
    for (const value of values) {
        if (typeof value === 'string' && value !== '') {
            return value;
        }
    }
    return undefined;
}

function firstDefined(...values: unknown[]): unknown {
    for (const value of values) {
        if (value !== undefined && value !== null && value !== '') {
            return value;
        }
    }
    return undefined;
}

function stripProtocol(url: string): string {
    return url.replace(/^https?:\/\//, '').replace(/\/+$/, '');
}

/**
 * Derives the account URL from the API base URL by swapping the `drive-api`
 * host label for `account` (same logic as the official CLI).
 */
export function accountUrlFromBaseUrl(baseUrl: string): string {
    if (baseUrl.startsWith('drive-api.')) {
        return baseUrl.replace(/^drive-api\./, 'account.');
    }
    return 'account.proton.me';
}

export function isErrno(error: unknown, code: string): boolean {
    return typeof error === 'object' && error !== null && 'code' in error && (error as { code?: unknown }).code === code;
}

export function describe(error: unknown): string {
    if (error instanceof Error) {
        return error.message;
    }
    return String(error);
}
