import { describe, expect, it, vi } from 'vitest';
import {
  BoundedResponseBodyLimitError,
  consumeResponseBodyChunks,
  readResponseBodyBytesBounded,
} from '../src/index.js';

describe('bounded response body collection', () => {
  it('cancels immediately when Content-Length exceeds the ceiling', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });

    await expect(readResponseBodyBytesBounded(new Response(body, {
      headers: { 'Content-Length': '129' },
    }), 128)).rejects.toMatchObject({
      maxBytes: 128,
      actualBytes: 129n,
      source: 'content-length',
    });
    expect(cancelled).toBe(true);
  });

  it('cancels a stream on overflow and reports received bytes', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2]));
        controller.enqueue(new Uint8Array([3, 4]));
      },
      cancel() {
        cancelled = true;
      },
    });

    await expect(readResponseBodyBytesBounded(new Response(body), 3)).rejects.toMatchObject({
      maxBytes: 3,
      actualBytes: 4,
      source: 'stream',
    });
    expect(cancelled).toBe(true);
  });

  it('returns exact bytes and leaves decoding policy to the caller', async () => {
    const input = new Uint8Array([0x66, 0x80, 0x6f]);
    await expect(readResponseBodyBytesBounded(new Response(input), 3)).resolves.toEqual(input);
    await expect(readResponseBodyBytesBounded(new Response(null), 0))
      .resolves.toEqual(new Uint8Array());
  });

  it('copies a fragment before the next read reuses its backing store', async () => {
    const scratch = new Uint8Array(1024 * 1024);
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent === 256) return controller.close();
        scratch[0] = sent++;
        controller.enqueue(scratch.subarray(0, 1));
      },
    }, { highWaterMark: 0 });
    const result = await readResponseBodyBytesBounded(new Response(stream), 256);
    expect(result).toEqual(Uint8Array.from({ length: 256 }, (_, i) => i));
    expect(result.buffer.byteLength).toBe(256);
  });

  // Measure allocation of *new backing stores*. A subarray of the
  // source is free, whereas slice() chooses its constructor through the
  // receiver's species and must be charged even on a pre-existing view.
  async function measureFragments(collect: typeof readResponseBodyBytesBounded) {
    const size = 8_192;
    const scratch = new Uint8Array(1024 * 1024);
    const buffers = new Set<ArrayBufferLike>();
    let bytes = 0;
    const measured = new Proxy(Uint8Array, {
      construct(target, args) {
        const view = Reflect.construct(target, args) as Uint8Array;
        if (view.buffer !== scratch.buffer && !buffers.has(view.buffer)) {
          buffers.add(view.buffer);
          bytes += view.buffer.byteLength;
          if (bytes > 256 * 1024 || buffers.size > 64) throw new Error('fragment allocation budget exceeded');
        }
        return view;
      },
    });
    const constructor = { [Symbol.species]: measured };
    const response = new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < size; i++) {
          const part = scratch.subarray(i, i + 1);
          Object.defineProperty(part, 'constructor', { value: constructor });
          controller.enqueue(part);
        }
        controller.close();
      },
    }));
    try {
      vi.stubGlobal('Uint8Array', measured);
      const result = await collect(response, size);
      expect(result.length).toBe(size);
      expect(buffers.has(result.buffer)).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
    return { bytes, allocations: buffers.size };
  }

  it('bounds intermediate allocations for thousands of one-byte views of a large buffer', async () => {
    const cost = await measureFragments(readResponseBodyBytesBounded);
    expect(cost.bytes).toBeLessThanOrEqual(256 * 1024);
    expect(cost.allocations).toBeLessThanOrEqual(64);
  });

  it('detects a collector retaining a separate slice of every fragment', async () => {
    await expect(measureFragments(async (response, limit) => {
      const parts: Uint8Array[] = [];
      const size = await consumeResponseBodyChunks(response, limit, chunk => { parts.push(chunk.slice()); });
      const body = new Uint8Array(size);
      let offset = 0;
      for (const part of parts) {
        body.set(part, offset);
        offset += part.length;
      }
      return body;
    })).rejects.toThrow('fragment allocation budget exceeded');
  });

  it('preserves split UTF-8 and empty chunks across multiple blocks with a short tail', async () => {
    const bytes = new TextEncoder().encode('猫🌐'.repeat(32_769));
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const part of [bytes.subarray(0, 1), new Uint8Array(), bytes.subarray(1, 2), bytes.subarray(2)]) {
          controller.enqueue(part);
        }
        controller.close();
      },
    });
    const result = await readResponseBodyBytesBounded(new Response(stream), Number.MAX_SAFE_INTEGER);
    expect(result.buffer.byteLength).toBe(bytes.length);
    expect(new TextDecoder().decode(result)).toBe(new TextDecoder().decode(bytes));
  });

  it('supports incremental consumers and cancels when the consumer rejects', async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Uint8Array.of(1));
      },
      cancel() {
        cancelled = true;
      },
    });
    await expect(consumeResponseBodyChunks(new Response(body), 10, () => {
      throw new Error('consumer failed');
    })).rejects.toThrow('consumer failed');
    expect(cancelled).toBe(true);
  });

  it('awaits each asynchronous consumer before reading the next chunk', async () => {
    let releaseFirst!: () => void;
    const firstConsumed = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls === 1) controller.enqueue(Uint8Array.of(1));
        else if (pulls === 2) controller.enqueue(Uint8Array.of(2));
        else controller.close();
      },
    }, { highWaterMark: 0 });
    const consumed: number[] = [];
    const pending = consumeResponseBodyChunks(new Response(body), 10, async (chunk) => {
      consumed.push(chunk[0]!);
      if (chunk[0] === 1) await firstConsumed;
    });

    await vi.waitFor(() => expect(consumed).toEqual([1]));
    expect(pulls).toBe(1);
    releaseFirst();
    await expect(pending).resolves.toBe(2);
    expect(consumed).toEqual([1, 2]);
  });

  it('cancels an open stream before surfacing an asynchronous consumer rejection', async () => {
    const consumerFailure = new Error('async consumer failed');
    const events: string[] = [];
    let releaseCancellation!: () => void;
    const cancellationCompleted = new Promise<void>((resolve) => {
      releaseCancellation = resolve;
    });
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Uint8Array.of(1));
      },
      async cancel(reason) {
        expect(reason).toBe(consumerFailure);
        events.push('cancelling');
        await cancellationCompleted;
        events.push('cancelled');
      },
    });

    let rejected = false;
    const failure = consumeResponseBodyChunks(new Response(body), 10, async () => {
      await Promise.resolve();
      throw consumerFailure;
    }).catch((error: unknown) => {
      rejected = true;
      events.push('rejected');
      throw error;
    });
    await vi.waitFor(() => expect(events).toEqual(['cancelling']));
    expect(rejected).toBe(false);
    releaseCancellation();
    await expect(failure).rejects.toBe(consumerFailure);
    expect(events).toEqual(['cancelling', 'cancelled', 'rejected']);
  });

  it('rejects invalid limits before reading the response', async () => {
    let pulled = false;
    const response = new Response(new ReadableStream<Uint8Array>({
      pull() {
        pulled = true;
      },
    }, { highWaterMark: 0 }));
    await expect(readResponseBodyBytesBounded(response, undefined as unknown as number))
      .rejects.toThrow('maxBytes must be a non-negative safe integer');
    await expect(readResponseBodyBytesBounded(response, -1))
      .rejects.toThrow('maxBytes must be a non-negative safe integer');
    expect(pulled).toBe(false);
    expect(new BoundedResponseBodyLimitError(1, 2, 'stream').name)
      .toBe('BoundedResponseBodyLimitError');
  });
});
