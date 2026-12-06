import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { accountUrlFromBaseUrl, BRIDGE_VERSION, loadConfig } from '../src/config';

/** major.minor.patch of the version in the source, which is a beta version on the beta branch. */
const RELEASE_IN_SOURCE = BRIDGE_VERSION.split('-')[0];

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
        // Without build arguments (an app Supervisor builds) the build has the
        // version in the source, and its commit is unknown.
        expect(config.version).toBe(BRIDGE_VERSION);
        expect(config.appVersion).toBe(`external-drive-brianveltman_home_assistant_proton_drive@${RELEASE_IN_SOURCE}-beta`);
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

    describe('build version and app version reported to Proton', () => {
        const COMMIT = '3f9c2e1d8b7a6f5e4d3c2b1a09f8e7d6c5b4a392';
        const build = async (env: NodeJS.ProcessEnv) => {
            const { version, appVersion } = await loadConfig(env, path.join(dir, 'missing.json'));
            return { version, appVersion };
        };

        test('a release is stable and names its short commit', async () => {
            expect(await build({ BRIDGE_BUILD_VERSION: '1.4.0', BRIDGE_BUILD_COMMIT: COMMIT })).toEqual({
                version: '1.4.0',
                appVersion: 'external-drive-brianveltman_home_assistant_proton_drive@1.4.0-stable+3f9c2e1',
            });
        });

        test('a beta reports its major.minor.patch to Proton, on the beta channel', async () => {
            expect(await build({ BRIDGE_BUILD_VERSION: '1.4.0-beta.12', BRIDGE_BUILD_COMMIT: COMMIT.slice(0, 9) })).toEqual({
                version: '1.4.0-beta.12',
                appVersion: 'external-drive-brianveltman_home_assistant_proton_drive@1.4.0-beta+3f9c2e1',
            });
        });

        test('a build without a version has the version in the source, on the beta channel', async () => {
            expect(await build({ BRIDGE_BUILD_VERSION: '', BRIDGE_BUILD_COMMIT: COMMIT })).toEqual({
                version: BRIDGE_VERSION,
                appVersion: `external-drive-brianveltman_home_assistant_proton_drive@${RELEASE_IN_SOURCE}-beta+3f9c2e1`,
            });
            expect((await build({ BRIDGE_BUILD_COMMIT: '' })).appVersion).toBe(
                `external-drive-brianveltman_home_assistant_proton_drive@${RELEASE_IN_SOURCE}-beta`,
            );
        });

        test('the GitHub owner and repository become a name of lowercase letters and underscores', async () => {
            expect((await build({ BRIDGE_BUILD_REPOSITORY: 'Jane Doe/My.Proton-Drive', BRIDGE_BUILD_VERSION: '1.4.0' })).appVersion).toBe(
                'external-drive-jane_doe_my_proton_drive@1.4.0-stable',
            );
        });

        test('rejects malformed build arguments', async () => {
            for (const version of ['1.4', 'v1.4.0', '1.4.0-rc.1', '1.4.0-beta', '1.4.0-beta.1+3f9c2e1']) {
                await expect(build({ BRIDGE_BUILD_VERSION: version })).rejects.toThrow('build version');
            }
            await expect(build({ BRIDGE_BUILD_COMMIT: 'HEAD' })).rejects.toThrow('build commit');
            await expect(build({ BRIDGE_BUILD_COMMIT: 'abc12' })).rejects.toThrow('build commit');
            await expect(build({ BRIDGE_BUILD_REPOSITORY: 'home-assistant-proton-drive' })).rejects.toThrow('build repository');
            await expect(build({ BRIDGE_BUILD_REPOSITORY: 'brianveltman/' })).rejects.toThrow('build repository');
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
        // A release version on main, a beta version on the beta branch.
        expect(BRIDGE_VERSION).toMatch(/^\d+\.\d+\.\d+(-beta\.\d+)?$/);
        expect({ packageVersion, manifestVersion }).toEqual({ packageVersion: BRIDGE_VERSION, manifestVersion: BRIDGE_VERSION });
    });
});

describe('accountUrlFromBaseUrl', () => {
    test('derives the account host', () => {
        expect(accountUrlFromBaseUrl('drive-api.proton.me')).toBe('account.proton.me');
        expect(accountUrlFromBaseUrl('example.org')).toBe('account.proton.me');
    });
});
