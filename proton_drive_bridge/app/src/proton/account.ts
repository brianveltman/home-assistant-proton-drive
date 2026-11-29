import type { Logger } from '@protontech/drive-sdk';

import type { AccountApi, Addresses } from 'proton-drive-sdk-account';

import type { FileSessionCredentials, StoredAccountInfo } from './credentials';

export interface AccountInfo extends StoredAccountInfo {
    usedSpace?: number;
    maxSpace?: number;
}

type UserRecord = {
    ID?: string;
    Name?: string | null;
    UsedSpace?: number;
    MaxSpace?: number;
    Keys?: { ID?: string; Primary?: number }[];
};

/**
 * Loads the signed-in account's identity. Resolving the primary address
 * decrypts the user and address keys, which doubles as validation that the
 * stored key password is correct.
 */
export class AccountService {
    constructor(
        private readonly accountApi: AccountApi,
        private readonly addresses: Addresses,
        private readonly credentials: FileSessionCredentials,
        private readonly logger: Logger,
    ) {}

    getCachedAccountInfo(): StoredAccountInfo | undefined {
        return this.credentials.getAccountInfo();
    }

    async getUser(): Promise<UserRecord> {
        const response = (await this.accountApi.users()) as { User?: UserRecord };
        if (!response.User?.ID) {
            throw new Error('Proton API returned no user record');
        }
        return response.User;
    }

    async loadAccountInfo(): Promise<AccountInfo> {
        const user = await this.getUser();
        const address = await this.addresses.getOwnPrimaryAddress();
        const info: AccountInfo = {
            uid: user.ID!,
            email: address.email,
            ...(user.Name ? { name: user.Name } : {}),
            ...(typeof user.UsedSpace === 'number' ? { usedSpace: user.UsedSpace } : {}),
            ...(typeof user.MaxSpace === 'number' ? { maxSpace: user.MaxSpace } : {}),
        };
        await this.credentials.setAccountInfo({ uid: info.uid, email: info.email, ...(info.name ? { name: info.name } : {}) });
        this.logger.info(`Signed in as ${info.email}`);
        return info;
    }
}
