import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { accountUrlFromBaseUrl, loadConfig } from '../src/config';

describe('loadConfig', () => {
    let dir: string;

    beforeEach(async () => {
        dir = await mkdtemp(path.join(tmpdir(), 'bridge-config-'));
    });

    afterEach(async () => {
        await rm(dir, { recursive: true, force: true });
    });

    test('reads add-on options and applies defaults', async () => {
        const optionsPath = path.join(dir, 'options.json');
        await writeFile(optionsPath, JSON.stringify({ api_token: 'secret-token', log_level: 'debug', permanently_delete: false }));
        const config = await loadConfig({}, optionsPath);
        expect(config.configuredApiToken).toBe('secret-token');
        expect(config.logLevel).toBe('debug');
        expect(config.permanentlyDelete).toBe(false);
        expect(config.port).toBe(8099);
        expect(config.dataDir).toBe('/data');
        expect(config.protonBaseUrl).toBe('drive-api.proton.me');
        expect(config.protonAccountUrl).toBe('account.proton.me');
        expect(config.appVersion.startsWith('external-drive-home_assistant_backup@')).toBe(true);
    });

    test('environment variables override options', async () => {
        const optionsPath = path.join(dir, 'options.json');
        await writeFile(optionsPath, JSON.stringify({ api_token: 'from-options' }));
        const config = await loadConfig(
            { BRIDGE_API_TOKEN: 'from-env', BRIDGE_PORT: '9000', BRIDGE_DATA_DIR: '/tmp/x', BRIDGE_LOG_LEVEL: 'WARN', SUPERVISOR_TOKEN: 'sup' },
            optionsPath,
        );
        expect(config.configuredApiToken).toBe('from-env');
        expect(config.port).toBe(9000);
        expect(config.dataDir).toBe('/tmp/x');
        expect(config.logLevel).toBe('warning');
        expect(config.supervisorToken).toBe('sup');
    });

    test('needs no API token; the bridge creates its own', async () => {
        const config = await loadConfig({}, path.join(dir, 'missing.json'));
        expect(config.configuredApiToken).toBeUndefined();
    });

    test('rejects invalid values', async () => {
        await expect(loadConfig({ BRIDGE_LOG_LEVEL: 'loud' }, path.join(dir, 'missing.json'))).rejects.toThrow('log level');
        await expect(loadConfig({ BRIDGE_PORT: '70000' }, path.join(dir, 'missing.json'))).rejects.toThrow('port');
    });
});

describe('accountUrlFromBaseUrl', () => {
    test('derives the account host', () => {
        expect(accountUrlFromBaseUrl('drive-api.proton.me')).toBe('account.proton.me');
        expect(accountUrlFromBaseUrl('example.org')).toBe('account.proton.me');
    });
});
