import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { accountUrlFromBaseUrl, BRIDGE_VERSION, loadConfig } from '../src/config';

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
        // Without build arguments (an app Supervisor builds) the branch and commit are unknown.
        expect(config.appVersion).toBe(`external-drive-brianveltman_home_assistant_proton_drive@${BRIDGE_VERSION}-beta`);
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

    describe('app version reported to Proton', () => {
        const COMMIT = '3f9c2e1d8b7a6f5e4d3c2b1a09f8e7d6c5b4a392';
        const appVersion = async (env: NodeJS.ProcessEnv) =>
            (await loadConfig({ BRIDGE_API_TOKEN: 't', ...env }, path.join(dir, 'missing.json'))).appVersion;

        test('a build of main is stable and names its short commit', async () => {
            const build = { BRIDGE_BUILD_REPOSITORY: 'brianveltman/home-assistant-proton-drive', BRIDGE_BUILD_COMMIT: COMMIT };
            const expected = `external-drive-brianveltman_home_assistant_proton_drive@${BRIDGE_VERSION}-stable+3f9c2e1`;
            expect(await appVersion({ ...build, BRIDGE_BUILD_BRANCH: 'main' })).toBe(expected);
            expect(await appVersion({ ...build, BRIDGE_BUILD_BRANCH: 'refs/heads/main' })).toBe(expected);
        });

        test('a build of any other branch is beta', async () => {
            expect(await appVersion({ BRIDGE_BUILD_BRANCH: 'fix/main', BRIDGE_BUILD_COMMIT: COMMIT.slice(0, 9) })).toBe(
                `external-drive-brianveltman_home_assistant_proton_drive@${BRIDGE_VERSION}-beta+3f9c2e1`,
            );
            expect(await appVersion({ BRIDGE_BUILD_BRANCH: '', BRIDGE_BUILD_COMMIT: '' })).toBe(
                `external-drive-brianveltman_home_assistant_proton_drive@${BRIDGE_VERSION}-beta`,
            );
        });

        test('the GitHub owner and repository become a name of lowercase letters and underscores', async () => {
            expect(await appVersion({ BRIDGE_BUILD_REPOSITORY: 'Jane Doe/My.Proton-Drive', BRIDGE_BUILD_BRANCH: 'main' })).toBe(
                `external-drive-jane_doe_my_proton_drive@${BRIDGE_VERSION}-stable`,
            );
        });

        test('rejects malformed build arguments', async () => {
            await expect(appVersion({ BRIDGE_BUILD_COMMIT: 'HEAD' })).rejects.toThrow('build commit');
            await expect(appVersion({ BRIDGE_BUILD_COMMIT: 'abc12' })).rejects.toThrow('build commit');
            await expect(appVersion({ BRIDGE_BUILD_REPOSITORY: 'home-assistant-proton-drive' })).rejects.toThrow('build repository');
            await expect(appVersion({ BRIDGE_BUILD_REPOSITORY: 'brianveltman/' })).rejects.toThrow('build repository');
        });
    });
});

describe('BRIDGE_VERSION', () => {
    test('is the version in package.json and in the app manifest', async () => {
        const appDir = path.join(import.meta.dir, '..');
        const { version: packageVersion } = JSON.parse(await readFile(path.join(appDir, 'package.json'), 'utf8')) as {
            version?: unknown;
        };
        const { version: manifestVersion } = Bun.YAML.parse(await readFile(path.join(appDir, '..', 'config.yaml'), 'utf8')) as {
            version?: unknown;
        };
        expect(BRIDGE_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
        expect({ packageVersion, manifestVersion }).toEqual({ packageVersion: BRIDGE_VERSION, manifestVersion: BRIDGE_VERSION });
    });
});

describe('accountUrlFromBaseUrl', () => {
    test('derives the account host', () => {
        expect(accountUrlFromBaseUrl('drive-api.proton.me')).toBe('account.proton.me');
        expect(accountUrlFromBaseUrl('example.org')).toBe('account.proton.me');
    });
});
