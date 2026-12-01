/**
 * Domain errors of the bridge. The HTTP layer maps them to status codes.
 */
export class BridgeError extends Error {
    override name = 'BridgeError';

    constructor(
        public readonly code: string,
        message: string,
        options?: ErrorOptions,
    ) {
        super(message, options);
    }
}

export class NotLoggedInError extends BridgeError {
    override name = 'NotLoggedInError';

    constructor(message = 'Not signed in to a Proton account', code = 'not_logged_in') {
        super(code, message);
    }
}

/**
 * The bridge holds no session with this id. To a client that is a session
 * that is not signed in, not a missing resource: it has to sign in again, as
 * it does when a session expired. Session files are not part of app backups,
 * so this is the state of every session after the app was restored from a
 * backup, and it is the same after the app was reinstalled.
 */
export class UnknownSessionError extends NotLoggedInError {
    override name = 'UnknownSessionError';

    constructor(sessionId: string) {
        super(`The bridge holds no Proton session ${sessionId}; sign in again`, 'unknown_session');
    }
}

export class NotFoundError extends BridgeError {
    override name = 'NotFoundError';

    constructor(message: string) {
        super('not_found', message);
    }
}

export class BadRequestError extends BridgeError {
    override name = 'BadRequestError';

    constructor(message: string, code = 'bad_request') {
        super(code, message);
    }
}

export class ConflictError extends BridgeError {
    override name = 'ConflictError';

    constructor(message: string) {
        super('conflict', message);
    }
}

export function errorMessage(error: unknown): string {
    if (error instanceof Error) {
        return error.message;
    }
    return String(error);
}
