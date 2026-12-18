// SPDX-License-Identifier: Apache-2.0
import {
  DKGEvent, QueryAccessDeniedError, toAgentDid, type AuthorCatalogScopeV1,
} from '@origintrail-official/dkg-core';
import { parseRdfLiteralTerm } from '@origintrail-official/dkg-rdf-utils';
import type { DKGAgent } from '../dkg-agent.js';
import type { Rfc64PersistenceV1 } from './persistence-v1.js';
import { readRemoteCatalogSealsV1 } from './catalog-live-seals-v1.js';
import { denyUnheldContextGraphRead } from '../unheld-context-graph-read.js';
import { feedAdmission } from '../agent-query-options.js';
import { admitScopedSharedMemoryRead, type ScopedSharedMemoryReader } from '../swm-read-admission.js';

export interface PeerPromotion {
  eventUri: string;
  subjectUri: string;
  agentUri: string;
  publishedAt: string;
  /** Legacy operation time is exact. A catalog-only seal carries only finalization. */
  timeSource?: 'finalized';
  subGraph?: string;
  kind: 'promoted';
}

// Synchronization releases the apply lease before settling. Diagnostics can
// fail after the head is durable, so a rejection alone cannot rule out a change.
export async function withCatalogRefresh<T>(
  agent: Pick<DKGAgent, 'eventBus'>, scope: Readonly<AuthorCatalogScopeV1>,
  synchronize: () => Promise<T>, isApplied: () => boolean,
): Promise<T> {
  const refresh = () => agent.eventBus.emit(DKGEvent.MEMORY_GRAPH_REFRESH, {
    contextGraphId: scope.contextGraphId, layers: ['swm'], operation: 'catalog_promotion', source: 'sync',
  });
  let result: T;
  try {
    result = await synchronize();
  } catch (error) {
    try {
      if (isApplied()) refresh();
    } catch { /* Preserve the original receiver error if recovery also fails. */ }
    throw error;
  }
  refresh();
  return result;
}

export function peerPromotionQuery(peer: string, keys?: readonly string[], window: 40 | 41 = 40) {
  if (!/^[a-zA-Z0-9]+$/.test(peer) || peer.toLowerCase() === 'unknown') throw new Error('Invalid local peer ID');
  const prefixes = `PREFIX dkg: <http://dkg.io/ontology/>
PREFIX prov: <http://www.w3.org/ns/prov#>
PREFIX xsd: <http://www.w3.org/2001/XMLSchema#>`;
  const display = keys ? 'DISTINCT' : `?op (MIN(?date) AS ?ts)
    (MIN(?name) AS ?subGraph) (MIN(STR(?asset)) AS ?subject)
    (COUNT(DISTINCT ?ka) AS ?kaCount) (COUNT(DISTINCT ?v) AS ?versionCount)`;
  const grouped = `SELECT ${display} (MIN(?author) AS ?agent)
    (MIN(STR(?ka)) AS ?ual) (MIN(STR(?v)) AS ?version) WHERE {
  GRAPH ?g {
    {
      ?op a dkg:WorkspaceOperation ; dkg:publisherPeerId ?peer .
      FILTER(!STRSTARTS(STR(?op), "urn:dkg:catalog-promotion:"))
      FILTER(STR(?peer) != "${peer}" && LCASE(STR(?peer)) != "unknown" && REGEX(STR(?peer), "^[a-zA-Z0-9]+$"))
      FILTER NOT EXISTS {
        ?op dkg:shareOperationId ?id .
        FILTER(STRSTARTS(STR(?id), "storage-ack-"))
      }
      FILTER(!REGEX(STR(?op), ":storage-ack-[^:]+$"))
    }
    ?op dkg:publishedAt ?rawDate ; prov:wasAttributedTo ?author ; ?relation ?asset .
    FILTER(?relation IN (dkg:kaUal, dkg:rootEntity))
    BIND(xsd:dateTime(STR(?rawDate)) AS ?date)
    FILTER(BOUND(?date))
    OPTIONAL { ?op dkg:subGraphName ?name }
    OPTIONAL { ?op dkg:kaUal ?ka ; dkg:assertionVersion ?v }
  }
  FILTER(STRENDS(STR(?g), "/_shared_memory_meta"))
 } GROUP BY ?op`;
  if (!keys) return `${prefixes}\n${grouped} ORDER BY DESC(?ts) ?op LIMIT ${window}`;
  // A match can be older than the displayed workspace window. Bound the
  // result by the candidate UALs, independent of repeated share count.
  const terms = keys.map(value => JSON.stringify(value)).join(', ');
  return `${prefixes}\n${grouped}
HAVING (COUNT(?name) = 0 && COUNT(DISTINCT ?ka) = 1 && COUNT(DISTINCT ?v) = 1
  && MIN(STR(?ka)) IN (${terms}))`;
}

function term(value: unknown): string {
  if (typeof value !== 'string') return '';
  if (value.startsWith('"')) return parseRdfLiteralTerm(value)?.value ?? '';
  return value.replace(/^<(.+)>$/, '$1');
}

type Reader = Pick<DKGAgent, 'peerId'> & Parameters<typeof denyUnheldContextGraphRead>[0] & ScopedSharedMemoryReader & {
  query: OmitThisParameter<DKGAgent['query']>;
  resolveContextGraphReadAuthority: OmitThisParameter<DKGAgent['resolveContextGraphReadAuthority']>;
};

