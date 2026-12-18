import { StoreResponseTooLargeError } from '../src/http-response-limit.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  compileRfc64AuthorSealReadOperationV1,
  projectCanonicalGraphScopedAuthorSealRowsV1,
  projectCanonicalGraphScopedAuthorSealStoreRowsV1,
  type CanonicalGraphScopedAuthorSealCoordinateV1,
  type CanonicalGraphScopedAuthorSealV1,
} from '@origintrail-official/dkg-core';

import {
  OxigraphStore,
  OxigraphWorkerStore,
  readRenderedAuthorSealsV1,
  Rfc64AuthorSealReadGatewayErrorV1,
  Rfc64ExactBindingsReadResultErrorV1,
  SyncAuthorSealStoreV1,
  type Rfc64ExactBindingsReadCapabilityV1,
  type TripleStore,
} from '../src/index.js';

const AUTHOR = '0x3333333333333333333333333333333333333333';
const RESERVED_KA_ID =
  '23158417847463239084714197001737581570653996933112267175388663934063917137927';
const COORDINATE = Object.freeze({
  contextGraphId: 'a/b',
  subGraphName: null,
  authorAddress: AUTHOR,
  assertionCoordinate: 'name λ',
}) as CanonicalGraphScopedAuthorSealCoordinateV1;
const PAYLOAD = Object.freeze({
  assertedAtChainId: '20430',
  assertedAtKav10Address: '0x4444444444444444444444444444444444444444',
  assertionFinalizedAt: '2026-07-19T12:34:56.789Z',
  assertionMerkleRoot: `0x${'aa'.repeat(32)}`,
  assertionVersion: '2',
  authorAddress: AUTHOR,
  authorAttestationR: `0x${'11'.repeat(32)}`,
  authorAttestationVS: `0x${'22'.repeat(32)}`,
  authorSchemeVersion: '1',
  contentScopeVersion: '2',
  kaUal: `did:dkg:otp:20430/${AUTHOR}/7`,
  privateMerkleRoot: null,
  privateTripleCount: '0',
  publicTripleCount: '12977',
  reservedKaId: RESERVED_KA_ID,
}) as CanonicalGraphScopedAuthorSealV1;
const PRIVATE_PAYLOAD = Object.freeze({
  ...PAYLOAD,
  privateMerkleRoot: `0x${'bb'.repeat(32)}`,
  privateTripleCount: '41',
  publicTripleCount: '12',
}) as CanonicalGraphScopedAuthorSealV1;

