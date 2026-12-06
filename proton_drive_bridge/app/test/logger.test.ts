import { afterEach, beforeEach, describe, expect, type Mock, spyOn, test } from 'bun:test';

import type { CryptoApiInterface } from '@protontech/crypto';
import { VERIFICATION_STATUS } from '@protontech/crypto/constants';

import { type AccountApi, Addresses, type Logger, type SessionCredentials } from 'proton-drive-sdk-account';

import { generateApiToken } from '../src/http/apiToken';
import { ConsoleLogger, ConsoleTelemetry, redactSecrets } from '../src/logger';

const KEY_PASSWORD = 'dummy-key-password';

/** A user key record as `GET /core/v4/users` returns it, with recognisable dummy secrets. */
function userKeyRecord(id: string, active: 0 | 1) {
    return {
        ID: id,
        Version: 3,
        PrivateKey: `-----BEGIN PGP PRIVATE KEY BLOCK-----\n\nARMOR-OF-${id}\n-----END PGP PRIVATE KEY BLOCK-----`,
        Fingerprint: `fingerprint-of-${id}`,
        Primary: active,
        Active: active,
        RecoverySecret: `RECOVERY-SECRET-OF-${id}==`,
        RecoverySecretSignature: `-----BEGIN PGP SIGNATURE-----\n\nSIGNATURE-OF-${id}\n-----END PGP SIGNATURE-----`,
    };
}

const ACTIVE_KEY = userKeyRecord('active-key', 1);
const INACTIVE_KEY = userKeyRecord('inactive-key', 0);

/** Everything that must never show up in a log line. */
const SECRETS = [
    'BEGIN PGP',
    'ARMOR-OF-',
    'RECOVERY-SECRET-OF-',
    'SIGNATURE-OF-',
    'ADDRESS-KEY-ARMOR',
    'ADDRESS-KEY-TOKEN',
    KEY_PASSWORD,
];

/**
 * The vendored key loader on top of stubs: the Proton API returns two user
 * keys and one address, and the crypto library fails to unlock every key
 * whose ID is listed in `lockedKeys`.
 */
function addressesWith(logger: Logger, lockedKeys: string[]): Addresses {
    const accountApi = {
        users: async () => ({ User: { ID: 'user-id', Keys: [ACTIVE_KEY, INACTIVE_KEY] } }),
        addresses: async () => ({
            Addresses: [
                {
                    ID: 'address-id',
                    Email: 'me@example.invalid',
                    Keys: [
                        {
                            ID: 'address-key',
                            PrivateKey: 'ADDRESS-KEY-ARMOR',
                            Token: 'ADDRESS-KEY-TOKEN',
                            Signature: 'ADDRESS-KEY-SIGNATURE',
                        },
                    ],
                },
            ],
        }),
    } as unknown as AccountApi;
    const credentials = {
        on() {},
        isLoggedIn: () => true,
        getUserKeyPassword: () => KEY_PASSWORD,
    } as unknown as SessionCredentials;
    const cryptoProxy = {
        importPrivateKey: async ({ armoredKey }: { armoredKey: string }) => {
            if (lockedKeys.some((id) => armoredKey.includes(`ARMOR-OF-${id}`))) {
                throw new Error('Error decrypting private key: Incorrect key passphrase');
            }
            return { armoredKey };
        },
        exportPublicKey: async () => new Uint8Array(),
        importPublicKey: async () => ({}),
        decryptMessage: async () => ({
            data: 'address-key-passphrase',
            verificationStatus: VERIFICATION_STATUS.SIGNED_AND_VALID,
        }),
    } as unknown as CryptoApiInterface;
    return new Addresses(accountApi, credentials, cryptoProxy, logger);
}

