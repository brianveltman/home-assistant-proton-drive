import { afterEach, beforeEach, describe, expect, type Mock, spyOn, test } from 'bun:test';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { serverTime, updateServerTime } from '@protontech/crypto';

import { ApiClient } from 'proton-drive-sdk-account';

import { ConsoleTelemetry } from '../src/logger';
import { FileSessionCredentials, SESSION_FILE } from '../src/proton/credentials';
import { createSdkRequirementsHook, createServerTimeHook } from '../src/proton/hooks';
import { DriveHttpClient } from '../src/proton/httpClient';

/**
 * The HTTP path the Drive SDK uses: the bridge's adapter on top of the
 * vendored API client (ky), with only `fetch` stubbed.
 */

const API = 'https://drive-api.proton.invalid';
const SDK_VERSION = '0.24.0';

interface SeenRequest {
    method: string;
    url: string;
    headers: Headers;
    body: string;
    signal: AbortSignal;
}

type Answer = (request: SeenRequest) => Response | Promise<Response>;

/** A server that never answers: like `fetch`, the request only ends when it is aborted. */
const neverAnswers: Answer = ({ signal }) =>
    new Promise<Response>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });

describe('DriveHttpClient', () => {
    let dir: string;
    let credentials: FileSessionCredentials;
    let http: DriveHttpClient;
    let requests: SeenRequest[];
    let answer: Answer;
    let fetchSpy: Mock<typeof fetch>;
    let warnings: string[];

    beforeEach(async () => {
        dir = await mkdtemp(path.join(tmpdir(), 'bridge-http-'));
        const telemetry = new ConsoleTelemetry('error');
        credentials = new FileSessionCredentials(dir, telemetry.getLogger('session'));
        await credentials.setUserKeyPassword('dummy-key-password');
        await credentials.setSessionInfo({ uid: 'uid-1', accessToken: 'access-1', refreshToken: 'refresh-1' });

        warnings = [];
        const logger = { ...telemetry.getLogger('api'), warn: (message: string) => void warnings.push(message) };
        const apiClient = new ApiClient({
            baseUrl: 'drive-api.proton.invalid',
            appVersion: 'external-drive-test@0.0.0-alpha',
            credentials,
            logger: { debug() {}, info() {}, warn() {}, error() {} },
            headers: { 'x-pm-drive-sdk-version': `js@${SDK_VERSION}` },
            afterResponseHooks: [createServerTimeHook(), createSdkRequirementsHook(SDK_VERSION, logger)],
        });
        http = new DriveHttpClient(apiClient);

        requests = [];
        answer = () => Response.json({ Code: 1000 });
        fetchSpy = spyOn(globalThis, 'fetch').mockImplementation((async (input: Request | URL | string, init?: RequestInit) => {
            const request = input instanceof Request ? input : new Request(input, init);
            const seen = {
                method: request.method,
                url: request.url,
                headers: request.headers,
                body: await request.clone().text(),
                signal: request.signal,
            };
            requests.push(seen);
            return answer(seen);
        }) as typeof fetch);
    });

    afterEach(async () => {
        fetchSpy.mockRestore();
        await rm(dir, { recursive: true, force: true });
    });

    const sdkRequest = (method: string, urlPath: string) => ({
        method,
        url: `${API}${urlPath}`,
        headers: new Headers({ 'x-sdk-header': 'from-the-sdk' }),
        timeoutMs: 5000,
    });

    test('sends a JSON request with the session and app headers and returns the response', async () => {
        answer = () => Response.json({ Code: 1000, Volume: { VolumeID: 'v1' } });

        const response = await http.fetchJson({ ...sdkRequest('POST', '/drive/v2/volumes'), json: { Name: 'x' } });

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ Code: 1000, Volume: { VolumeID: 'v1' } });
        expect(requests).toHaveLength(1);
        const [request] = requests;
        expect(request.method).toBe('POST');
        expect(request.url).toBe(`${API}/drive/v2/volumes`);
        expect(request.body).toBe('{"Name":"x"}');
        expect(request.headers.get('content-type')).toContain('application/json');
        expect(request.headers.get('authorization')).toBe('Bearer access-1');
        expect(request.headers.get('x-pm-uid')).toBe('uid-1');
        expect(request.headers.get('x-pm-appversion')).toBe('external-drive-test@0.0.0-alpha');
        expect(request.headers.get('x-pm-drive-sdk-version')).toBe(`js@${SDK_VERSION}`);
        expect(request.headers.get('x-sdk-header')).toBe('from-the-sdk');
    });

    test('hands error responses to the SDK as they are, without retrying them', async () => {
        // The SDK reads the status and the error body itself and has its own retry rules.
        for (const status of [422, 429, 500, 503]) {
            requests.length = 0;
            answer = () =>
                Response.json({ Code: 2501, Error: `failed with ${status}` }, { status, headers: { 'retry-after': '1' } });

            const response = await http.fetchJson(sdkRequest('GET', '/drive/v2/shares/my-files'));

            expect(response.status).toBe(status);
            expect(await response.json()).toEqual({ Code: 2501, Error: `failed with ${status}` });
            expect(requests).toHaveLength(1);
        }
    });

    test('sends and receives binary content', async () => {
        const block = new Uint8Array([1, 2, 3, 250, 251, 252]);
        answer = () => new Response(block, { status: 200 });

        const uploaded = await http.fetchBlob({ ...sdkRequest('POST', '/storage/blocks'), body: block });
        expect(uploaded.status).toBe(200);
        expect(Buffer.from(requests[0].body, 'utf8')).toEqual(Buffer.from(new TextDecoder().decode(block), 'utf8'));

        const downloaded = await http.fetchBlob(sdkRequest('GET', '/storage/blocks/abc'));
        expect(new Uint8Array(await downloaded.arrayBuffer())).toEqual(block);
    });

    test('fails with a TimeoutError when Proton does not answer in time', async () => {
        answer = neverAnswers;

        const error = await http.fetchJson({ ...sdkRequest('GET', '/drive/v2/slow'), timeoutMs: 20 }).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(Error);
        expect((error as Error).name).toBe('TimeoutError');
        expect(requests).toHaveLength(1);
    });

    test('stops when the SDK aborts the request', async () => {
        const controller = new AbortController();
        answer = neverAnswers;

        const pending = http.fetchJson({ ...sdkRequest('GET', '/drive/v2/slow'), signal: controller.signal });
        const outcome = pending.then(
            () => 'resolved',
            (error: unknown) => (error as Error).name,
        );
        await new Promise((resolve) => setTimeout(resolve, 5));
        controller.abort();

        expect(await outcome).toBe('AbortError');
    });

    test('refreshes an expired session and repeats the request with the new token', async () => {
        answer = (request) => {
            if (request.url.endsWith('/auth/v4/refresh')) {
                return Response.json({ Code: 1000, UID: 'uid-1', AccessToken: 'access-2', RefreshToken: 'refresh-2' });
            }
            return request.headers.get('authorization') === 'Bearer access-2'
                ? Response.json({ Code: 1000, ok: true })
                : Response.json({ Code: 401, Error: 'Invalid access token' }, { status: 401 });
        };

        const response = await http.fetchJson(sdkRequest('GET', '/drive/v2/shares/my-files'));

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ Code: 1000, ok: true });
        expect(requests.map((request) => `${request.method} ${new URL(request.url).pathname}`)).toEqual([
            'GET /drive/v2/shares/my-files',
            'POST /auth/v4/refresh',
            'GET /drive/v2/shares/my-files',
        ]);
        expect(JSON.parse(requests[1].body)).toEqual({
            ResponseType: 'token',
            GrantType: 'refresh_token',
            RefreshToken: 'refresh-1',
        });
        expect(requests[2].headers.get('authorization')).toBe('Bearer access-2');
        expect(requests[2].headers.get('x-sdk-header')).toBe('from-the-sdk');
        // The new tokens are kept for the next start.
        expect(credentials.accessToken).toBe('access-2');
        const stored = JSON.parse(await readFile(path.join(dir, SESSION_FILE), 'utf8'));
        expect(stored.session).toEqual({ uid: 'uid-1', accessToken: 'access-2', refreshToken: 'refresh-2' });
    });

    test('signs the session out when Proton rejects the refresh', async () => {
        answer = (request) =>
            request.url.endsWith('/auth/v4/refresh')
                ? Response.json({ Code: 10013, Error: 'Invalid refresh token' }, { status: 422 })
                : Response.json({ Code: 401, Error: 'Invalid access token' }, { status: 401 });

        const response = await http.fetchJson(sdkRequest('GET', '/drive/v2/shares/my-files'));

        expect(response.status).toBe(401);
        expect(credentials.isLoggedIn()).toBe(false);
        await expect(stat(path.join(dir, SESSION_FILE))).rejects.toThrow();
    });

    test('keeps the crypto clock in step with the server', async () => {
        const before = serverTime();
        try {
            const proton = new Date('2031-05-06T07:08:09.000Z');
            answer = () => Response.json({ Code: 1000 }, { headers: { 'x-pm-date': proton.toUTCString() } });

            await http.fetchJson(sdkRequest('GET', '/drive/v2/shares/my-files'));

            expect(serverTime().getTime()).toBeGreaterThanOrEqual(proton.getTime());
            expect(serverTime().getTime()).toBeLessThan(proton.getTime() + 60_000);
        } finally {
            updateServerTime(before);
        }
    });

    test('warns once when Proton requires a newer SDK', async () => {
        answer = () =>
            Response.json({ Code: 1000 }, { headers: { 'x-pm-drive-platform-requirements': 'required=99.0.0 suggested=99.1.0' } });

        await http.fetchJson(sdkRequest('GET', '/drive/v2/a'));
        await http.fetchJson(sdkRequest('GET', '/drive/v2/b'));

        expect(warnings).toEqual([
            `Proton requires Drive SDK 99.0.0 or newer (bridge uses ${SDK_VERSION}); update the bridge`,
        ]);
    });
});
