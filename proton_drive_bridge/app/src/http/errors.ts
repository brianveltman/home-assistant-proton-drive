import {
    AbortError,
    ConnectionError,
    DecryptionError,
    IntegrityError,
    NodeWithSameNameExistsValidationError,
    ProtonDriveError,
    RateLimitedError,
    ServerError,
    ValidationError,
} from '@protontech/drive-sdk';

import { BadRequestError, BridgeError, ConflictError, NotFoundError, NotLoggedInError } from '../errors';
import { SignInError, type SignInErrorCode } from '../proton/signInError';

export class HttpError extends Error {
    override name = 'HttpError';

    constructor(
        public readonly status: number,
        public readonly code: string,
        message: string,
    ) {
        super(message);
    }
}

export interface ErrorPayload {
    status: number;
    code: string;
    message: string;
}

const SIGN_IN_ERROR_STATUS: Record<SignInErrorCode, number> = {
    cancelled: 409,
    timeout: 408,
    rate_limited: 429,
    api_error: 502,
};

/** Maps any error thrown by the bridge or the SDK to an HTTP error payload. */
export function toErrorPayload(error: unknown): ErrorPayload {
    if (error instanceof HttpError) {
        return { status: error.status, code: error.code, message: error.message };
    }
    if (error instanceof SignInError) {
        return { status: SIGN_IN_ERROR_STATUS[error.code], code: error.code, message: error.message };
    }
    if (error instanceof NotLoggedInError) {
        return { status: 401, code: error.code, message: error.message };
    }
    if (error instanceof NotFoundError) {
        return { status: 404, code: error.code, message: error.message };
    }
    if (error instanceof ConflictError) {
        return { status: 409, code: error.code, message: error.message };
    }
    if (error instanceof BadRequestError) {
        return { status: 400, code: error.code, message: error.message };
    }
    if (error instanceof BridgeError) {
        return { status: 500, code: error.code, message: error.message };
    }
    if (error instanceof NodeWithSameNameExistsValidationError) {
        return { status: 409, code: 'name_conflict', message: error.message };
    }
    if (error instanceof ValidationError) {
        return { status: 400, code: 'proton_validation_error', message: error.message };
    }
    if (error instanceof RateLimitedError) {
        return { status: 429, code: 'rate_limited', message: error.message };
    }
    if (error instanceof ServerError) {
        if (error.statusCode === 401) {
            return { status: 401, code: 'not_logged_in', message: 'The Proton session is no longer valid' };
        }
        return { status: 502, code: 'proton_server_error', message: error.message };
    }
    if (error instanceof ConnectionError) {
        return { status: 503, code: 'proton_unreachable', message: error.message };
    }
    if (error instanceof AbortError) {
        return { status: 499, code: 'aborted', message: error.message };
    }
    if (error instanceof IntegrityError) {
        return { status: 500, code: 'integrity_error', message: error.message };
    }
    if (error instanceof DecryptionError) {
        return { status: 500, code: 'decryption_error', message: error.message };
    }
    if (error instanceof ProtonDriveError) {
        return { status: 502, code: 'proton_error', message: error.message };
    }
    if (error instanceof SyntaxError) {
        return { status: 400, code: 'invalid_json', message: error.message };
    }
    return {
        status: 500,
        code: 'internal_error',
        message: error instanceof Error ? error.message : String(error),
    };
}
