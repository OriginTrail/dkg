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

// Called by the agent only after the receiver has released its apply lease.
export function notifyCatalogRefresh(agent: Pick<DKGAgent, 'eventBus'>, scope: Readonly<AuthorCatalogScopeV1>) {
  agent.eventBus.emit(DKGEvent.MEMORY_GRAPH_REFRESH, {
    contextGraphId: scope.contextGraphId, layers: ['swm'], operation: 'catalog_promotion', source: 'sync',
  });
}

export function peerPromotionQuery(peer: string) {
  if (!/^[a-zA-Z0-9]+$/.test(peer) || peer.toLowerCase() === 'unknown') throw new Error('Invalid local peer ID');
  return `PREFIX dkg: <http://dkg.io/ontology/>
PREFIX prov: <http://www.w3.org/ns/prov#>
PREFIX xsd: <http://www.w3.org/2001/XMLSchema#>
SELECT ?op (MIN(?date) AS ?ts) (MIN(?author) AS ?agent)
    (MIN(?name) AS ?subGraph) (MIN(STR(?asset)) AS ?subject)
    (MIN(STR(?ka)) AS ?ual) (MIN(STR(?v)) AS ?version)
    (COUNT(DISTINCT ?ka) AS ?kaCount) (COUNT(DISTINCT ?v) AS ?versionCount) WHERE {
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
} GROUP BY ?op ORDER BY DESC(?ts) ?op LIMIT 40`;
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

/** The local applied head pins the signed bucket and seal digest. A replicated
 * metadata assertion alone cannot manufacture a verified catalog promotion.
 * Read on demand so an upgrade or transient read failure needs no new head. */
export async function readPeerPromotions(
  agent: Reader, persistence: Rfc64PersistenceV1 | null | undefined, contextGraphId: string, callerAgentAddress?: string, signal?: AbortSignal,
): Promise<PeerPromotion[]> {
  const admitted = async () => {
    signal?.throwIfAborted();
    const authority = await agent.resolveContextGraphReadAuthority(contextGraphId, {
      callerAgentAddress, signal, allowSubscriptionFallback: false, authorityReadMode: 'finalized-index',
    });
    const scoped = await denyUnheldContextGraphRead(agent, contextGraphId, authority, { signal, accessDenied: 'error' });
    return admitScopedSharedMemoryRead(agent, contextGraphId, scoped, callerAgentAddress, signal, 'feed');
  };
  if (!contextGraphId || !await admitted()) return [];
  const result = await agent.query(peerPromotionQuery(agent.peerId), {
    [feedAdmission]: true, contextGraphId, callerAgentAddress, signal, accessDenied: 'error', priority: 'background', source: 'api.query', includeContextGraphPartitions: true, includeSharedMemoryMeta: true,
  }).catch(error => {
    if (error instanceof QueryAccessDeniedError) return null;
    throw error;
  });
  // An authoritative denial is distinct from an allowed but empty workspace.
  if (!result) return [];
  const events = new Map<string, PeerPromotion>();
  // An operation is the primary activity. A catalog can only fill an
  // absent assertion, never collapse distinct operations of the same KA.
  const published = new Set<string>();
  const identity = (author: string, ual: string, version: string) => JSON.stringify([author, ual, version]);
  for (const row of result.bindings ?? []) {
    const eventUri = term(row.op);
    const subjectUri = term(row.subject);
    const agentUri = term(row.agent);
    const publishedAt = term(row.ts);
    if (!eventUri || !subjectUri || !agentUri || !Number.isFinite(Date.parse(publishedAt))) continue;
    if (!term(row.subGraph) && term(row.kaCount) === '1' && term(row.versionCount) === '1') {
      published.add(identity(agentUri, term(row.ual), term(row.version)));
    }
    events.set(eventUri, { eventUri, subjectUri, agentUri, publishedAt, kind: 'promoted', subGraph: term(row.subGraph) || undefined });
  }
  if (persistence) {
    signal?.throwIfAborted();
    const candidates = await readRemoteCatalogSealsV1(persistence, agent.store, contextGraphId, signal,
      ({ scope, payload }) => !published.has(identity(toAgentDid(scope.authorAddress), payload.kaUal, String(payload.assertionVersion)))).catch(error => {
        signal?.throwIfAborted();
        if (!events.size) throw error;
        return [];
      });
    for (const { scope, row, payload } of candidates) {
      const agentUri = toAgentDid(scope.authorAddress);
      if (published.has(identity(agentUri, payload.kaUal, String(payload.assertionVersion)))) continue;
      const eventUri = 'urn:dkg:catalog-promotion:' + row.sealDigest;
      // A successor reissues the whole head. Never re-date older assets to
      // its issuance time or to the time the receiver happened to replay it.
      events.set(eventUri, { eventUri, kind: 'promoted', agentUri,
        subjectUri: payload.kaUal, publishedAt: payload.assertionFinalizedAt, timeSource: 'finalized' });
    }
  }
  signal?.throwIfAborted();
  if (events.size && !await admitted()) return [];
  return [...events.values()].sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt)
    || a.eventUri.localeCompare(b.eventUri)).slice(0, 40);
}
