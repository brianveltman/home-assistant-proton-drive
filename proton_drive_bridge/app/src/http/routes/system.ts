import { BRIDGE_VERSION } from '../../config';
import type { AccountInfo } from '../../proton/account';
import type { StoredAccountInfo } from '../../proton/credentials';
import { type DriveContext, SDK_VERSION } from '../../proton/drive';
import { jsonResponse } from '../respond';
import type { Router } from '../router';

export function healthResponse(): Response {
    return jsonResponse({ status: 'ok', version: BRIDGE_VERSION, sdk_version: SDK_VERSION });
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

export function registerSystemRoutes(router: Router, prefix: string, context: DriveContext): void {
    router.add('GET', `${prefix}/health`, () => healthResponse());

    router.add('GET', `${prefix}/account`, async () => {
        context.assertLoggedIn();
        const account = await context.account.loadAccountInfo();
        return jsonResponse({ account: accountJson(account) });
    });
}
