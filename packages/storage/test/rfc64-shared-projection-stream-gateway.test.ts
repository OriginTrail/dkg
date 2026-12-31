import { describe, expect, it, onTestFinished, vi } from 'vitest';

import {
  CG_SHARED_PRIVATE_ANCHOR_PREDICATE_V1,
  CG_SHARED_PRIVATE_HASH_PREDICATE_V1,
  tripleContentV10,
  type Rfc64SharedProjectionStreamOperationV1,
} from '@origintrail-official/dkg-core';

import {
  MAX_RFC64_SHARED_PROJECTION_STREAM_TIMEOUT_MS_V1,
  Rfc64SharedProjectionStreamGatewayErrorV1,
  SyncSharedProjectionStoreV1,
  isRfc64SharedProjectionStreamCapabilityV1,
  type Rfc64SharedProjectionStreamCapabilityV1,
} from '../src/index.js';
import type { TripleStore } from '../src/triple-store.js';
import {
  createRfc64SharedProjectionTestFixture,
  type Rfc64ProjectionTestTriple,
} from './helpers/rfc64-shared-projection-fixture.js';

const TRIPLES: readonly Rfc64ProjectionTestTriple[] = Object.freeze([
  Object.freeze({ subject: 'urn:a', predicate: 'urn:p', object: '"alpha"' }),
  Object.freeze({ subject: 'urn:b', predicate: 'urn:p', object: '"beta"' }),
]);
const FIXTURE = createRfc64SharedProjectionTestFixture({ triples: TRIPLES });
const PROJECTION_BYTES = FIXTURE.projectionBytes;
const PROJECTION_DIGEST = FIXTURE.projectionDigest;
const REQUEST = FIXTURE.request;