describe('redactSecrets', () => {
    test('removes armored OpenPGP blocks', () => {
        const line = 'key -----BEGIN PGP PRIVATE KEY BLOCK-----\nxyz\n-----END PGP PRIVATE KEY BLOCK----- end';
        expect(redactSecrets(line)).toBe('key [redacted PGP block] end');
    });

    test('removes an armored block that is cut off', () => {
        expect(redactSecrets('token -----BEGIN PGP MESSAGE-----\nwcBMA')).toBe('token [redacted PGP block]');
    });

    test('removes the API token the bridge created', () => {
        const token = generateApiToken();
        expect(redactSecrets(`Bearer ${token}`)).toBe('Bearer [redacted API token]');
        expect(redactSecrets(JSON.stringify({ api_token: token }))).toBe('{"api_token":"[redacted API token]"}');
    });

    test('removes credentials and key material from serialized records', () => {
        const record = JSON.stringify({
            ID: 'key-id',
            PrivateKey: '-----BEGIN PGP PRIVATE KEY BLOCK-----\nxyz\n-----END PGP PRIVATE KEY BLOCK-----',
            RecoverySecret: 'c2VjcmV0',
            RecoverySecretSignature: '-----BEGIN PGP SIGNATURE-----\nabc\n-----END PGP SIGNATURE-----',
            session: { uid: 'session-uid', accessToken: 'access', refreshToken: 'refresh' },
            userKeyPassword: 'a "quoted" password',
            Active: 1,
        });
        expect(JSON.parse(redactSecrets(record))).toEqual({
            ID: 'key-id',
            PrivateKey: '[redacted]',
            RecoverySecret: '[redacted]',
            RecoverySecretSignature: '[redacted PGP block]',
            session: { uid: 'session-uid', accessToken: '[redacted]', refreshToken: '[redacted]' },
            userKeyPassword: '[redacted]',
            Active: 1,
        });
    });

    test('leaves ordinary lines alone', () => {
        const line = '2026-12-01T10:00:00.000Z WARNING [http] GET /api/v1/x -> 403 invalid_api_token: Missing or invalid API token';
        expect(redactSecrets(line)).toBe(line);
    });
});

describe('logging of key material', () => {
    let consoleError: Mock<typeof console.error>;

    beforeEach(() => {
        consoleError = spyOn(console, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
        consoleError.mockRestore();
    });

    const logged = () => consoleError.mock.calls.map((call) => String(call[0]));

    // The account module is an unmodified copy of Proton's source. When it cannot
    // unlock a user key it logs the whole key record, so these tests run the real
    // module through the bridge's logger: that is where the record is cleaned.

    test('a user key that cannot be unlocked is logged without its key material', async () => {
        // An inactive key left by a password reset: locked with a key password the bridge never had.
        const addresses = addressesWith(new ConsoleLogger('account', 'error'), ['inactive-key']);
        const address = await addresses.getOwnPrimaryAddress();
        expect(address.email).toBe('me@example.invalid');

        const lines = logged();
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain('ERROR [account] Error importing user key');
        // Still enough to tell which key it was, and why it failed.
        expect(lines[0]).toContain('"ID":"inactive-key"');
        expect(lines[0]).toContain('"Active":0');
        expect(lines[0]).toContain('Incorrect key passphrase');
        for (const secret of SECRETS) {
            expect(lines[0]).not.toContain(secret);
        }
    });

    test('a stale key password does not put any key material into the log', async () => {
        const addresses = addressesWith(new ConsoleLogger('account', 'error'), ['active-key', 'inactive-key']);
        await expect(addresses.getOwnPrimaryAddress()).rejects.toThrow('Missing user primary keys');

        const lines = logged().join('\n');
        expect(lines).toContain('"ID":"active-key"');
        expect(lines).toContain('"ID":"inactive-key"');
        for (const secret of SECRETS) {
            expect(lines).not.toContain(secret);
        }
    });

    test('records passed as log arguments are redacted too', () => {
        new ConsoleLogger('api', 'error').error('Failed to refresh session', {
            UID: 'session-uid',
            AccessToken: 'access-token-value',
            RefreshToken: 'refresh-token-value',
        });
        const [line] = logged();
        expect(line).toContain('"UID":"session-uid"');
        expect(line).not.toContain('access-token-value');
        expect(line).not.toContain('refresh-token-value');
    });

    test('metrics are redacted as well', () => {
        const consoleDebug = spyOn(console, 'debug').mockImplementation(() => {});
        try {
            new ConsoleTelemetry('debug').recordMetric({
                eventName: 'apiRetrySucceeded',
                detail: { Token: 'metric-token-value' },
            } as never);
            expect(String(consoleDebug.mock.calls[0]?.[0])).not.toContain('metric-token-value');
        } finally {
            consoleDebug.mockRestore();
        }
    });
});
