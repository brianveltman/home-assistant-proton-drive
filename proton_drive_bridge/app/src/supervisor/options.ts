/** The Supervisor API as seen from inside an app. */
const SUPERVISOR_URL = 'http://supervisor';
/** The bridge waits for these calls before it starts listening, so they must not hang. */
const SUPERVISOR_TIMEOUT_MS = 10_000;

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/**
 * Sets one option of this app through the Supervisor API, so the app's
 * Configuration tab shows it. The Supervisor replaces all options at once, so
 * the current ones are read first and sent back with the new value. Nothing
 * is saved when they cannot be read: sending fewer options would reset the
 * others to their defaults.
 */
export async function saveAppOption(
    supervisorToken: string,
    name: string,
    value: unknown,
    fetchImpl: FetchLike = fetch,
): Promise<void> {
    const info = await callSupervisor(fetchImpl, supervisorToken, 'GET', '/addons/self/info');
    if (!isRecord(info) || !isRecord(info.options)) {
        throw new Error('The Supervisor did not return the current app options');
    }
    await callSupervisor(fetchImpl, supervisorToken, 'POST', '/addons/self/options', {
        options: { ...info.options, [name]: value },
    });
}

async function callSupervisor(
    fetchImpl: FetchLike,
    supervisorToken: string,
    method: 'GET' | 'POST',
    endpoint: string,
    body?: unknown,
): Promise<unknown> {
    const response = await fetchImpl(`${SUPERVISOR_URL}${endpoint}`, {
        method,
        headers: {
            authorization: `Bearer ${supervisorToken}`,
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(SUPERVISOR_TIMEOUT_MS),
    });
    const payload: unknown = await response.json().catch(() => undefined);
    if (!response.ok || !isRecord(payload) || payload.result !== 'ok') {
        const reason = isRecord(payload) && typeof payload.message === 'string' ? `: ${payload.message}` : '';
        throw new Error(`Supervisor ${method} ${endpoint} failed with HTTP ${response.status}${reason}`);
    }
    return payload.data;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}