describe('SyncSharedProjectionStoreV1', () => {
  it('exports the gateway and capability contract from the package root', () => {
    const capability: Rfc64SharedProjectionStreamCapabilityV1 = {
      rfc64SharedProjectionStreamCertifiedV1: true,
      rfc64SharedProjectionStreamV1: async () => streamLines(TRIPLES),
    };
    expect(isRfc64SharedProjectionStreamCapabilityV1(capability)).toBe(true);
    expect(MAX_RFC64_SHARED_PROJECTION_STREAM_TIMEOUT_MS_V1).toBe(600_000);
    expect(() => new SyncSharedProjectionStoreV1(capability as unknown as TripleStore))
      .not.toThrow();
  });

  it('streams canonical bytes and proves count, order, ceiling, and digest at completion', async () => {
    let captured: Rfc64SharedProjectionStreamOperationV1 | undefined;
    let capturedByteCeiling: number | undefined;
    const gateway = new SyncSharedProjectionStoreV1(fakeStore(async (operation, options) => {
      captured = operation;
      capturedByteCeiling = options.byteCeiling;
      return streamLines(TRIPLES);
    }));
    const result = await gateway.open(REQUEST, {
      operatorByteCeiling: 2048,
      timeoutMs: 1000,
    });
    const received = await collect(result.bytes);

    expect(received).toEqual(PROJECTION_BYTES);
    expect(result).toMatchObject({
      projectionDigest: PROJECTION_DIGEST,
      publicTripleCount: '2',
      effectiveByteCeiling: 2048,
    });
    expect(captured).toMatchObject({
      graphIri: FIXTURE.graph,
      signedByteCeiling: 4096,
      resultKind: 'canonical-line-byte-stream',
    });
    expect(capturedByteCeiling).toBe(2048);
  });

  it('rejects a capability line that is not one canonical LF-terminated record', async () => {
    const malformed = new TextEncoder().encode(
      '<urn:a> <urn:p> "alpha" .\r\n',
    );
    const result = await new SyncSharedProjectionStoreV1(
      fakeStore(async () => streamCanonicalLines([malformed])),
    ).open(REQUEST, { operatorByteCeiling: 4096, timeoutMs: 1000 });

    await expect(collect(result.bytes)).rejects.toMatchObject({
      code: 'rfc64-shared-projection-stream-result',
    });
  });

  it('discovers the callable capability through a documented decorator', async () => {
    const inner = fakeStore(async () => streamLines(TRIPLES));
    const outer = { innerStore: inner } as unknown as TripleStore;
    const result = await new SyncSharedProjectionStoreV1(outer).open(REQUEST, {
      operatorByteCeiling: 4096,
      timeoutMs: 1000,
    });
    expect(await collect(result.bytes)).toEqual(PROJECTION_BYTES);
  });

  it('does not acquire an adapter stream until its bytes are consumed', async () => {
    const open = vi.fn(async () => streamLines(TRIPLES));
    const result = await new SyncSharedProjectionStoreV1(fakeStore(open)).open(REQUEST, {
      operatorByteCeiling: 4096,
      timeoutMs: 1000,
    });
    expect(open).not.toHaveBeenCalled();
    expect(await collect(result.bytes)).toEqual(PROJECTION_BYTES);
    expect(open).toHaveBeenCalledOnce();
  });

  it('anchors the absolute deadline at open even before lazy consumption', async () => {
    const open = vi.fn(async () => streamLines(TRIPLES));
    const result = await new SyncSharedProjectionStoreV1(fakeStore(open)).open(REQUEST, {
      operatorByteCeiling: 4096,
      timeoutMs: 5,
    });

    await new Promise((resolve) => setTimeout(resolve, 20));
    await expect(collect(result.bytes)).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(open).not.toHaveBeenCalled();
  });

  it('rejects semantically valid but noncanonical capability bytes', async () => {
    const integer = Object.freeze({
      subject: 'urn:a',
      predicate: 'urn:p',
      object: '"1"^^<http://www.w3.org/2001/XMLSchema#integer>',
    });
    const request = createRfc64SharedProjectionTestFixture({ triples: [integer] }).request;
    const noncanonical = new TextEncoder().encode(
      '<urn:a> <urn:p> "00000000000000000001"^^<http://www.w3.org/2001/XMLSchema#integer> .\n',
    );
    const result = await new SyncSharedProjectionStoreV1(
      fakeStore(async () => streamCanonicalLines([noncanonical])),
    ).open(request, { operatorByteCeiling: 4096, timeoutMs: 1000 });

    await expect(collect(result.bytes)).rejects.toMatchObject({
      code: 'rfc64-shared-projection-stream-result',
    });
  });

  it('fails closed on non-canonical order or digest mismatch', async () => {
    await expectStreamFailure([TRIPLES[1], TRIPLES[0]], /canonical byte order/);
    await expectStreamFailure([
      TRIPLES[0],
      { ...TRIPLES[1], object: '"changed"' },
    ], /digest differs/);
  });

  it('enforces the local byte ceiling while consuming instead of buffering', async () => {
    const gateway = new SyncSharedProjectionStoreV1(
      fakeStore(async () => streamLines(TRIPLES)),
    );
    const result = await gateway.open(REQUEST, {
      operatorByteCeiling: 1,
      timeoutMs: 1000,
    });
    await expect(collect(result.bytes)).rejects.toMatchObject({
      code: 'rfc64-shared-projection-stream-result',
    });
  });

  it('rejects sealed-count underflow and overflow before digest can mask them', async () => {
    await expectStreamFailureForRequest(
      [TRIPLES[0]],
      requestFor([TRIPLES[0]], '2'),
      /triple count differs from the author seal/,
    );
    const overflowRequest = requestFor(TRIPLES, '1');
    expect(createRfc64SharedProjectionTestFixture({
      triples: TRIPLES,
      publicTripleCount: '1',
    }).operation.publicTripleCount)
      .toBe('1');
    await expectStreamFailureForRequest(
      TRIPLES,
      overflowRequest,
      /exceeded the author-sealed public triple count/,
    );
  });

  it.each([
    CG_SHARED_PRIVATE_ANCHOR_PREDICATE_V1,
    CG_SHARED_PRIVATE_HASH_PREDICATE_V1,
  ])('rejects %s outside the derived commitment subject', async (predicate) => {
    const misplaced = Object.freeze({
      subject: 'urn:not-the-derived-commitment-subject',
      predicate,
      object: predicate === CG_SHARED_PRIVATE_ANCHOR_PREDICATE_V1
        ? '"true"'
        : `"${'aa'.repeat(32)}"^^<http://www.w3.org/2001/XMLSchema#hexBinary>`,
    });
    await expectStreamFailureForRequest(
      [misplaced],
      requestFor([misplaced], '1'),
      /private commitment predicate is outside the derived KA commitment subject/,
    );
  });

  it('keeps one deadline authoritative through lazy stream consumption', async () => {
    const gateway = new SyncSharedProjectionStoreV1(fakeStore(async () => (async function* () {
      await new Promise((resolve) => setTimeout(resolve, 20));
      yield* linesFor(TRIPLES);
    })()));
    const result = await gateway.open(REQUEST, {
      operatorByteCeiling: 4096,
      timeoutMs: 5,
    });
    await expect(collect(result.bytes)).rejects.toMatchObject({ name: 'TimeoutError' });
  });

  it('aborts a pending adapter open at the caller-supplied deadline', async () => {
    const deadline = heldDeadline();
    let observedSignal: AbortSignal | undefined;
    const gateway = new SyncSharedProjectionStoreV1(fakeStore((_operation, options) => {
      observedSignal = options?.signal;
      deadline.asked();
      return new Promise<never>((_resolve, reject) => {
        options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), {
          once: true,
        });
      });
    }));
    const result = await gateway.open(REQUEST, {
      operatorByteCeiling: 4096,
      timeoutMs: 5,
    });
    const completed = expect(collect(result.bytes)).rejects.toMatchObject({ name: 'TimeoutError' });
    await deadline.runOutOnceAsked();
    await completed;
    expect(observedSignal?.aborted).toBe(true);
  });

  it('enforces the deadline when adapter acquisition ignores cancellation', async () => {
    const deadline = heldDeadline();
    const gateway = new SyncSharedProjectionStoreV1(fakeStore(() => {
      deadline.asked();
      return new Promise<AsyncIterable<Uint8Array>>(() => undefined);
    }));
    const result = await gateway.open(REQUEST, {
      operatorByteCeiling: 4096,
      timeoutMs: 5,
    });

    const completed = expect(collect(result.bytes)).rejects.toMatchObject({ name: 'TimeoutError' });
    await deadline.runOutOnceAsked();
    await completed;
  });

  it('closes an adapter stream that arrives after its acquisition deadline', async () => {
    const deadline = heldDeadline();
    const pending = Promise.withResolvers<AsyncIterable<Uint8Array>>();
    let closed = false;
    const lateSource: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]() {
        return {
          async next() {
            return { done: true, value: undefined };
          },
          async return() {
            closed = true;
            return { done: true, value: undefined };
          },
        };
      },
    };
    const result = await new SyncSharedProjectionStoreV1(
      fakeStore(() => {
        deadline.asked();
        return pending.promise;
      }),
    ).open(REQUEST, {
      operatorByteCeiling: 4096,
      timeoutMs: 5,
    });

    const completed = expect(collect(result.bytes)).rejects.toMatchObject({ name: 'TimeoutError' });
    await deadline.runOutOnceAsked();
    await completed;
    pending.resolve(lateSource);
    await vi.waitFor(() => expect(closed).toBe(true));
  });

  it('closes an acquired stream when cancellation lands at promise settlement', async () => {
    const controller = new AbortController();
    const cancellation = new DOMException('cancelled after acquisition', 'AbortError');
    let returned = false;
    const source: AsyncIterable<Uint8Array> = {
      [Symbol.asyncIterator]() {
        return {
          async next() {
            return { done: true, value: undefined };
          },
          async return() {
            returned = true;
            return { done: true, value: undefined };
          },
        };
      },
    };
    const sourcePromise = Promise.resolve(source);
    const forwardSettlement = sourcePromise.then.bind(sourcePromise);
    vi.spyOn(sourcePromise, 'then').mockImplementation(((onFulfilled, onRejected) =>
      forwardSettlement((value) => {
        const forwarded = onFulfilled?.(value);
        controller.abort(cancellation);
        return forwarded;
      }, onRejected)) as typeof sourcePromise.then);
    const result = await new SyncSharedProjectionStoreV1(
      fakeStore(() => sourcePromise),
    ).open(REQUEST, {
      operatorByteCeiling: 4096,
      timeoutMs: 30_000,
      signal: controller.signal,
    });

    await expect(collect(result.bytes)).rejects.toBe(cancellation);
    await vi.waitFor(() => expect(returned).toBe(true));
  });

  it.each([false, true])('closes a non-cooperative read at its deadline and preserves timeout when cleanup throws=%s', async throws => {
    const started = Promise.withResolvers<void>();
    const deadline = new AbortController();
    const clock = vi.spyOn(performance, 'now').mockReturnValue(100);
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => deadline.signal);
    let returned = false;
    try {
      const source: AsyncIterable<Uint8Array> = {
        [Symbol.asyncIterator]() {
          return {
            next: () => {
              started.resolve();
              return new Promise<IteratorResult<Uint8Array>>(() => undefined);
            },
            return() {
              returned = true;
              if (throws) throw new Error('iterator cleanup failed');
              return Promise.resolve({ done: true as const, value: undefined });
            },
          };
        },
      };
      const result = await new SyncSharedProjectionStoreV1(
        fakeStore(async () => source),
      ).open(REQUEST, {
        operatorByteCeiling: 4096,
        timeoutMs: 5,
      });
      const completed = expect(collect(result.bytes)).rejects.toMatchObject({ name: 'TimeoutError' });
      await started.promise;
      expect(timeout).toHaveBeenCalledExactlyOnceWith(5);
      expect(returned).toBe(false);
      clock.mockReturnValue(105);
      deadline.abort(new DOMException('read deadline exceeded', 'TimeoutError'));
      await completed;
      expect(returned).toBe(true);
    } finally {
      timeout.mockRestore();
      clock.mockRestore();
    }
  });

  it('forwards an independent caller cancellation during a pending adapter open', async () => {
    let observedSignal: AbortSignal | undefined;
    const started = Promise.withResolvers<void>();
    const gateway = new SyncSharedProjectionStoreV1(fakeStore((_operation, options) => {
      observedSignal = options.signal;
      started.resolve();
      return new Promise<never>((_resolve, reject) => {
        options.signal?.addEventListener('abort', () => reject(options.signal?.reason), {
          once: true,
        });
      });
    }));
    const controller = new AbortController();
    const result = await gateway.open(REQUEST, {
      operatorByteCeiling: 4096,
      timeoutMs: 30_000,
      signal: controller.signal,
    });
    const pending = collect(result.bytes);
    await started.promise;
    controller.abort(new DOMException('caller cancelled', 'AbortError'));

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(observedSignal?.aborted).toBe(true);
    expect(observedSignal?.reason).toMatchObject({ name: 'AbortError' });
  });

  it('preserves caller cancellation when synchronous iterator cleanup throws', async () => {
    const started = Promise.withResolvers<void>();
    const controller = new AbortController();
    const result = await new SyncSharedProjectionStoreV1(
      fakeStore(async () => sourceWithThrowingReturn(() => {
        started.resolve();
        return new Promise<IteratorResult<Uint8Array>>(() => undefined);
      })),
    ).open(REQUEST, {
      operatorByteCeiling: 4096,
      timeoutMs: 30_000,
      signal: controller.signal,
    });
    const pending = collect(result.bytes);
    await started.promise;
    controller.abort(new DOMException('caller cancelled', 'AbortError'));

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });

  it('preserves validation failures when synchronous iterator cleanup throws', async () => {
    const malformed = new TextEncoder().encode('<urn:a> <urn:p> "alpha" .\r\n');
    const result = await new SyncSharedProjectionStoreV1(
      fakeStore(async () => sourceWithThrowingReturn(
        async () => ({ done: false, value: malformed }),
      )),
    ).open(REQUEST, {
      operatorByteCeiling: 4096,
      timeoutMs: 1000,
    });

    await expect(collect(result.bytes)).rejects.toMatchObject({
      code: 'rfc64-shared-projection-stream-result',
    });
  });

  it('closes the backend iterator when a consumer stops before completeness', async () => {
    let sourceClosed = false;
    const source = async function* () {
      try {
        yield* linesFor(TRIPLES);
      } finally {
        sourceClosed = true;
      }
    };
    const result = await new SyncSharedProjectionStoreV1(
      fakeStore(async () => source()),
    ).open(REQUEST, {
      operatorByteCeiling: 4096,
      timeoutMs: 1000,
    });
    const iterator = result.bytes[Symbol.asyncIterator]();
    expect((await iterator.next()).done).toBe(false);
    await iterator.return?.();
    expect(sourceClosed).toBe(true);
  });

  it('suppresses synchronous iterator cleanup failures on early consumer return', async () => {
    let delivered = false;
    const result = await new SyncSharedProjectionStoreV1(
      fakeStore(async () => sourceWithThrowingReturn(async () => {
        if (delivered) return { done: true, value: undefined };
        delivered = true;
        return { done: false, value: linesFor(TRIPLES)[0] };
      })),
    ).open(REQUEST, {
      operatorByteCeiling: 4096,
      timeoutMs: 1000,
    });
    const iterator = result.bytes[Symbol.asyncIterator]();
    expect((await iterator.next()).done).toBe(false);

    await expect(iterator.return?.()).resolves.toMatchObject({ done: true });
  });

  it('refuses stores without an explicit certified stream capability', () => {
    expect(() => new SyncSharedProjectionStoreV1({} as TripleStore))
      .toThrow(/no certified RFC-64 shared-projection stream capability/);
    expect(() => new SyncSharedProjectionStoreV1({
      rfc64SharedProjectionStreamV1: async () => streamLines(TRIPLES),
    } as TripleStore)).toThrow(/no certified RFC-64 shared-projection stream capability/);
  });
});

