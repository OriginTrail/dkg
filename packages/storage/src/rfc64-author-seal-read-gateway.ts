import {
  compileRfc64AuthorSealReadOperationV1,
  decodeCanonicalGraphScopedAuthorSealRowsV1,
  decodeCanonicalGraphScopedAuthorSealRenderedRowsV1,
  Rfc64AuthorSealReadManifestErrorV1,
  type CanonicalGraphScopedAuthorSealCoordinateV1,
  type DecodedCanonicalGraphScopedAuthorSealRowsV1,
} from '@origintrail-official/dkg-core';

import {
  runRfc64ClosedBindingsReadV1,
  snapshotRfc64ClosedBindingsReadOptionsV1,
} from './rfc64-closed-bindings-read-runner.js';
import {
  isRfc64ExactBindingsReadCapabilityV1,
  Rfc64ExactBindingsReadResultErrorV1,
  type Rfc64ExactBindingsReadCapabilityV1,
} from './rfc64-exact-bindings-read-capability.js';
import { isStoreResponseTooLargeError } from './http-response-limit.js';
import { findTripleStoreCapability, type Quad, type TripleStore } from './triple-store.js';

export const MAX_RFC64_AUTHOR_SEAL_READ_TIMEOUT_MS_V1 = 30_000;

export interface Rfc64AuthorSealReadRequestV1 {
  readonly coordinate: CanonicalGraphScopedAuthorSealCoordinateV1;
}

export interface Rfc64AuthorSealReadOptionsV1 {
  readonly timeoutMs: number;
  readonly signal?: AbortSignal;
}

export type Rfc64AuthorSealReadResultV1 =
  | { readonly kind: 'absent' }
  | {
      readonly kind: 'seal';
      readonly decoded: DecodedCanonicalGraphScopedAuthorSealRowsV1;
    };

export type Rfc64AuthorSealReadGatewayErrorCodeV1 =
  | 'rfc64-author-seal-read-capability'
  | 'rfc64-author-seal-read-request'
  | 'rfc64-author-seal-read-options'
  | 'rfc64-author-seal-read-result';

export class Rfc64AuthorSealReadGatewayErrorV1 extends Error {
  constructor(
    readonly code: Rfc64AuthorSealReadGatewayErrorCodeV1,
    message: string,
    options: ErrorOptions = {},
  ) {
    super(`[${code}] ${message}`, options);
    this.name = 'Rfc64AuthorSealReadGatewayErrorV1';
  }
}

/** Narrow post-commit author-seal read; callers never receive raw SPARQL. */
export class SyncAuthorSealStoreV1 {
  private readonly capability: Rfc64ExactBindingsReadCapabilityV1;

  constructor(store: TripleStore) {
    const capability = findTripleStoreCapability(
      store,
      isRfc64ExactBindingsReadCapabilityV1,
    );
    if (!capability) {
      fail(
        'rfc64-author-seal-read-capability',
        'triple store has no certified RFC-64 author-seal read capability',
      );
    }
    this.capability = capability;
  }

  async read(
    input: unknown,
    options: Rfc64AuthorSealReadOptionsV1,
  ): Promise<Rfc64AuthorSealReadResultV1> {
    let operation;
    try {
      operation = compileRfc64AuthorSealReadOperationV1(input);
    } catch (cause) {
      if (cause instanceof Rfc64AuthorSealReadManifestErrorV1) {
        fail('rfc64-author-seal-read-request', cause.message, cause);
      }
      throw cause;
    }
    const readOptions = snapshotOptions(options);
    try {
      const decoded = await runRfc64ClosedBindingsReadV1({
        options: readOptions,
        deadlineLabel: 'RFC-64 author-seal read',
        dispatch: (signal) => this.capability.rfc64ExactBindingsReadV1(
          operation,
          { signal },
        ),
        decode: (rows) => decodeCanonicalGraphScopedAuthorSealRowsV1(
          rows,
          operation.coordinate,
        ),
      });
      return decoded === undefined
        ? Object.freeze({ kind: 'absent' })
        : Object.freeze({ kind: 'seal', decoded });
    } catch (cause) {
      if (cause instanceof Rfc64ExactBindingsReadResultErrorV1) {
        fail('rfc64-author-seal-read-result', cause.message, cause);
      }
      throw cause;
    }
  }
}

function snapshotOptions(input: unknown): Rfc64AuthorSealReadOptionsV1 {
  return snapshotRfc64ClosedBindingsReadOptionsV1(
    input,
    MAX_RFC64_AUTHOR_SEAL_READ_TIMEOUT_MS_V1,
    'RFC-64 author-seal read options',
    (message, cause) => fail('rfc64-author-seal-read-options', message, cause),
  ) as Rfc64AuthorSealReadOptionsV1;
}

function fail(
  code: Rfc64AuthorSealReadGatewayErrorCodeV1,
  message: string,
  cause?: unknown,
): never {
  throw new Rfc64AuthorSealReadGatewayErrorV1(
    code,
    message,
    cause === undefined ? {} : { cause },
  );
}

export const MAX_RENDERED_SEAL_BATCH_V1 = 24;

