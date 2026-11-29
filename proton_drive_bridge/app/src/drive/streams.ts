const DEFAULT_HIGH_WATER_MARK_BYTES = 8 * 1024 * 1024;

export interface DownloadPipe {
    /** Hand this to the HTTP response. */
    readable: ReadableStream<Uint8Array>;
    /** Hand this to the SDK's `downloadToStream`. */
    writable: WritableStream<Uint8Array>;
    /** Resolves when the first chunk arrived or the pipe finished (even with an error). */
    started: Promise<void>;
    finish(): void;
    fail(error: unknown): void;
}

/**
 * Connects the SDK downloader (a WritableStream producer) to an HTTP response
 * (a ReadableStream consumer) with byte based backpressure, so a slow client
 * does not make the bridge buffer a whole backup in memory.
 *
 * The SDK never closes or aborts the writable side itself; the owner must
 * call `finish()` or `fail()` once the download controller settles.
 */
export function createDownloadPipe(options?: {
    highWaterMarkBytes?: number;
    onCancel?: (reason: unknown) => void;
}): DownloadPipe {
    const highWaterMark = options?.highWaterMarkBytes ?? DEFAULT_HIGH_WATER_MARK_BYTES;
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    let waiting: (() => void) | undefined;
    let settled = false;
    let cancelled = false;
    const started = Promise.withResolvers<void>();

    const wake = () => {
        const resolve = waiting;
        waiting = undefined;
        resolve?.();
    };

    const readable = new ReadableStream<Uint8Array>(
        {
            start(c) {
                controller = c;
            },
            pull() {
                wake();
            },
            cancel(reason) {
                cancelled = true;
                settled = true;
                wake();
                options?.onCancel?.(reason);
            },
        },
        { highWaterMark, size: (chunk) => chunk?.byteLength ?? 0 },
    );

    const writable = new WritableStream<Uint8Array>({
        async write(chunk) {
            if (cancelled) {
                throw new Error('Download cancelled by the client');
            }
            if (settled) {
                throw new Error('Download pipe already closed');
            }
            controller.enqueue(chunk);
            started.resolve();
            if ((controller.desiredSize ?? 1) <= 0) {
                await new Promise<void>((resolve) => {
                    waiting = resolve;
                });
                if (cancelled) {
                    throw new Error('Download cancelled by the client');
                }
            }
        },
    });

    return {
        readable,
        writable,
        started: started.promise,
        finish() {
            if (settled) {
                return;
            }
            settled = true;
            started.resolve();
            try {
                controller.close();
            } catch {
                // Stream already closed or errored.
            }
            wake();
        },
        fail(error: unknown) {
            if (settled) {
                return;
            }
            settled = true;
            started.resolve();
            try {
                controller.error(error);
            } catch {
                // Stream already closed or errored.
            }
            wake();
        },
    };
}

export function bytesToStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
    return new ReadableStream<Uint8Array>({
        start(controller) {
            controller.enqueue(bytes);
            controller.close();
        },
    });
}

/** Collects a stream into memory, refusing content above `maxBytes`. */
export function createCollector(maxBytes: number): { writable: WritableStream<Uint8Array>; bytes(): Uint8Array } {
    const chunks: Uint8Array[] = [];
    let total = 0;
    const writable = new WritableStream<Uint8Array>({
        write(chunk) {
            total += chunk.byteLength;
            if (total > maxBytes) {
                throw new Error(`Content exceeds ${maxBytes} bytes`);
            }
            chunks.push(chunk);
        },
    });
    return {
        writable,
        bytes() {
            const result = new Uint8Array(total);
            let offset = 0;
            for (const chunk of chunks) {
                result.set(chunk, offset);
                offset += chunk.byteLength;
            }
            return result;
        },
    };
}