async function expectStreamFailure(
  triples: readonly Rfc64ProjectionTestTriple[],
  message: RegExp,
): Promise<void> {
  return expectStreamFailureForRequest(triples, REQUEST, message);
}

async function expectStreamFailureForRequest(
  triples: readonly Rfc64ProjectionTestTriple[],
  request: typeof REQUEST,
  message: RegExp,
): Promise<void> {
  const gateway = new SyncSharedProjectionStoreV1(
    fakeStore(async () => streamLines(triples)),
  );
  const result = await gateway.open(request, {
    operatorByteCeiling: 4096,
    timeoutMs: 1000,
  });
  try {
    await collect(result.bytes);
  } catch (error) {
    expect(error).toBeInstanceOf(Rfc64SharedProjectionStreamGatewayErrorV1);
    expect(error).toHaveProperty('code', 'rfc64-shared-projection-stream-result');
    expect(error).toHaveProperty('message', expect.stringMatching(message));
    return;
  }
  throw new Error(`expected stream failure ${message}`);
}

function requestFor(
  triples: readonly Rfc64ProjectionTestTriple[],
  publicTripleCount: string,
): typeof REQUEST {
  return createRfc64SharedProjectionTestFixture({ triples, publicTripleCount }).request;
}

/** A deadline of 5 ms that runs out when the test says so: on a slow machine a real one can pass before the adapter is asked. */
function heldDeadline() {
  const adapter = Promise.withResolvers<void>();
  const deadline = new AbortController();
  const clock = vi.spyOn(performance, 'now').mockReturnValue(100);
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
  onTestFinished(() => {
    timeout.mockRestore();
    clock.mockRestore();
  });
  return {
    asked: () => adapter.resolve(),
    async runOutOnceAsked(): Promise<void> {
      await adapter.promise;
      expect(timeout).toHaveBeenCalledExactlyOnceWith(5);
      clock.mockReturnValue(105);
      deadline.abort(new DOMException('read deadline exceeded', 'TimeoutError'));
    },
  };
}

