// SPDX-License-Identifier: Apache-2.0
import {
  DKGEvent, toAgentDid, type AuthorCatalogScopeV1,
} from '@origintrail-official/dkg-core';
import { verifyControlEnvelopeIssuerSignatureV1 } from '@origintrail-official/dkg-chain';
import { parseRdfLiteralTerm } from '@origintrail-official/dkg-rdf-utils';
import type { DKGAgent } from '../dkg-agent.js';
import type { Rfc64PersistenceV1 } from './persistence-v1.js';
import { loadExactAppliedCatalogRowsV1 } from './applied-catalog-authority-transition-v1.js';
import { loadRfc64OperationalAppliedHeadsV1 } from './catalog-operational-applied-heads-v1.js';
import { readCatalogSeal } from './catalog-seal-read-v1.js';
import { mapWithConcurrency } from '../map-with-concurrency.js';
import { admitContextGraphReadCaller } from '../context-graph-read-authority.js';

export interface PeerPromotion {
  eventUri: string;
  subjectUri: string;
  agentUri: string;
  publishedAt: string;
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
    (MIN(?name) AS ?subGraph) (MIN(STR(?asset)) AS ?subject) WHERE {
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
  }
  FILTER(STRENDS(STR(?g), "/_shared_memory_meta"))
} GROUP BY ?op ORDER BY DESC(?ts) ?op LIMIT 40`;
}

function term(value: unknown): string {
  if (typeof value !== 'string') return '';
  if (value.startsWith('"')) return parseRdfLiteralTerm(value)?.value ?? '';
  return value.replace(/^<(.+)>$/, '$1');
}

type Reader = Pick<DKGAgent, 'peerId' | 'store'> & {
  query: OmitThisParameter<DKGAgent['query']>;
  resolveContextGraphReadAuthority: OmitThisParameter<DKGAgent['resolveContextGraphReadAuthority']>;
  resolveSharedMemoryReadAdmission: OmitThisParameter<DKGAgent['resolveSharedMemoryReadAdmission']>;
  assertSharedMemoryQueryReadinessV1: OmitThisParameter<DKGAgent['assertSharedMemoryQueryReadinessV1']>;
  listLocalAgents(): readonly { agentAddress: string }[];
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
      callerAgentAddress, signal, allowSubscriptionFallback: false,
    });
    if (admitContextGraphReadCaller(authority, callerAgentAddress).outcome !== 'admitted') return false;
    const shared = await agent.resolveSharedMemoryReadAdmission(contextGraphId, {
      callerAgentAddress, signal, readAuthority: authority,
    });
    signal?.throwIfAborted();
    if (shared.outcome !== 'allowed') return false;
    agent.assertSharedMemoryQueryReadinessV1(contextGraphId, shared, authority, callerAgentAddress);
    return true;
  };
  if (!contextGraphId || !await admitted()) return [];
  const result = await agent.query(peerPromotionQuery(agent.peerId), {
    contextGraphId, callerAgentAddress, signal, priority: 'background', source: 'api.query', includeContextGraphPartitions: true, includeSharedMemoryMeta: true,
  });
  const events = new Map<string, PeerPromotion>();
  for (const row of result.bindings ?? []) {
    const eventUri = term(row.op);
    const subjectUri = term(row.subject);
    const agentUri = term(row.agent);
    const publishedAt = term(row.ts);
    if (!eventUri || !subjectUri || !agentUri || !Number.isFinite(Date.parse(publishedAt))) continue;
    events.set(eventUri, { eventUri, subjectUri, agentUri, publishedAt, kind: 'promoted', subGraph: term(row.subGraph) || undefined });
  }
  if (persistence) {
    const local = new Set(agent.listLocalAgents().map(a => a.agentAddress.toLowerCase()));
    signal?.throwIfAborted();
    const heads = await loadRfc64OperationalAppliedHeadsV1(persistence).catch(() => []);
    for (const { scope, verifiedHead } of heads) {
      signal?.throwIfAborted();
      if (scope.contextGraphId !== contextGraphId || scope.subGraphName !== null || local.has(scope.authorAddress.toLowerCase())) continue;
      // A corrupt or temporarily unavailable catalog must not hide other publishers.
      const rows = await loadExactAppliedCatalogRowsV1(
        persistence.controlObjects, verifiedHead, scope, verifyControlEnvelopeIssuerSignatureV1,
      ).catch(() => []);
      await mapWithConcurrency(rows, 4, async row => {
        signal?.throwIfAborted();
        const payload = await readCatalogSeal(agent.store, scope, row, signal).catch(() => null);
        signal?.throwIfAborted();
        if (!payload) return;
        const eventUri = 'urn:dkg:catalog-promotion:' + row.sealDigest;
        events.set(eventUri, { eventUri, kind: 'promoted', agentUri: toAgentDid(scope.authorAddress),
          subjectUri: payload.kaUal, publishedAt: payload.assertionFinalizedAt });
      });
    }
  }
  signal?.throwIfAborted();
  if (events.size && !await admitted()) return [];
  return [...events.values()].sort((a, b) => Date.parse(b.publishedAt) - Date.parse(a.publishedAt)
    || a.eventUri.localeCompare(b.eventUri)).slice(0, 40);
}
