import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { Logger } from '@protontech/drive-sdk';

import { API_TOKEN_FILE, ensureApiToken, generateApiToken, isGeneratedApiToken } from '../src/http/apiToken';

const SUPERVISOR_TOKEN = 'dummy-supervisor-token';

type LoggedMessage = { level: 'debug' | 'info' | 'warn' | 'error'; message: string };

function recordingLogger(): { logger: Logger; messages: LoggedMessage[] } {
    const messages: LoggedMessage[] = [];
    const record = (level: LoggedMessage['level']) => (message: string) => void messages.push({ level, message });
    const logger = { debug: record('debug'), info: record('info'), warn: record('warn'), error: record('error') };
    return { logger: logger as unknown as Logger, messages };
}

type SupervisorRequest = { method: string; url: string; authorization: string | null; body: unknown };

/** The two Supervisor endpoints the bridge uses, with the app options held in memory. */
function fakeSupervisor(options: Record<string, unknown>, failing?: 'read' | 'save') {
    const requests: SupervisorRequest[] = [];
    const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
        const method = init?.method ?? 'GET';
        const body: unknown = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
        requests.push({ method, url, authorization: new Headers(init?.headers).get('authorization'), body });
        if (method === 'GET' && url === 'http://supervisor/addons/self/info') {
            return failing === 'read'
                ? Response.json({ result: 'error', message: 'Supervisor is busy' }, { status: 503 })
                : Response.json({ result: 'ok', data: { slug: 'local_proton_drive_bridge', options } });
        }
        if (method === 'POST' && url === 'http://supervisor/addons/self/options') {
            if (failing === 'save') {
                return Response.json({ result: 'error', message: 'Supervisor is busy' }, { status: 503 });
            }
            options = (body as { options: Record<string, unknown> }).options;
            return Response.json({ result: 'ok', data: {} });
        }
        return Response.json({ result: 'error', message: 'Unknown endpoint' }, { status: 404 });
    };
    return { fetchImpl, requests, options: () => options };
}

describe('generateApiToken', () => {
    test('creates 256 random bits behind a prefix the bridge recognises', () => {
        const token = generateApiToken();
        expect(token).toMatch(/^pdb_[0-9a-f]{64}$/);
        expect(isGeneratedApiToken(token)).toBe(true);
        expect(generateApiToken()).not.toBe(token);
    });

    test('does not recognise tokens someone typed in', () => {
        const token = generateApiToken();
        for (const value of ['', 'correct-horse-battery-staple', `pdb_${'A'.repeat(64)}`, token.slice(0, -1), `${token}0`, ` ${token}`]) {
            expect(isGeneratedApiToken(value)).toBe(false);
        }
    });
});

describe('ensureApiToken as an app', () => {
    const appOptions = { api_token: '', log_level: 'debug', permanently_delete: false };
    const appConfig = (configuredApiToken?: string) => ({ configuredApiToken, dataDir: '/nonexistent', supervisorToken: SUPERVISOR_TOKEN });

    test('keeps a token it created', async () => {
        const token = generateApiToken();
        const supervisor = fakeSupervisor({ ...appOptions, api_token: token });
        const { logger, messages } = recordingLogger();

        expect(await ensureApiToken(appConfig(token), logger, supervisor.fetchImpl)).toBe(token);
        expect(supervisor.requests).toEqual([]);
        expect(messages).toEqual([]);
    });

    test('creates a token when the option is empty, and saves it without touching the other options', async () => {
        const supervisor = fakeSupervisor(appOptions);
        const { logger } = recordingLogger();

        const token = await ensureApiToken(appConfig(undefined), logger, supervisor.fetchImpl);

        expect(isGeneratedApiToken(token)).toBe(true);
        expect(supervisor.options()).toEqual({ ...appOptions, api_token: token });
        expect(supervisor.requests.map(({ method, url }) => `${method} ${url}`)).toEqual([
            'GET http://supervisor/addons/self/info',
            'POST http://supervisor/addons/self/options',
        ]);
        expect(supervisor.requests.every((request) => request.authorization === `Bearer ${SUPERVISOR_TOKEN}`)).toBe(true);
    });

    test('replaces a token someone typed in', async () => {
        const supervisor = fakeSupervisor({ ...appOptions, api_token: 'my-own-token' });
        const { logger, messages } = recordingLogger();

        const token = await ensureApiToken(appConfig('my-own-token'), logger, supervisor.fetchImpl);

        expect(isGeneratedApiToken(token)).toBe(true);
        expect(supervisor.options()).toEqual({ ...appOptions, api_token: token });
        expect(messages.filter((entry) => entry.level === 'warn')).toHaveLength(1);
    });

    test('still returns a new token when it cannot be saved', async () => {
        const supervisor = fakeSupervisor(appOptions, 'save');
        const { logger, messages } = recordingLogger();

        const token = await ensureApiToken(appConfig(undefined), logger, supervisor.fetchImpl);

        expect(isGeneratedApiToken(token)).toBe(true);
        expect(supervisor.options()).toEqual(appOptions);
        expect(messages.filter((entry) => entry.level === 'error').map((entry) => entry.message)).toEqual([
            expect.stringContaining('Supervisor is busy'),
        ]);
    });

    test('saves nothing when it cannot read the current options', async () => {
        const supervisor = fakeSupervisor(appOptions, 'read');
        const { logger, messages } = recordingLogger();

        const token = await ensureApiToken(appConfig(undefined), logger, supervisor.fetchImpl);

        expect(isGeneratedApiToken(token)).toBe(true);
        // Sending fewer options would reset the others, such as permanently_delete, to their defaults.
        expect(supervisor.requests.map(({ method }) => method)).toEqual(['GET']);
        expect(messages.filter((entry) => entry.level === 'error')).toHaveLength(1);
    });
});

describe('ensureApiToken without the Supervisor', () => {
    let dir: string;

    beforeEach(async () => {
        dir = await mkdtemp(path.join(tmpdir(), 'bridge-token-'));
    });

    afterEach(async () => {
        await rm(dir, { recursive: true, force: true });
    });

    test('creates the token file on the first start and reuses it after', async () => {
        const { logger } = recordingLogger();
        const filePath = path.join(dir, API_TOKEN_FILE);

        const token = await ensureApiToken({ dataDir: dir }, logger);

        expect(isGeneratedApiToken(token)).toBe(true);
        expect(await readFile(filePath, 'utf8')).toBe(`${token}\n`);
        expect((await stat(filePath)).mode & 0o777).toBe(0o600);
        expect(await ensureApiToken({ dataDir: dir }, logger)).toBe(token);
    });

    test('ignores a configured token', async () => {
        const { logger, messages } = recordingLogger();

        const token = await ensureApiToken({ configuredApiToken: 'from-env', dataDir: dir }, logger);

        expect(isGeneratedApiToken(token)).toBe(true);
        expect(messages.filter((entry) => entry.level === 'warn')).toHaveLength(1);
    });

    test('replaces a file that does not hold a token the bridge created', async () => {
        const filePath = path.join(dir, API_TOKEN_FILE);
        await writeFile(filePath, 'hand-written\n', { mode: 0o644 });
        const { logger } = recordingLogger();

        const token = await ensureApiToken({ dataDir: dir }, logger);

        expect(isGeneratedApiToken(token)).toBe(true);
        expect(await readFile(filePath, 'utf8')).toBe(`${token}\n`);
        expect((await stat(filePath)).mode & 0o777).toBe(0o600);
    });
});
