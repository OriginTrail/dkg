// SPDX-License-Identifier: Apache-2.0
import {
  computeCanonicalGraphScopedAuthorSealDigestV1, decodeCanonicalGraphScopedAuthorSealRenderedRowsV1,
  deriveCanonicalGraphScopedAuthorSealPlacementV1, type AuthorCatalogRowV1, type AuthorCatalogScopeV1,
  type CanonicalGraphScopedAuthorSealCoordinateV1, type Digest32V1,
} from '@origintrail-official/dkg-core';
import type { Quad, TripleStore } from '@origintrail-official/dkg-storage';

const MAX_TRANSITION_SEAL_SUBJECT_ROWS_V1 = 15;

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

export async function readCatalogSeal(
  store: TripleStore, scope: Readonly<AuthorCatalogScopeV1>, row: Readonly<AuthorCatalogRowV1>, signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const location = catalogSealLocation(scope, row);
  const rows = await readExactSealSubjectRowsV1(store, location.sealMetaGraph, location.sealSubject, 'peer-promotions', signal);
  return verifiedSealPayload(rows, { ...location, sealDigest: row.sealDigest });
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
      + `ORDER BY ?p ?o LIMIT ${MAX_TRANSITION_SEAL_SUBJECT_ROWS_V1 + 1}`,
    { source, ...(signal ? { signal, priority: 'background' as const } : {}), maxResponseBytes: 64 * 1024 },
  );
  if (result.type !== 'bindings' || result.bindings.length > MAX_TRANSITION_SEAL_SUBJECT_ROWS_V1) {
    throw new Error('exact transition seal subject exceeds its bounded row contract');
  }
  return Object.freeze(result.bindings.map((row) => {
    if (typeof row.p !== 'string' || typeof row.o !== 'string') {
      throw new Error('exact transition seal subject row is incomplete');
    }
    return Object.freeze({ subject, predicate: row.p, object: row.o, graph: metaGraph });
  }));
}
