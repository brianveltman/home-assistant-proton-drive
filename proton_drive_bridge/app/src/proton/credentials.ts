import { mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { Logger } from '@protontech/drive-sdk';

import type { SessionCredentials, SessionInfo } from 'proton-drive-sdk-account';

import { isErrno } from '../config';

/*
 * Session file names. Every file that holds credentials has to start with
 * `proton-session`: the app manifest (`backup_exclude` in config.yaml) keeps
 * files with such a name out of Home Assistant backups.
 */
export const SESSION_FILE = 'proton-session.json';
export const SESSION_FILE_PREFIX = 'proton-session-';

/** File name holding one session, keyed by its bridge-generated session id. */
export function sessionFileName(sessionId: string): string {
    return `${SESSION_FILE_PREFIX}${sessionId}.json`;
}

/**
 * Returns the ids of all stored sessions in the data directory. Matches only
 * `proton-session-<id>.json`, so any legacy single-session `proton-session.json`
 * is ignored.
 */
export async function listSessionIds(dataDir: string): Promise<string[]> {
    let names: string[];
    try {
        names = await readdir(dataDir);
    } catch (error: unknown) {
        if (isErrno(error, 'ENOENT')) {
            return [];
        }
        throw error;
    }
    const ids: string[] = [];
    for (const name of names) {
        const match = /^proton-session-(.+)\.json$/.exec(name);
        if (match) {
            ids.push(match[1]);
        }
    }
    return ids;
}

export interface StoredAccountInfo {
    uid: string;
    email: string;
    name?: string;
}

interface StoredSession {
    version: 1;
    userKeyPassword: string;
    session: SessionInfo;
    telemetryEnabled?: boolean;
    account?: StoredAccountInfo;
}

/**
 * Session credentials persisted as a file in the add-on data directory.
 *
 * The file contains the session tokens and the password that unlocks the
 * user's keys, so it is written with mode 0600. There is no OS keychain in
 * the container, which is why the file store is used (the official CLI calls
 * this mode `unsafe_file`).
 *
 * A session that is still being signed in is created with `persist: false`:
 * it lives in memory only until `enablePersistence()` commits it, so a
 * sign-in that is cancelled or fails never leaves credentials on disk.
 */
export class FileSessionCredentials implements SessionCredentials {
    private userKeyPassword?: string;
    private sessionInfo?: SessionInfo;
    private telemetryEnabled?: boolean;
    private account?: StoredAccountInfo;

    private readonly callbacks = new Set<() => void>();
    private writeChain: Promise<void> = Promise.resolve();
    private persistent: boolean;

    readonly filePath: string;

    constructor(
        dataDir: string,
        private readonly logger: Logger,
        fileName: string = SESSION_FILE,
        options: { persist?: boolean } = {},
    ) {
        this.filePath = path.join(dataDir, fileName);
        this.persistent = options.persist ?? true;
    }

    on(_event: 'sessionInfoChanged', callback: () => void): void {
        this.callbacks.add(callback);
    }

    isLoggedIn(): boolean {
        return !!this.userKeyPassword && !!this.sessionInfo;
    }

    isTelemetryEnabled(): boolean {
        return false;
    }

    getUserKeyPassword(): string | undefined {
        return this.userKeyPassword;
    }

    getAccountInfo(): StoredAccountInfo | undefined {
        return this.account;
    }

    get uid(): string | undefined {
        return this.sessionInfo?.uid;
    }

    get accessToken(): string | undefined {
        return this.sessionInfo?.accessToken;
    }

    get refreshToken(): string | undefined {
        return this.sessionInfo?.refreshToken;
    }

    async load(): Promise<void> {
        let raw: string;
        try {
            raw = await readFile(this.filePath, 'utf8');
        } catch (error: unknown) {
            if (isErrno(error, 'ENOENT')) {
                this.logger.debug('No stored Proton session');
                return;
            }
            throw error;
        }

        const stored = parseStoredSession(raw);
        if (!stored) {
            this.logger.warn(`Ignoring invalid session file ${this.filePath}`);
            return;
        }

        this.userKeyPassword = stored.userKeyPassword;
        this.sessionInfo = stored.session;
        this.telemetryEnabled = stored.telemetryEnabled;
        this.account = stored.account;
        this.logger.info('Loaded stored Proton session');
        this.notify();
    }

    async setUserKeyPassword(userKeyPassword: string): Promise<void> {
        this.userKeyPassword = userKeyPassword;
        await this.persist();
        this.notify();
    }

    async setSessionInfo(info: SessionInfo): Promise<void> {
        this.sessionInfo = info;
        await this.persist();
        this.notify();
    }

    async setTelemetryEnabled(enabled: boolean): Promise<void> {
        this.telemetryEnabled = enabled;
        await this.persist();
    }

    async setAccountInfo(account: StoredAccountInfo): Promise<void> {
        this.account = account;
        await this.persist();
    }

    /** Starts keeping the session on disk, beginning with its current state. */
    async enablePersistence(): Promise<void> {
        this.persistent = true;
        await this.persist();
    }

    async signOut(): Promise<void> {
        this.logger.info('Clearing Proton session');
        this.userKeyPassword = undefined;
        this.sessionInfo = undefined;
        this.telemetryEnabled = undefined;
        this.account = undefined;
        await this.enqueueWrite(async () => {
            try {
                await unlink(this.filePath);
            } catch (error: unknown) {
                if (!isErrno(error, 'ENOENT')) {
                    throw error;
                }
            }
        });
        this.notify();
    }

    private async persist(): Promise<void> {
        if (!this.persistent || !this.userKeyPassword || !this.sessionInfo) {
            return;
        }
        const snapshot: StoredSession = {
            version: 1,
            userKeyPassword: this.userKeyPassword,
            session: this.sessionInfo,
            telemetryEnabled: this.telemetryEnabled,
            account: this.account,
        };
        await this.enqueueWrite(async () => {
            await mkdir(path.dirname(this.filePath), { recursive: true });
            const tmpPath = `${this.filePath}.tmp`;
            await writeFile(tmpPath, JSON.stringify(snapshot), { encoding: 'utf8', mode: 0o600 });
            await rename(tmpPath, this.filePath);
        });
    }

    private enqueueWrite(operation: () => Promise<void>): Promise<void> {
        const next = this.writeChain.then(operation, operation);
        this.writeChain = next.catch((error: unknown) => {
            this.logger.error('Failed to persist Proton session', error);
        });
        return next;
    }

    private notify(): void {
        for (const callback of this.callbacks) {
            callback();
        }
    }
}

export function parseStoredSession(raw: string): StoredSession | null {
    try {
        const parsed = JSON.parse(raw) as Partial<StoredSession> | null;
        if (
            !parsed ||
            typeof parsed !== 'object' ||
            typeof parsed.userKeyPassword !== 'string' ||
            !parsed.userKeyPassword ||
            typeof parsed.session?.uid !== 'string' ||
            typeof parsed.session?.accessToken !== 'string' ||
            (parsed.session.refreshToken !== undefined && typeof parsed.session.refreshToken !== 'string') ||
            (parsed.telemetryEnabled !== undefined && typeof parsed.telemetryEnabled !== 'boolean')
        ) {
            return null;
        }
        const account =
            parsed.account && typeof parsed.account.uid === 'string' && typeof parsed.account.email === 'string'
                ? {
                      uid: parsed.account.uid,
                      email: parsed.account.email,
                      ...(typeof parsed.account.name === 'string' ? { name: parsed.account.name } : {}),
                  }
                : undefined;
        return {
            version: 1,
            userKeyPassword: parsed.userKeyPassword,
            session: {
                uid: parsed.session.uid,
                accessToken: parsed.session.accessToken,
                ...(parsed.session.refreshToken !== undefined ? { refreshToken: parsed.session.refreshToken } : {}),
            },
            telemetryEnabled: parsed.telemetryEnabled,
            account,
        };
    } catch {
        return null;
    }
}
