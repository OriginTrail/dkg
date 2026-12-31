// SPDX-License-Identifier: Apache-2.0
import { assertSafeIri, contextGraphSharedMemoryMetaUri } from '@origintrail-official/dkg-core';
import type { TripleStore } from '@origintrail-official/dkg-storage';
import { DURABLE_DATA_SYNC_SESSION_TTL_MS } from '../durable-session.js';
import { stripMetadataLiteral } from '../metadata-literal.js';

const DKG = 'http://dkg.io/ontology/';
const REFERENCES: readonly string[] = [`${DKG}publicQuadsDigest`, `${DKG}publicSnapshotRef`];
const DIGEST = /^(?:sha256:)?([a-f0-9]{64})$/i;
const GRAPHS_PER_QUERY = 50;

interface ServedRow { readonly p: string; readonly o: string }

/**
 * Which context graph a shared-memory snapshot belongs to: every graph whose own shared-memory
 * metadata names it. Snapshots are stored by digest alone, so a request for one is answered only
 * for a context graph that it belongs to.
 *
 * A requester learns a digest from this node's metadata pages. The digests on those pages are
 * remembered for one sync session, also when the asset is published in the meantime, so the
 * requests that follow read nothing. The store is asked only about a digest no page has named.
 */
export function createSnapshotMembership(
  store: TripleStore,
  options: { readonly ttlMs?: number; readonly maxEntries?: number; readonly now?: () => number } = {},
) {
  const ttlMs = options.ttlMs ?? DURABLE_DATA_SYNC_SESSION_TTL_MS;
  const maxEntries = options.maxEntries ?? 20_000;
  const now = options.now ?? Date.now;
  /** Expiry by context graph and digest, oldest first. */
  const known = new Map<string, number>();
  const digestOf = (ref: string | undefined) => DIGEST.exec(ref?.trim() ?? '')?.[1]!.toLowerCase();
  const keyOf = (contextGraphId: string, digest: string) => `${contextGraphId}\u0000${digest}`;
  const remember = (contextGraphId: string, digest: string): void => {
    const key = keyOf(contextGraphId, digest);
    known.delete(key);
    known.set(key, now() + ttlMs);
    if (known.size > maxEntries) known.delete(known.keys().next().value!);
  };

  return {
    /** Remember the digests on a metadata page that is served for this context graph. */
    noteServedMetadata(contextGraphId: string, rows: readonly ServedRow[]): void {
      for (const row of rows) {
        if (!REFERENCES.includes(row.p)) continue;
        const digest = digestOf(stripMetadataLiteral(row.o));
        if (digest) remember(contextGraphId, digest);
      }
    },

    /** A `ref` that is no digest names no snapshot; the snapshot store itself refuses it. */
    async belongsTo(
      contextGraphId: string, ref: string, ownSubGraphs: () => Promise<readonly string[]>, signal?: AbortSignal,
    ): Promise<boolean> {
      const digest = digestOf(ref);
      if (digest === undefined) return true;
      const expiresAt = known.get(keyOf(contextGraphId, digest));
      if (expiresAt !== undefined && expiresAt > now()) return true;
      const spellings = [...new Set([ref, `sha256:${digest}`, digest])].map(value => JSON.stringify(value));
      const graphs = [undefined, ...await ownSubGraphs()]
        .map(name => assertSafeIri(contextGraphSharedMemoryMetaUri(contextGraphId, name)));
      for (let start = 0; start < graphs.length; start += GRAPHS_PER_QUERY) {
        // Whole triples of known graphs, so each is one lookup in the store's index. Each names its graph
        // itself: Blazegraph refuses a UNION that is all of a GRAPH block when that block is a branch of a UNION.
        const lookups = graphs.slice(start, start + GRAPHS_PER_QUERY).flatMap(graph =>
          REFERENCES.flatMap(p => spellings.map(o => `{ GRAPH <${graph}> { ?s <${p}> ${o} } }`)));
        const result = await store.query(`ASK { ${lookups.join(' UNION ')} }`, {
          signal, priority: 'background', source: 'sync.responder.snapshotMembership',
        });
        if (result.type !== 'boolean' || !result.value) continue;
        remember(contextGraphId, digest);
        return true;
      }
      return false;
    },
  };
}