/** Best-effort presentation read. All placements, budgets and row validation
 * come from the same manifest as exact reads. Never used as a rollback image. */
export async function readRenderedAuthorSealBatchV1(
  store: TripleStore, coordinates: readonly CanonicalGraphScopedAuthorSealCoordinateV1[], signal?: AbortSignal,
): Promise<ReadonlyMap<string, DecodedCanonicalGraphScopedAuthorSealRowsV1>> {
  signal?.throwIfAborted();
  if (!coordinates.length || coordinates.length > MAX_RENDERED_SEAL_BATCH_V1) {
    throw new RangeError('Invalid author seal batch size');
  }
  return readPlannedBatch(store, coordinates.map(coordinate => compileRfc64AuthorSealReadOperationV1({ coordinate })), signal);
}

type Operation = ReturnType<typeof compileRfc64AuthorSealReadOperationV1>;
async function readPlannedBatch(store: TripleStore, operations: Operation[], signal?: AbortSignal) {
  const { graphIri, maximumRowCount, responseByteCeiling } = operations[0]!;
  if (operations.some(op => op.graphIri !== graphIri)) throw new Error('Expected a single author seal graph');
  const decoded = new Map<string, DecodedCanonicalGraphScopedAuthorSealRowsV1>();
  async function read(batch: typeof operations): Promise<void> {
    signal?.throwIfAborted();
    const subjects = new Map<string, Quad[]>(batch.map(op => [op.subjectIri, []]));
    const limit = subjects.size * maximumRowCount;
    const values = [...subjects.keys()].map(s => '<' + s + '>').join(' ');
    const result = await store.query(
      `SELECT ?s ?p ?o WHERE { VALUES ?s { ${values} } GRAPH <${graphIri}> { ?s ?p ?o } } LIMIT ${limit + 1}`,
      { source: 'peer-promotions', priority: 'background', signal, maxResponseBytes: subjects.size * responseByteCeiling },
    ).catch(error => {
      signal?.throwIfAborted();
      if (isStoreResponseTooLargeError(error)) return 'overflow' as const;
      throw error;
    });
    signal?.throwIfAborted();
    if (result !== 'overflow' && result.type !== 'bindings') throw new Error('Expected author seal bindings');
    // Isolate oversized subjects for byte overflow as well as truncated rows.
    if (result === 'overflow' || result.bindings.length > limit) {
      if (subjects.size === 1) return;
      const mid = Math.ceil(batch.length / 2);
      await read(batch.slice(0, mid));
      await read(batch.slice(mid));
      return;
    }
    for (const { s, p, o } of result.bindings) {
      const rows = subjects.get(s);
      if (!rows) continue;
      if (typeof p !== 'string' || typeof o !== 'string') subjects.delete(s);
      else rows.push({ subject: s, predicate: p, object: o, graph: graphIri });
    }
    for (const { subjectIri, coordinate, minimumRowCount } of batch) {
      const rows = subjects.get(subjectIri);
      if (!rows || rows.length < minimumRowCount || rows.length > maximumRowCount) continue;
      try { decoded.set(subjectIri, decodeCanonicalGraphScopedAuthorSealRenderedRowsV1(rows, coordinate)); }
      catch { /* A corrupt subject cannot hide healthy neighbours. */ }
    }
  }
  await read(operations);
  return decoded;
}

/** Plan physical graph-local batches here so every caller shares the same
 * row, byte and concurrency bounds. Splits stay inside their worker. */
export async function readRenderedAuthorSealsV1(
  store: TripleStore, coordinates: readonly CanonicalGraphScopedAuthorSealCoordinateV1[], signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const operations = coordinates.map(coordinate => compileRfc64AuthorSealReadOperationV1({ coordinate }));
  const groups = new Map<string, Map<string, Operation>>();
  for (const operation of operations) {
    const group = groups.get(operation.graphIri) ?? new Map<string, Operation>();
    group.set(operation.subjectIri, operation);
    groups.set(operation.graphIri, group);
  }
  const batches: Operation[][] = [];
  for (const group of groups.values()) {
    const unique = [...group.values()];
    for (let i = 0; i < unique.length; i += MAX_RENDERED_SEAL_BATCH_V1) {
      batches.push(unique.slice(i, i + MAX_RENDERED_SEAL_BATCH_V1));
    }
  }
  let failure: unknown;
  const decoded = new Map<string, DecodedCanonicalGraphScopedAuthorSealRowsV1>();
  let next = 0;
  async function worker() {
    while (next < batches.length) {
      signal?.throwIfAborted();
      try {
        const rows = await readPlannedBatch(store, batches[next++]!, signal);
        for (const [subject, seal] of rows) decoded.set(subject, seal);
      } catch (error) {
        signal?.throwIfAborted();
        failure = error ?? new Error('Author seal read failed');
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, batches.length) }, worker));
  signal?.throwIfAborted();
  // Missing rows are a valid empty feed. A read failure with no healthy
  // result must leave the caller's previous successful view intact.
  if (failure !== undefined && decoded.size === 0) throw failure;
  return operations.map(op => decoded.get(op.subjectIri));
}
