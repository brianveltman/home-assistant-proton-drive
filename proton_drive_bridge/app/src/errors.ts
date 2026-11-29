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

    constructor(message = 'Not signed in to a Proton account') {
        super('not_logged_in', message);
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
