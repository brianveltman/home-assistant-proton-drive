import type { Logger, MetricEvent, ProtonDriveTelemetry } from '@protontech/drive-sdk';

import type { LogLevelName } from './config';

const LEVEL_ORDER: Record<LogLevelName, number> = { debug: 0, info: 1, warning: 2, error: 3 };

/** JSON members of Proton API records and of the session file that hold credentials or key material. */
const SECRET_MEMBER =
    /"(PrivateKey|RecoverySecret|AccessToken|RefreshToken|Token|KeySalt|(?:User)?KeyPassword|Password)"\s*:\s*"(?:[^"\\]|\\.)*"/gi;
/** An armored OpenPGP block (private key, encrypted token, signature), also when it is cut off. */
const PGP_BLOCK = /-----BEGIN PGP [A-Z ]+-----[\s\S]*?(?:-----END PGP [A-Z ]+-----|$)/g;
/** The bridge's own API token, in the form `http/apiToken.ts` creates it. */
const API_TOKEN = /pdb_[0-9a-f]{64}/g;

/**
 * Removes credentials and key material from a log line.
 *
 * Modules the bridge does not control (the vendored account module, the Drive
 * SDK) log through this logger and may put a whole API record into a message.
 * The add-on log is read by more people, and kept for longer, than the session
 * file, so none of that may reach it.
 */
export function redactSecrets(line: string): string {
    return line
        .replace(SECRET_MEMBER, '"$1":"[redacted]"')
        .replace(PGP_BLOCK, '[redacted PGP block]')
        .replace(API_TOKEN, '[redacted API token]');
}

/**
 * Minimal telemetry implementation for the Proton Drive SDK: logs go to the
 * console (captured by the add-on log), metrics are logged at debug level and
 * never leave the machine.
 */
export class ConsoleTelemetry implements ProtonDriveTelemetry {
    constructor(private readonly level: LogLevelName) {}

    getLogger(name: string): Logger & { warn(msg: string, ...args: unknown[]): void } {
        return new ConsoleLogger(name, this.level);
    }

    recordMetric(event: MetricEvent): void {
        if (LEVEL_ORDER[this.level] > LEVEL_ORDER.debug) {
            return;
        }
        const { eventName, ...rest } = event;
        // Metric payloads may contain error objects; keep them readable.
        console.debug(redactSecrets(`${new Date().toISOString()} DEBUG [metric] ${eventName} ${safeJson(rest)}`));
    }
}

export class ConsoleLogger implements Logger {
    constructor(
        private readonly name: string,
        private readonly level: LogLevelName,
    ) {}

    debug(message: string, ...args: unknown[]): void {
        this.log('debug', message, args);
    }

    info(message: string, ...args: unknown[]): void {
        this.log('info', message, args);
    }

    warn(message: string, ...args: unknown[]): void {
        this.log('warning', message, args);
    }

    error(message: string, ...args: unknown[]): void {
        this.log('error', message, args);
    }

    private log(level: LogLevelName, message: string, args: unknown[]): void {
        if (LEVEL_ORDER[level] < LEVEL_ORDER[this.level]) {
            return;
        }
        const details = args.length ? ` ${args.map(formatArg).join(' ')}` : '';
        const line = redactSecrets(
            `${new Date().toISOString()} ${level.toUpperCase()} [${this.name}] ${message}${details}`,
        );
        switch (level) {
            case 'debug':
                console.debug(line);
                break;
            case 'info':
                console.info(line);
                break;
            case 'warning':
                console.warn(line);
                break;
            case 'error':
                console.error(line);
                break;
        }
    }
}

function formatArg(arg: unknown): string {
    if (arg instanceof Error) {
        const cause = arg.cause !== undefined ? ` (cause: ${formatArg(arg.cause)})` : '';
        return `${arg.name}: ${arg.message}${cause}`;
    }
    if (typeof arg === 'string') {
        return arg;
    }
    return safeJson(arg);
}

function safeJson(value: unknown): string {
    try {
        return JSON.stringify(value, (_key, item: unknown) => (item instanceof Error ? item.message : item)) ?? 'undefined';
    } catch {
        return String(value);
    }
}
