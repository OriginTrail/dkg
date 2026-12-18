// SPDX-License-Identifier: Apache-2.0
import {
  RFC64_AUTHOR_SEAL_READ_MAX_ROWS_V1, RFC64_AUTHOR_SEAL_READ_RESPONSE_BYTES_V1, RFC64_AUTHOR_SEAL_READ_ROW_CEILING_V1,
  computeCanonicalGraphScopedAuthorSealDigestV1, decodeCanonicalGraphScopedAuthorSealRenderedRowsV1,
  deriveCanonicalGraphScopedAuthorSealPlacementV1, type AuthorCatalogRowV1, type AuthorCatalogScopeV1,
  type CanonicalGraphScopedAuthorSealCoordinateV1, type Digest32V1,
} from '@origintrail-official/dkg-core';
import { mapWithConcurrency } from '../map-with-concurrency.js';
import { MAX_RENDERED_SEAL_BATCH_V1, readRenderedAuthorSealBatchV1, type Quad, type TripleStore } from '@origintrail-official/dkg-storage';


export function catalogSealLocation(scope: Readonly<AuthorCatalogScopeV1>, row: Readonly<AuthorCatalogRowV1>) {
  const sealCoordinate = Object.freeze({
    contextGraphId: scope.contextGraphId, subGraphName: scope.subGraphName,
    authorAddress: scope.authorAddress, assertionCoordinate: row.assertionCoordinate,
  });
  const placement = deriveCanonicalGraphScopedAuthorSealPlacementV1(sealCoordinate);
  return { sealCoordinate, sealMetaGraph: placement.metaGraph, sealSubject: placement.subject };
}

export function verifiedSealPayload(
  rows: readonly Readonly<Quad>[],
  expected: { sealCoordinate: CanonicalGraphScopedAuthorSealCoordinateV1; sealDigest: Digest32V1 },
) {
  if (!rows.length) return null;
  const { payload } = decodeCanonicalGraphScopedAuthorSealRenderedRowsV1(rows, expected.sealCoordinate);
  return computeCanonicalGraphScopedAuthorSealDigestV1(payload) === expected.sealDigest ? payload : null;
}

export async function readExactSealSubjectRowsV1(
  store: TripleStore,
  metaGraph: string,
  subject: string,
  source: string,
  signal?: AbortSignal,
): Promise<readonly Readonly<Quad>[]> {
  const result = await store.query(
    `SELECT ?p ?o WHERE { GRAPH <${metaGraph}> { <${subject}> ?p ?o } } `
      + `ORDER BY ?p ?o LIMIT ${RFC64_AUTHOR_SEAL_READ_ROW_CEILING_V1}`,
    { source, ...(signal ? { signal, priority: 'background' as const } : {}), maxResponseBytes: RFC64_AUTHOR_SEAL_READ_RESPONSE_BYTES_V1 },
  );
  if (result.type !== 'bindings' || result.bindings.length > RFC64_AUTHOR_SEAL_READ_MAX_ROWS_V1) {
    throw new Error('exact transition seal subject exceeds its bounded row contract');
  }
  return Object.freeze(result.bindings.map((row) => {
    if (typeof row.p !== 'string' || typeof row.o !== 'string') {
      throw new Error('exact transition seal subject row is incomplete');
    }
    return Object.freeze({ subject, predicate: row.p, object: row.o, graph: metaGraph });
  }));
}

type SealRequest = { scope: Readonly<AuthorCatalogScopeV1>; row: Readonly<AuthorCatalogRowV1> };
type SealTarget = SealRequest & ReturnType<typeof catalogSealLocation>;
const SUBJECTS_PER_READ = MAX_RENDERED_SEAL_BATCH_V1;

/** One bounded queue across all authors. A malformed subject cannot displace a
 * healthy neighbour. On overflow split the batch instead of trusting a prefix. */
export async function readCatalogSeals(store: TripleStore, requests: SealRequest[], signal?: AbortSignal) {
  const groups = new Map<string, SealTarget[]>();
  for (const request of requests) {
    const location = catalogSealLocation(request.scope, request.row);
    const list = groups.get(location.sealMetaGraph) ?? [];
    list.push({ ...location, ...request });
    groups.set(location.sealMetaGraph, list);
  }
  const batches: SealTarget[][] = [];
  for (const entries of groups.values()) {
    for (let i = 0; i < entries.length; i += SUBJECTS_PER_READ) batches.push(entries.slice(i, i + SUBJECTS_PER_READ));
  }
  const verified: Array<{ scope: SealRequest['scope']; row: SealRequest['row']; payload: NonNullable<ReturnType<typeof verifiedSealPayload>> }> = [];
  async function read(targets: SealTarget[]): Promise<void> {
    signal?.throwIfAborted();
    const seals = await readRenderedAuthorSealBatchV1(store, targets.map(t => t.sealCoordinate), signal);
    for (const { row, scope, sealSubject } of targets) {
      const payload = seals.get(sealSubject)?.payload;
      if (payload && computeCanonicalGraphScopedAuthorSealDigestV1(payload) === row.sealDigest) {
        verified.push({ payload, scope, row });
      }
    }
  }
  await mapWithConcurrency(batches, 4, read);
  return verified;
}
