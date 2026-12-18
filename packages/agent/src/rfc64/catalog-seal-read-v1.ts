// SPDX-License-Identifier: Apache-2.0
import {
  computeCanonicalGraphScopedAuthorSealDigestV1, decodeCanonicalGraphScopedAuthorSealRenderedRowsV1,
  deriveCanonicalGraphScopedAuthorSealPlacementV1, type AuthorCatalogRowV1, type AuthorCatalogScopeV1,
  type CanonicalGraphScopedAuthorSealCoordinateV1, type Digest32V1,
} from '@origintrail-official/dkg-core';
import { mapWithConcurrency } from '../map-with-concurrency.js';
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

type SealRequest = { scope: Readonly<AuthorCatalogScopeV1>; row: Readonly<AuthorCatalogRowV1> };
type SealTarget = SealRequest & ReturnType<typeof catalogSealLocation>;
const SUBJECTS_PER_READ = 24;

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
    const graph = targets[0].sealMetaGraph;
    const subjects = new Map<string, Quad[]>(targets.map(t => [t.sealSubject, []]));
    const limit = subjects.size * MAX_TRANSITION_SEAL_SUBJECT_ROWS_V1;
    const values = [...subjects.keys()].map(s => '<' + s + '>').join(' ');
    const result = await store.query(
      `SELECT ?s ?p ?o WHERE { VALUES ?s { ${values} } GRAPH <${graph}> { ?s ?p ?o } } LIMIT ${limit + 1}`,
      { source: 'peer-promotions', priority: 'background', signal, maxResponseBytes: subjects.size * 64 * 1024 },
    ).catch(() => null);
    signal?.throwIfAborted();
    if (result?.type !== 'bindings') return;
    if (result.bindings.length > limit) {
      if (targets.length === 1) return;
      const mid = Math.ceil(targets.length / 2);
      await read(targets.slice(0, mid));
      await read(targets.slice(mid));
      return;
    }
    for (const { s, p, o } of result.bindings) {
      const rows = subjects.get(s);
      if (!rows) continue;
      if (typeof p !== 'string' || typeof o !== 'string') subjects.delete(s);
      else rows.push({ subject: s, predicate: p, object: o, graph });
    }
    for (const { row, scope, sealCoordinate, sealSubject } of targets) {
      const rows = subjects.get(sealSubject);
      if (!rows || rows.length > MAX_TRANSITION_SEAL_SUBJECT_ROWS_V1) continue;
      try {
        const payload = verifiedSealPayload(rows, { sealCoordinate, sealDigest: row.sealDigest });
        if (payload) verified.push({ payload, scope, row });
      } catch { /* skip only this corrupt subject */ }
    }
  }
  await mapWithConcurrency(batches, 4, read);
  return verified;
}
