import type { AfterResponseHook } from 'ky';

import { updateServerTime } from '@protontech/crypto';
import type { Logger } from '@protontech/drive-sdk';

/**
 * Keeps the crypto library's notion of "now" in sync with the server. Keys
 * and signatures are dated with it; a device clock ahead of the server would
 * produce keys from the future that the API rejects.
 */
export function createServerTimeHook(): AfterResponseHook {
    return (_request, _options, response) => {
        const serverTime = parseDate(response.headers.get('x-pm-date')) ?? parseDate(response.headers.get('date'));
        if (serverTime) {
            updateServerTime(serverTime);
        }
    };
}

/**
 * Logs (once) when the API announces that a newer SDK is required or
 * suggested via the `x-pm-drive-platform-requirements` header, e.g.
 * `required=2.0.0 suggested=9.9.9`.
 */
export function createSdkRequirementsHook(sdkVersion: string, logger: Logger): AfterResponseHook {
    const seen = new Set<string>();

    return (_request, _options, response) => {
        const raw = response.headers.get('x-pm-drive-platform-requirements');
        if (!raw) {
            return;
        }
        const fields = new Map<string, string>();
        for (const token of raw.trim().split(/\s+/)) {
            const [key, value] = token.split('=');
            if (key && value) {
                fields.set(key.toLowerCase(), value);
            }
        }
        const required = fields.get('required');
        const suggested = fields.get('suggested');
        if (required && compareSemver(sdkVersion, required) < 0) {
            emitOnce(seen, logger, `Proton requires Drive SDK ${required} or newer (bridge uses ${sdkVersion}); update the bridge`);
        } else if (suggested && compareSemver(sdkVersion, suggested) < 0) {
            emitOnce(seen, logger, `Proton suggests Drive SDK ${suggested} or newer (bridge uses ${sdkVersion})`);
        }
    };
}

function emitOnce(seen: Set<string>, logger: Logger, message: string): void {
    if (seen.has(message)) {
        return;
    }
    seen.add(message);
    logger.warn(message);
}

function parseDate(value: string | null): Date | undefined {
    if (!value) {
        return undefined;
    }
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? undefined : date;
}

/** Returns a negative number when `a` is older than `b`; 0 when unparsable. */
export function compareSemver(a: string, b: string): number {
    const pa = parseSemver(a);
    const pb = parseSemver(b);
    if (!pa || !pb) {
        return 0;
    }
    for (let i = 0; i < 3; i++) {
        if (pa[i] !== pb[i]) {
            return pa[i] < pb[i] ? -1 : 1;
        }
    }
    return 0;
}

function parseSemver(value: string): [number, number, number] | null {
    const match = value.match(/(\d+)\.(\d+)\.(\d+)/);
    if (!match) {
        return null;
    }
    return [Number(match[1]), Number(match[2]), Number(match[3])];
}