describe('SyncAuthorSealStoreV1', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('groups interleaved graphs in bounded batches and drains the queue with four workers', async () => {
    const store = new OxigraphStore();
    try {
      const coordinates = Array.from({ length: 50 }, (_, n) => ({
        ...COORDINATE, contextGraphId: n % 2 ? 'other' : 'a/b', assertionCoordinate: 'item-' + n,
      } as CanonicalGraphScopedAuthorSealCoordinateV1));
      coordinates.push({ ...COORDINATE, contextGraphId: 'third' } as CanonicalGraphScopedAuthorSealCoordinateV1);
      const payloads = coordinates.map((_, i) => ({
        ...(i % 2 ? PRIVATE_PAYLOAD : PAYLOAD), publicTripleCount: String(1000 + i),
      } as CanonicalGraphScopedAuthorSealV1));
      const rows = coordinates.flatMap((coordinate, i) => [...projectCanonicalGraphScopedAuthorSealRowsV1(payloads[i]!, coordinate)]);
      await store.insert(rows);
      const query = store.query.bind(store);
      let running = 0;
      let peak = 0;
      const calls = vi.spyOn(store, 'query').mockImplementation(async (sparql, options) => {
        peak = Math.max(peak, ++running);
        try { return await query(sparql, options); } finally { running--; }
      });
      const { seals: result, failures } = await readRenderedAuthorSealsV1(store, coordinates);
      expect(failures).toEqual([]);
      expect(result).toHaveLength(coordinates.length);
      for (const [i, coordinate] of coordinates.entries()) {
        const { subjectIri, graphIri } = compileRfc64AuthorSealReadOperationV1({ coordinate });
        expect(result[i]?.placement).toEqual({ subject: subjectIri, metaGraph: graphIri });
        expect(result[i]?.payload).toEqual(payloads[i]);
      }
      expect(calls).toHaveBeenCalledTimes(5);
      expect(peak).toBe(4);
      expect(running).toBe(0);
      const controller = new AbortController();
      controller.abort(new Error('peer left'));
      await expect(readRenderedAuthorSealsV1(store, coordinates, controller.signal)).rejects.toThrow('peer left');
      expect(await readRenderedAuthorSealsV1(store, [])).toEqual({ seals: [], failures: [] });
      expect(calls).toHaveBeenCalledTimes(5);
    } finally { await store.close(); }
  });

  it('keeps the healthy subject beside malformed and overflowing neighbours, and drains aborts', async () => {
    const store = new OxigraphStore();
    try {
      const other = { ...COORDINATE, assertionCoordinate: 'other' } as CanonicalGraphScopedAuthorSealCoordinateV1;
      const good = [...projectCanonicalGraphScopedAuthorSealRowsV1(PAYLOAD, COORDINATE)];
      const bad = [...projectCanonicalGraphScopedAuthorSealRowsV1(PRIVATE_PAYLOAD, other)];
      const mixed = async () => (await readRenderedAuthorSealsV1(store, [other, COORDINATE])).seals;
      await store.insert([...good, ...bad.slice(1), { ...bad[0]!, object: '"malformed"' }]);
      expect((await mixed()).map(row => row?.payload)).toEqual([undefined, PAYLOAD]);
      await store.insert(Array.from({ length: 35 }, (_, i) => ({ ...bad[0]!, object: `"junk${i}"` })));
      expect((await mixed()).map(row => row?.payload)).toEqual([undefined, PAYLOAD]);
      const query = store.query.bind(store);
      const requests: number[] = [];
      const overflow = vi.spyOn(store, 'query').mockImplementation(async (sparql, options) => {
        const limit = options!.maxResponseBytes!;
        requests.push(limit);
        if (sparql.includes(bad[0]!.subject)) throw new StoreResponseTooLargeError(limit, limit + 1);
        return query(sparql, options);
      });
      expect((await mixed()).map(row => row?.payload)).toEqual([undefined, PAYLOAD]);
      expect(requests).toEqual([requests[1]! * 2, requests[1], requests[1]]);
      expect(requests[1]).toBeGreaterThan(0);
      const unavailable = new Error('half unavailable');
      overflow.mockImplementation(async (sparql, options) => {
        const limit = options!.maxResponseBytes!;
        if (!sparql.includes(bad[0]!.subject)) return query(sparql, options);
        if (sparql.includes(good[0]!.subject)) throw new StoreResponseTooLargeError(limit, limit + 1);
        throw unavailable;
      });
      for (const coords of [[other, COORDINATE], [COORDINATE, other]]) {
        const partial = await readRenderedAuthorSealsV1(store, coords);
        expect(partial.failures).toEqual([unavailable]);
        expect(partial.seals[coords.indexOf(COORDINATE)]?.payload).toEqual(PAYLOAD);
      }
      overflow.mockRestore();
      const abort = new AbortController();
      vi.spyOn(store, 'query').mockImplementationOnce(async () => {
        abort.abort(new Error('disconnected'));
        return { type: 'bindings', bindings: [] };
      });
      await expect(readRenderedAuthorSealsV1(store, [COORDINATE], abort.signal)).rejects.toThrow('disconnected');
      const duplicates = await readRenderedAuthorSealsV1(store, Array(25).fill(COORDINATE));
      expect(duplicates.seals.map(seal => seal?.payload)).toEqual(Array(25).fill(PAYLOAD));
    } finally { await store.close(); }
  });

  it('round-trips the exact seal through embedded Oxigraph', async () => {
    const store = new OxigraphStore();
    try {
      await store.insert([...projectCanonicalGraphScopedAuthorSealRowsV1(PAYLOAD, COORDINATE)]);
      const result = await new SyncAuthorSealStoreV1(store).read(
        { coordinate: COORDINATE },
        { timeoutMs: 1_000 },
      );
      expect(result.kind).toBe('seal');
      if (result.kind === 'seal') expect(result.decoded.payload).toEqual(PAYLOAD);
    } finally {
      await store.close();
    }
  });

  it('round-trips the complete 15-row private seal', async () => {
    const store = new OxigraphStore();
    try {
      await store.insert([
        ...projectCanonicalGraphScopedAuthorSealRowsV1(PRIVATE_PAYLOAD, COORDINATE),
      ]);
      const result = await new SyncAuthorSealStoreV1(store).read(
        { coordinate: COORDINATE },
        { timeoutMs: 1_000 },
      );
      expect(result.kind).toBe('seal');
      if (result.kind === 'seal') expect(result.decoded.payload).toEqual(PRIVATE_PAYLOAD);
    } finally {
      await store.close();
    }
  });

  it('round-trips the same seal through the real worker adapter', async () => {
    const store = new OxigraphWorkerStore();
    try {
      await store.insert([...projectCanonicalGraphScopedAuthorSealRowsV1(PAYLOAD, COORDINATE)]);
      const result = await new SyncAuthorSealStoreV1(store).read(
        { coordinate: COORDINATE },
        { timeoutMs: 5_000 },
      );
      expect(result.kind).toBe('seal');
      if (result.kind === 'seal') expect(result.decoded.payload).toEqual(PAYLOAD);
    } finally {
      await store.close();
    }
  });

  it('finds certification through decorators and rejects uncertified generic stores', async () => {
    const store = new OxigraphStore();
    try {
      const decorated = {
        innerStore: store,
        query: store.query.bind(store),
      } as unknown as TripleStore;
      await expect(new SyncAuthorSealStoreV1(decorated).read(
        { coordinate: COORDINATE },
        { timeoutMs: 1_000 },
      )).resolves.toEqual({ kind: 'absent' });
      expect(() => new SyncAuthorSealStoreV1({
        query: store.query.bind(store),
      } as unknown as TripleStore)).toThrow(/no certified RFC-64 author-seal read capability/u);
    } finally {
      await store.close();
    }
  });

  it('classifies malformed coordinate values as request errors without dispatch', async () => {
    const read = vi.fn(async () => []);
    const gateway = new SyncAuthorSealStoreV1(certifiedExactStore(read));
    const error = await rejected(gateway.read(
      { coordinate: { ...COORDINATE, authorAddress: 'not-an-address' } },
      { timeoutMs: 1_000 },
    ));
    expect(error).toBeInstanceOf(Rfc64AuthorSealReadGatewayErrorV1);
    expect(error).toMatchObject({ code: 'rfc64-author-seal-read-request' });
    expect(read).not.toHaveBeenCalled();
  });

  it('rejects a conflicting duplicate predicate instead of hiding it behind LIMIT', async () => {
    const store = new OxigraphStore();
    try {
      const rows = [...projectCanonicalGraphScopedAuthorSealRowsV1(PAYLOAD, COORDINATE)];
      await store.insert([
        ...rows,
        { ...rows[0]!, object: `"${'bb'.repeat(32)}"^^<http://www.w3.org/2001/XMLSchema#hexBinary>` },
      ]);
      await expect(new SyncAuthorSealStoreV1(store).read(
        { coordinate: COORDINATE },
        { timeoutMs: 1_000 },
      )).rejects.toThrow(/duplicate author-seal predicate/u);
      expect(compileRfc64AuthorSealReadOperationV1({ coordinate: COORDINATE }).rowCeiling)
        .toBe(16);
    } finally {
      await store.close();
    }
  });

  it('enforces the response-byte ceiling inside embedded and worker adapters', async () => {
    for (const store of [new OxigraphStore(), new OxigraphWorkerStore()]) {
      try {
        const rows = projectCanonicalGraphScopedAuthorSealRowsV1(PAYLOAD, COORDINATE)
          .map((row, index) => ({
            ...row,
            object: `"${String(index).padStart(2, '0')}${'x'.repeat(5_500)}"`,
          }));
        await store.insert(rows);
        const error = await rejected(new SyncAuthorSealStoreV1(store).read(
          { coordinate: COORDINATE },
          { timeoutMs: 5_000 },
        ));
        expect(error).toBeInstanceOf(Rfc64AuthorSealReadGatewayErrorV1);
        expect(error).toMatchObject({ code: 'rfc64-author-seal-read-result' });
        expect((error as Error & { cause: unknown }).cause)
          .toBeInstanceOf(Rfc64ExactBindingsReadResultErrorV1);
      } finally {
        await store.close();
      }
    }
  });

  it('aborts an in-flight certified read at the caller-supplied deadline', async () => {
    let observedSignal: AbortSignal | undefined;
    const capability = certifiedExactStore(vi.fn((_operation, options) => {
        observedSignal = options?.signal;
        return new Promise<never>((_resolve, reject) => {
          options?.signal?.addEventListener('abort', () => reject(options.signal?.reason), {
            once: true,
          });
        });
      }));

    await expect(new SyncAuthorSealStoreV1(capability).read(
      { coordinate: COORDINATE },
      { timeoutMs: 10 },
    )).rejects.toMatchObject({ name: 'TimeoutError' });
    expect(observedSignal?.aborted).toBe(true);
  });

  it('detects a synchronous backend overrun after dispatch returns', async () => {
    const inner = new OxigraphStore();
    const capability = certifiedExactStore(
      async (...args: Parameters<NonNullable<TripleStore['rfc64ExactBindingsReadV1']>>) => {
        const rows = await inner.rfc64ExactBindingsReadV1!(...args);
        const end = performance.now() + 15;
        while (performance.now() < end) { /* model synchronous post-query normalization */ }
        return rows;
      },
    );
    try {
      await inner.insert([...projectCanonicalGraphScopedAuthorSealRowsV1(PAYLOAD, COORDINATE)]);
      await expect(new SyncAuthorSealStoreV1(capability).read(
        { coordinate: COORDINATE },
        { timeoutMs: 5 },
      )).rejects.toMatchObject({ name: 'TimeoutError' });
    } finally {
      await inner.close();
    }
  });

  it('keeps the deadline authoritative when a blocking dispatch rejects late', async () => {
    const backendError = new Error('backend rejected');
    const capability = certifiedExactStore(async () => {
      const end = performance.now() + 15;
      while (performance.now() < end) { /* model a blocking embedded adapter */ }
      throw backendError;
    });
    await expect(new SyncAuthorSealStoreV1(capability).read(
      { coordinate: COORDINATE },
      { timeoutMs: 5 },
    )).rejects.toMatchObject({ name: 'TimeoutError' });

    const earlyFailure = certifiedExactStore(async () => {
      throw backendError;
    });
    await expect(new SyncAuthorSealStoreV1(earlyFailure).read(
      { coordinate: COORDINATE },
      { timeoutMs: 1_000 },
    )).rejects.toBe(backendError);
  });

  it('keeps the deadline authoritative after strict seal decoding', async () => {
    const rows = projectCanonicalGraphScopedAuthorSealStoreRowsV1(PAYLOAD, COORDINATE);
    vi.spyOn(performance, 'now')
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(1)
      .mockReturnValueOnce(6);
    const capability = certifiedExactStore(vi.fn(async () => rows));
    await expect(new SyncAuthorSealStoreV1(capability).read(
      { coordinate: COORDINATE },
      { timeoutMs: 5 },
    )).rejects.toMatchObject({ name: 'TimeoutError' });
  });

  it('propagates caller cancellation through the certified capability', async () => {
    const controller = new AbortController();
    const capability = certifiedExactStore(async (
        _operation: Parameters<NonNullable<TripleStore['rfc64ExactBindingsReadV1']>>[0],
        options: Parameters<NonNullable<TripleStore['rfc64ExactBindingsReadV1']>>[1],
      ) => {
        controller.abort(new DOMException('caller stopped the read', 'AbortError'));
        options?.signal?.throwIfAborted();
        return [];
      });

    await expect(new SyncAuthorSealStoreV1(capability).read(
      { coordinate: COORDINATE },
      { timeoutMs: 1_000, signal: controller.signal },
    )).rejects.toMatchObject({ name: 'AbortError' });
  });
});

function certifiedExactStore(
  read: Rfc64ExactBindingsReadCapabilityV1['rfc64ExactBindingsReadV1'],
): TripleStore {
  return {
    rfc64ExactBindingsReadCertifiedV1: true,
    rfc64ExactBindingsReadV1: read,
  } as unknown as TripleStore;
}

async function rejected(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('expected promise to reject');
}
