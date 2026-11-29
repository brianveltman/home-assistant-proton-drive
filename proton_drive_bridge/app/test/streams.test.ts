import { describe, expect, test } from 'bun:test';

import { bytesToStream, createCollector, createDownloadPipe } from '../src/drive/streams';

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
    const chunks: Uint8Array[] = [];
    for await (const chunk of stream) {
        chunks.push(chunk);
    }
    return Buffer.concat(chunks);
}

describe('createDownloadPipe', () => {
    test('passes chunks through and closes on finish', async () => {
        const pipe = createDownloadPipe();
        const writer = pipe.writable.getWriter();
        const reading = readAll(pipe.readable);

        await writer.write(new Uint8Array([1, 2]));
        await writer.write(new Uint8Array([3]));
        writer.releaseLock();
        pipe.finish();

        expect(Array.from(await reading)).toEqual([1, 2, 3]);
        await pipe.started;
    });

    test('propagates failures to the reader', async () => {
        const pipe = createDownloadPipe();
        const writer = pipe.writable.getWriter();
        const reading = readAll(pipe.readable);
        await writer.write(new Uint8Array([1]));
        pipe.fail(new Error('boom'));
        await expect(reading).rejects.toThrow('boom');
    });

    test('applies backpressure until the consumer reads', async () => {
        // 8 byte high-water mark: the first 4 byte chunk leaves room, the
        // second fills the queue and must wait until the consumer reads.
        const pipe = createDownloadPipe({ highWaterMarkBytes: 8 });
        const writer = pipe.writable.getWriter();

        await writer.write(new Uint8Array(4));
        let secondWriteDone = false;
        const second = writer.write(new Uint8Array(4)).then(() => {
            secondWriteDone = true;
        });
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(secondWriteDone).toBe(false);

        const reader = pipe.readable.getReader();
        await reader.read();
        await second;
        expect(secondWriteDone).toBe(true);
    });

    test('notifies when the consumer cancels', async () => {
        let cancelReason: unknown;
        const pipe = createDownloadPipe({ onCancel: (reason) => (cancelReason = reason) });
        await pipe.readable.cancel('gone');
        expect(cancelReason).toBe('gone');
        const writer = pipe.writable.getWriter();
        await expect(writer.write(new Uint8Array(1))).rejects.toThrow('cancelled');
    });
});

describe('collector', () => {
    test('collects stream content', async () => {
        const collector = createCollector(100);
        await bytesToStream(new TextEncoder().encode('hello')).pipeTo(collector.writable);
        expect(new TextDecoder().decode(collector.bytes())).toBe('hello');
    });

    test('refuses oversized content', async () => {
        const collector = createCollector(2);
        await expect(bytesToStream(new Uint8Array(3)).pipeTo(collector.writable)).rejects.toThrow('exceeds');
    });
});
