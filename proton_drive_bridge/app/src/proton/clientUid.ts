import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { Logger } from '@protontech/drive-sdk';

import { isErrno } from '../config';
import { errorMessage } from '../errors';

const CLIENT_UID_FILE = 'client-uid.json';
const CLIENT_UID_PREFIX = 'ha-backup-bridge';

/**
 * Returns a persistent client UID for this installation. The SDK uses it to
 * recognise its own unfinished upload drafts.
 */
export async function getOrCreateClientUid(dataDir: string, logger: Logger): Promise<string> {
    const filePath = path.join(dataDir, CLIENT_UID_FILE);
    try {
        const parsed = JSON.parse(await readFile(filePath, 'utf8')) as { clientUid?: unknown };
        if (typeof parsed.clientUid === 'string' && parsed.clientUid.startsWith(`${CLIENT_UID_PREFIX}-`)) {
            return parsed.clientUid;
        }
        logger.warn(`Ignoring invalid client UID file ${filePath}`);
    } catch (error: unknown) {
        if (!isErrno(error, 'ENOENT')) {
            logger.warn(`Failed to read client UID file ${filePath}: ${errorMessage(error)}`);
        }
    }

    const clientUid = `${CLIENT_UID_PREFIX}-${crypto.randomUUID()}`;
    await mkdir(dataDir, { recursive: true });
    await writeFile(filePath, `${JSON.stringify({ clientUid }, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    logger.info(`Generated new client UID ${clientUid}`);
    return clientUid;
}
