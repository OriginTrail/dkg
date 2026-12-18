// SPDX-License-Identifier: Apache-2.0
import {
  contextGraphDataUri, contextGraphSharedMemoryMetaUri, DKGEvent, QueryAccessDeniedError, toAgentDid, type AuthorCatalogScopeV1,
} from '@origintrail-official/dkg-core';
import { parseRdfLiteralTerm } from '@origintrail-official/dkg-rdf-utils';
import type { DKGAgent } from '../dkg-agent.js';
import type { Rfc64PersistenceV1 } from './persistence-v1.js';
import { readRemoteCatalogSealsV1 } from './catalog-live-seals-v1.js';
import { denyUnheldContextGraphRead } from '../unheld-context-graph-read.js';
import { assertPublicSnapshotQueryTrust } from '../public-snapshot-evidence.js';
import { feedAdmission } from '../agent-query-options.js';
import { admitScopedSharedMemoryRead, type ScopedSharedMemoryReader } from '../swm-read-admission.js';

export interface PeerPromotion {
  eventUri: string;
  shareOperationId?: string;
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

export function peerPromotionQuery(peer: string, contextGraphId: string, keys?: readonly (readonly [string, string])[], window: 40 | 41 = 40) {
  if (!/^[a-zA-Z0-9]+$/.test(peer) || peer.toLowerCase() === 'unknown') throw new Error('Invalid local peer ID');
  const prefixes = `PREFIX dkg: <http://dkg.io/ontology/>
PREFIX prov: <http://www.w3.org/ns/prov#>
PREFIX xsd: <http://www.w3.org/2001/XMLSchema#>`;
  const display = keys ? 'DISTINCT' : `?g ?op (MIN(?date) AS ?ts) (MIN(STR(?share)) AS ?shareOperationId) (COUNT(DISTINCT ?share) AS ?shareCount)
    (MIN(STR(?asset)) AS ?subject)
    (COUNT(DISTINCT ?ka) AS ?kaCount) (COUNT(DISTINCT ?v) AS ?versionCount) (MIN(?author) AS ?agent)`;
  const grouped = `SELECT ${display}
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
    OPTIONAL { ?op dkg:shareOperationId ?share }
    ?op dkg:publishedAt ?rawDate ; prov:wasAttributedTo ?author ; ?relation ?asset .
    FILTER(?relation IN (dkg:kaUal, dkg:rootEntity, dkg:entity))
    BIND(xsd:dateTime(STR(?rawDate)) AS ?date)
    FILTER(BOUND(?date))
    OPTIONAL { ?op dkg:kaUal ?ka ; dkg:assertionVersion ?v }
  }
  ${keys ? `FILTER(STR(?g) = ${JSON.stringify(contextGraphSharedMemoryMetaUri(contextGraphId))})`
    : 'FILTER(STRENDS(STR(?g), "/_shared_memory_meta"))'}
 } GROUP BY ?g ?op`;
  if (!keys) return `${prefixes}\n${grouped} ORDER BY DESC(?ts) ?op ?g LIMIT ${window}`;
  // Filter after grouping so a second version cannot be hidden by the
  // lookup. Project only the pair, regardless of author or share count.
  const pairs = keys.map(([ual, version]) =>
    `(MIN(STR(?ka)) = ${JSON.stringify(ual)} && MIN(STR(?v)) = ${JSON.stringify(version)})`);
  return `${prefixes}\n${grouped}
HAVING (COUNT(DISTINCT ?ka) = 1 && COUNT(DISTINCT ?v) = 1
  && (${pairs.join(' || ') || 'false'}))`;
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
): Promise<PeerPromotion[]> {
  return (await readPeerPromotionPage(agent, persistence, contextGraphId, callerAgentAddress, signal,
    { window: 40, completeness, allowUnknownScope: false })).events;
}

export async function readPeerPromotionPage(
  agent: Reader, persistence: Rfc64PersistenceV1 | null | undefined, contextGraphId: string,
  callerAgentAddress: string | undefined, signal: AbortSignal | undefined,
  options: { window: 40 | 41; completeness: 'partial' | 'complete'; allowUnknownScope: boolean;
    chainEvidenceMode?: 'core-cache' | 'rpc-only' },
): Promise<{ events: PeerPromotion[]; retryable?: true }> {
  const { window, completeness, chainEvidenceMode, allowUnknownScope } = options;
  const admitted = () => admitPromotionRead(agent, contextGraphId, callerAgentAddress, signal);
  if (!contextGraphId || !await admitted()) return { events: [] };
  let unknown = false;
  const workspace = (keys?: readonly (readonly [string, string])[]) => agent.query(peerPromotionQuery(agent.peerId, contextGraphId, keys, window), {
    [feedAdmission]: true, ...(chainEvidenceMode && { chainEvidenceMode }), contextGraphId, callerAgentAddress, signal, accessDenied: 'error', priority: 'background', source: 'api.query', includeContextGraphPartitions: true, includeSharedMemoryMeta: true,
  }).catch(error => {
    if (error instanceof QueryAccessDeniedError) return null;
    throw error;
  });
  const result = await workspace();
  // An authoritative denial is distinct from an allowed but empty workspace.
  if (!result) return { events: [] };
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
    // Scope comes from the registered metadata partition, including legacy
    // operations without a subGraphName or with an inconsistent label.
    const graph = term(row.g);
    const subGraph = graph && graph !== contextGraphSharedMemoryMetaUri(contextGraphId)
      ? graph.slice(contextGraphDataUri(contextGraphId).length + 1, -'/_shared_memory_meta'.length) : undefined;
    if (!subGraph && term(row.kaCount) === '1' && term(row.versionCount) === '1') {
      published.add(identity(term(row.ual), term(row.version)));
    }
    const shareOperationId = term(row.shareCount) === '1' ? term(row.shareOperationId) : undefined;
    events.set(JSON.stringify([graph, eventUri]), { eventUri, subjectUri, agentUri, publishedAt, kind: 'promoted',
      ...(shareOperationId && { shareOperationId }), subGraph });
  }
  if (persistence) {
    signal?.throwIfAborted();
    const catalog = await readRemoteCatalogSealsV1(persistence, agent.store, contextGraphId, signal,
      async batch => {
        const key = ({ payload }: typeof batch[number]) =>
          identity(payload.kaUal, String(payload.assertionVersion));
        const unmatched = batch.filter(entry => !published.has(key(entry)));
        if (!unmatched.length || (result.bindings?.length ?? 0) < window) return { rows: unmatched };
        const matches = await workspace(unmatched.map(({ payload }) => [payload.kaUal, String(payload.assertionVersion)] as const));
        if (!matches) return { denied: true, rows: [] };
        const older = new Set(matches.bindings?.map(row => identity(term(row.ual), term(row.version))));
        return { rows: unmatched.filter(entry => !older.has(key(entry))) };
      }, window).catch((error): Awaited<ReturnType<typeof readRemoteCatalogSealsV1>> => ({
        rows: [], unknownScope: false, failure: error ?? new Error('Catalog read failed'),
      }));
    signal?.throwIfAborted();
    if (catalog.denied) return { events: [] };
    const failure = catalog.failure ?? (catalog.unknownScope && !allowUnknownScope
      ? Object.assign(new Error('Applied catalog head unavailable'), { code: 'CATALOG_HEAD_UNAVAILABLE' }) : undefined);
    if (failure !== undefined) {
      if ((failure as { code?: string }).code === 'CORE_CACHE_QUERY_TRUST_REQUIRED') throw failure;
      if (completeness === 'complete') throw Object.assign(new Error('Catalog snapshot incomplete', { cause: failure }), {
        code: 'CATALOG_HEAD_UNAVAILABLE',
      });
      if (!events.size && !catalog.rows.length) throw failure;
    }
    unknown = catalog.unknownScope;
    for (const { scope, row, payload } of catalog.rows) {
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
  // The scoped workspace query checked snapshot trust before reading.
  // An import can start during the subsequent seal and admission reads.
  if (events.size && !await admitted()) return { events: [] };
  await assertPublicSnapshotQueryTrust(agent.store, contextGraphId, chainEvidenceMode, { signal });
  signal?.throwIfAborted();
  if (unknown) {
    if (!events.size) throw Object.assign(new Error('Applied catalog head unavailable'), { code: 'CATALOG_HEAD_UNAVAILABLE' });
  }
  const rows = [...events.values()].sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt)
    || a.eventUri.localeCompare(b.eventUri)
    || (a.subGraph ?? '').localeCompare(b.subGraph ?? '')).slice(0, window);
  return unknown ? { events: rows, retryable: true } : { events: rows };
}
