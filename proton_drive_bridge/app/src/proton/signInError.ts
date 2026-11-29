export type SignInErrorCode = 'cancelled' | 'timeout' | 'rate_limited' | 'api_error';

/** Failure of a browser based sign-in attempt. */
export class SignInError extends Error {
    override name = 'SignInError';

    constructor(
        public readonly code: SignInErrorCode,
        message: string,
        options?: ErrorOptions,
    ) {
        super(message, options);
    }
}
