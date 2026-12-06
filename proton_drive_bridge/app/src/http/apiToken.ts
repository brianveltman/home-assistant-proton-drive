import { randomBytes } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { Logger } from '@protontech/drive-sdk';

import { type BridgeConfig, isErrno } from '../config';
import { errorMessage } from '../errors';
import { type FetchLike, saveAppOption } from '../supervisor/options';

/** File in the data directory that holds the token when the bridge runs without the Supervisor. */
export const API_TOKEN_FILE = 'api-token';

/** A token the bridge created: a fixed prefix and 256 random bits as hex. */
const GENERATED_TOKEN = /^pdb_[0-9a-f]{64}$/;

export function generateApiToken(): string {
    return `pdb_${randomBytes(32).toString('hex')}`;
}

/** Whether a value is a token the bridge created, as opposed to one someone typed in. */
export function isGeneratedApiToken(value: string): boolean {
    return GENERATED_TOKEN.test(value);
}

/**
 * Returns the API token clients must send. The bridge only uses a token it
 * created itself, so a weak token cannot be configured.
 *
 * As an app, the token is kept in the `api_token` option, where the
 * Configuration tab shows it, and Supervisor discovery passes it to Home
 * Assistant. An empty option, or a token the bridge did not create, gets a new
 * token; clearing the option is how a user replaces the token. Without the
 * Supervisor the token is kept in a file in the data directory.
 */
export async function ensureApiToken(
    config: Pick<BridgeConfig, 'configuredApiToken' | 'dataDir' | 'supervisorToken'>,
    logger: Logger,
    fetchImpl: FetchLike = fetch,
): Promise<string> {
    const configured = config.configuredApiToken;
    if (!config.supervisorToken) {
        const filePath = path.join(config.dataDir, API_TOKEN_FILE);
        if (configured) {
            logger.warn(`Ignoring the configured API token: the bridge creates its own and keeps it in ${filePath}`);
        }
        return tokenFromFile(filePath, logger);
    }

    if (configured && isGeneratedApiToken(configured)) {
        return configured;
    }
    if (configured) {
        logger.warn('The api_token option holds a token this app did not create; replacing it with a new one');
    }
    const token = generateApiToken();
    try {
        await saveAppOption(config.supervisorToken, 'api_token', token, fetchImpl);
        logger.info('Created a new API token and saved it in the app options');
    } catch (error: unknown) {
        logger.error(
            `Created a new API token but could not save it in the app options: ${errorMessage(error)}. ` +
                'Until it is saved, every start creates another token.',
        );
    }
    return token;
}

async function tokenFromFile(filePath: string, logger: Logger): Promise<string> {
    try {
        const stored = (await readFile(filePath, 'utf8')).trim();
        if (isGeneratedApiToken(stored)) {
            return stored;
        }
        logger.warn(`${filePath} does not hold a token the bridge created; replacing it with a new one`);
    } catch (error: unknown) {
        if (!isErrno(error, 'ENOENT')) {
            throw error;
        }
    }

    const token = generateApiToken();
    // A fresh temporary file, so the mode applies even after an interrupted write.
    const tmpPath = `${filePath}.tmp`;
    await rm(tmpPath, { force: true });
    await writeFile(tmpPath, `${token}\n`, { encoding: 'utf8', mode: 0o600 });
    await rename(tmpPath, filePath);
    logger.info(`Created a new API token in ${filePath}`);
    return token;
}