function fakeStore(
  open: (
    operation: Rfc64SharedProjectionStreamOperationV1,
    options: { readonly byteCeiling: number; readonly signal?: AbortSignal },
  ) => Promise<AsyncIterable<Uint8Array>>,
): TripleStore {
  const store = {
    rfc64SharedProjectionStreamCertifiedV1: true as const,
    rfc64SharedProjectionStreamV1: open,
  } satisfies Pick<TripleStore,
    'rfc64SharedProjectionStreamCertifiedV1' | 'rfc64SharedProjectionStreamV1'>;
  return store as TripleStore;
}

async function* streamLines(
  triples: readonly Rfc64ProjectionTestTriple[],
): AsyncGenerator<Uint8Array> {
  yield* linesFor(triples);
}

async function* streamCanonicalLines(
  lines: readonly Uint8Array[],
): AsyncGenerator<Uint8Array> {
  for (const line of lines) yield line;
}

function sourceWithThrowingReturn(
  next: () => Promise<IteratorResult<Uint8Array>>,
): AsyncIterable<Uint8Array> {
  return {
    [Symbol.asyncIterator]() {
      return {
        next,
        return() {
          throw new Error('synchronous iterator cleanup failed');
        },
      };
    },
  };
}

function linesFor(
  triples: readonly Rfc64ProjectionTestTriple[],
): Uint8Array[] {
  return triples.map((triple) => {
    const content = tripleContentV10(triple.subject, triple.predicate, triple.object);
    const line = new Uint8Array(content.byteLength + 1);
    line.set(content);
    line[line.byteLength - 1] = 0x0a;
    return line;
  });
}

async function collect(source: AsyncIterable<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of source) {
    chunks.push(chunk);
    total += chunk.byteLength;
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}