export async function admitPromotionRead(
  agent: Reader, contextGraphId: string, callerAgentAddress?: string, signal?: AbortSignal,
): Promise<boolean> {
  signal?.throwIfAborted();
  const authority = await agent.resolveContextGraphReadAuthority(contextGraphId, {
    callerAgentAddress, signal, allowSubscriptionFallback: false, authorityReadMode: 'finalized-index',
  });
  const scoped = await denyUnheldContextGraphRead(agent, contextGraphId, authority, { signal, accessDenied: 'error' });
  return admitScopedSharedMemoryRead(agent, contextGraphId, scoped, callerAgentAddress, signal, 'feed');
}

/** The local applied head pins the signed bucket and seal digest. A replicated
 * metadata assertion alone cannot manufacture a verified catalog promotion.
 * Read on demand so an upgrade or transient read failure needs no new head. */
export async function readPeerPromotions(
  agent: Reader, persistence: Rfc64PersistenceV1 | null | undefined, contextGraphId: string, callerAgentAddress?: string, signal?: AbortSignal,
  completeness: 'partial' | 'complete' = 'partial',
  page?: { onPartial: () => void; chainEvidenceMode?: 'core-cache' | 'rpc-only' },
): Promise<PeerPromotion[]> {
  const admitted = () => admitPromotionRead(agent, contextGraphId, callerAgentAddress, signal);
  if (!contextGraphId || !await admitted()) return [];
  // The endpoint requests one lookahead row for the Overview overflow badge.
  const window = page ? 41 : 40;
  let unknown = false;
  const workspace = (keys?: readonly string[]) => agent.query(peerPromotionQuery(agent.peerId, keys, window), {
    [feedAdmission]: true, ...(page?.chainEvidenceMode && { chainEvidenceMode: page.chainEvidenceMode }), contextGraphId, callerAgentAddress, signal, accessDenied: 'error', priority: 'background', source: 'api.query', includeContextGraphPartitions: true, includeSharedMemoryMeta: true,
  }).catch(error => {
    if (error instanceof QueryAccessDeniedError) return null;
    throw error;
  });
  const result = await workspace();
  // An authoritative denial is distinct from an allowed but empty workspace.
  if (!result) return [];
  const events = new Map<string, PeerPromotion>();
  // An operation is the primary activity. A catalog can only fill an
  // absent assertion, never collapse distinct operations of the same KA.
  const published = new Set<string>();
  // UALs already identify the author. A workspace operation may have
  // been relayed by a different signer from the catalog seal's writer.
  const identity = (ual: string, version: string) => JSON.stringify([ual, version]);
  for (const row of result.bindings ?? []) {
    const eventUri = term(row.op);
    const subjectUri = term(row.subject);
    const agentUri = term(row.agent);
    const publishedAt = term(row.ts);
    if (!eventUri || !subjectUri || !agentUri || !Number.isFinite(Date.parse(publishedAt))) continue;
    if (!term(row.subGraph) && term(row.kaCount) === '1' && term(row.versionCount) === '1') {
      published.add(identity(term(row.ual), term(row.version)));
    }
    events.set(eventUri, { eventUri, subjectUri, agentUri, publishedAt, kind: 'promoted', subGraph: term(row.subGraph) || undefined });
  }
  if (persistence) {
    signal?.throwIfAborted();
    let denied = false;
    const candidates = await readRemoteCatalogSealsV1(persistence, agent.store, contextGraphId, signal,
      async batch => {
        const key = ({ payload }: typeof batch[number]) =>
          identity(payload.kaUal, String(payload.assertionVersion));
        const unmatched = batch.filter(entry => !published.has(key(entry)));
        if (!unmatched.length || (result.bindings?.length ?? 0) < window) return unmatched;
        const matches = await workspace(unmatched.map(({ payload }) => payload.kaUal));
        if (!matches) { denied = true; throw new QueryAccessDeniedError(); }
        const older = new Set(matches.bindings?.map(row => identity(term(row.ual), term(row.version))));
        return unmatched.filter(entry => !older.has(key(entry)));
      }, completeness, window, page && (() => { unknown = true; })).catch(error => {
        signal?.throwIfAborted();
        if (denied) return [];
        if (completeness === 'complete') throw Object.assign(new Error('Catalog snapshot incomplete', { cause: error }), {
          code: 'CATALOG_HEAD_UNAVAILABLE',
        });
        if (!events.size) throw error;
        return [];
      });
    if (denied) return [];
    for (const { scope, row, payload } of candidates) {
      const agentUri = toAgentDid(scope.authorAddress);
      if (published.has(identity(payload.kaUal, String(payload.assertionVersion)))) continue;
      const eventUri = 'urn:dkg:catalog-promotion:' + row.sealDigest;
      // A successor reissues the whole head. Never re-date older assets to
      // its issuance time or to the time the receiver happened to replay it.
      events.set(eventUri, { eventUri, kind: 'promoted', agentUri,
        subjectUri: payload.kaUal, publishedAt: payload.assertionFinalizedAt, timeSource: 'finalized' });
    }
  }
  signal?.throwIfAborted();
  if (events.size && !await admitted()) return [];
  if (unknown) {
    if (!events.size) throw Object.assign(new Error('Applied catalog head unavailable'), { code: 'CATALOG_HEAD_UNAVAILABLE' });
    page?.onPartial();
  }
  return [...events.values()].sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt)
    || a.eventUri.localeCompare(b.eventUri)).slice(0, window);
}
