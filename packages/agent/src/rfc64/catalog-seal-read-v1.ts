// SPDX-License-Identifier: Apache-2.0
import {
  RFC64_AUTHOR_SEAL_READ_MAX_ROWS_V1, RFC64_AUTHOR_SEAL_READ_RESPONSE_BYTES_V1, RFC64_AUTHOR_SEAL_READ_ROW_CEILING_V1,
  computeCanonicalGraphScopedAuthorSealDigestV1, decodeCanonicalGraphScopedAuthorSealRenderedRowsV1,
  deriveCanonicalGraphScopedAuthorSealPlacementV1, type AuthorCatalogRowV1, type AuthorCatalogScopeV1,
  type CanonicalGraphScopedAuthorSealCoordinateV1, type Digest32V1,
} from '@origintrail-official/dkg-core';
import { readRenderedAuthorSealsV1, type Quad, type TripleStore } from '@origintrail-official/dkg-storage';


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

export async function readCatalogSeals(store: TripleStore, requests: SealRequest[], signal?: AbortSignal) {
  const targets = requests.map(request => ({ ...catalogSealLocation(request.scope, request.row), ...request }));
  const seals = await readRenderedAuthorSealsV1(store, targets.map(t => t.sealCoordinate), signal);
  return targets.flatMap(({ row, scope, sealSubject }) => {
    const payload = seals.get(sealSubject)?.payload;
    return payload && computeCanonicalGraphScopedAuthorSealDigestV1(payload) === row.sealDigest
      ? [{ payload, scope, row }] : [];
  });
}
