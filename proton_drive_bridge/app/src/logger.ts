import type { Logger, MetricEvent, ProtonDriveTelemetry } from '@protontech/drive-sdk';

import type { LogLevelName } from './config';

const LEVEL_ORDER: Record<LogLevelName, number> = { debug: 0, info: 1, warning: 2, error: 3 };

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
        console.debug(`${new Date().toISOString()} DEBUG [metric] ${eventName} ${safeJson(rest)}`);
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
        const line = `${new Date().toISOString()} ${level.toUpperCase()} [${this.name}] ${message}${details}`;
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
