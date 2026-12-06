import type { AccountInfo } from '../../proton/account';
import { SDK_VERSION } from '../../proton/accountContext';
import type { StoredAccountInfo } from '../../proton/credentials';
import { jsonResponse } from '../respond';
import type { Router } from '../router';

/** `version` is the version of this build (`BridgeConfig.version`). */
export function healthResponse(version: string): Response {
    return jsonResponse({ status: 'ok', version, sdk_version: SDK_VERSION });
}

export function accountJson(account: StoredAccountInfo | AccountInfo): Record<string, unknown> {
    const extended = account as AccountInfo;
    return {
        uid: account.uid,
        email: account.email,
        name: account.name ?? null,
        ...(extended.usedSpace !== undefined ? { used_space: extended.usedSpace } : {}),
        ...(extended.maxSpace !== undefined ? { max_space: extended.maxSpace } : {}),
    };
}

export function registerSystemRoutes(router: Router, prefix: string, version: string): void {
    router.add('GET', `${prefix}/health`, () => healthResponse(version));
}
