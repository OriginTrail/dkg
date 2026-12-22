// SPDX-License-Identifier: Apache-2.0
import type { QueryEngine, QueryResult } from '@origintrail-official/dkg-query';
import { rdfLiteralBody } from '@origintrail-official/dkg-rdf-utils';
import { AGENT_REGISTRY_CONTEXT_GRAPH } from './profile.js';
import { AGENT_DATED_PEER_PREDICATE, ProfilePeerDates } from './agent-profile-updates.js';
import { MAX_AGENT_PEER_PAGE_SIZE } from './agent-peer-discovery.js';

const DKG = 'https://dkg.network/ontology#';

/** Sorts after every dated peer: a profile without a usable `dkg:lastSeen`. */
const UNDATED = Number.NEGATIVE_INFINITY;

const CURRENT_PEER_WINDOW = 4 * MAX_AGENT_PEER_PAGE_SIZE;
// Fail the whole read on overflow. Partial evidence can make an expired peer look current.
const MAX_PEER_EVIDENCE_ROWS = 8 * CURRENT_PEER_WINDOW;
const PEER_EVIDENCE_BYTES = 16 * 1024 * 1024;
const MAX_PROFILE_DATES = 1024;
const MAX_DATE_LENGTH = 1024;

function currentPeerQuery(addressMatch: string): string {
  const profile = `?agent a <${DKG}Agent> ; <${DKG}peerId> ?storedPeerId .
    ${addressMatch}
    FILTER(STRLEN(STR(?storedPeerId)) > 0)`;
  const evidence = `{ ?agent <${DKG}lastSeen> ?lastSeen }
    UNION { ?agent <${AGENT_DATED_PEER_PREDICATE}> ?date }
    FILTER(!BOUND(?date) || STRSTARTS(STR(?date), CONCAT(STR(?storedPeerId), " ")))`;
  const counted = `SELECT ?agent ?storedPeerId
    (IF(COUNT(DISTINCT ?date) + COUNT(DISTINCT ?lastSeen) > ${MAX_PROFILE_DATES}
      || MAX(STRLEN(COALESCE(STR(?date), STR(?lastSeen), ""))) > ${MAX_DATE_LENGTH}, "over", "") AS ?overflow)
    WHERE { ${profile} OPTIONAL { ${evidence} } }
    GROUP BY ?agent ?storedPeerId`;
  // Sort and deduplicate the lexical inputs before packing, so equivalent
  // aliases with a different insertion order share a row before LIMIT.
  return `SELECT DISTINCT (STR(?storedPeerId) AS ?peerId) ?overflow
    (GROUP_CONCAT(?dated; SEPARATOR="|") AS ?dates)
    (GROUP_CONCAT(?observed; SEPARATOR="|") AS ?seen)
    WHERE { SELECT DISTINCT ?agent ?storedPeerId ?overflow
      (COALESCE(ENCODE_FOR_URI(STR(?date)), "") AS ?dated)
      (COALESCE(ENCODE_FOR_URI(STR(?lastSeen)), "") AS ?observed)
      WHERE { { ${counted} } OPTIONAL { ${evidence} FILTER(?overflow = "") } }
      ORDER BY ?agent ?storedPeerId ?dated ?observed
    } GROUP BY ?agent ?storedPeerId ?overflow LIMIT ${MAX_PEER_EVIDENCE_ROWS + 1}`;
}

interface ProfileObservation {
  readonly peer: string;
  readonly rank: string;
  readonly observed: number;
}

function comparePeers(a: ProfileObservation, b: ProfileObservation): number {
  return a.peer === b.peer ? 0 : a.peer < b.peer ? -1 : 1;
}

// Each binding contains one complete subject/peer group. Only combine aliases
// after applying the dated-peer fallback independently to each subject.
function currentPeerWindow(rows: QueryResult['bindings'], nowMs: number): ProfileObservation[] {
  const peers = new Map<string, ProfileObservation>();
  const values = (term?: string) => {
    const joined = stripQuotes(term ?? '');
    return joined ? joined.split('|').filter(Boolean).map(decodeURIComponent) : [];
  };
  for (const row of rows) {
    if (stripQuotes(row.overflow ?? '') === 'over') throw new Error('Agent profile evidence exceeds the registry read budget');
    const peer = stripQuotes(row.peerId ?? '');
    if (!peer) continue;
    const before = peers.get(peer);
    const dates = new ProfilePeerDates(nowMs);
    for (const date of values(row.dates)) dates.observeDatedLexical(date);
    let rank = before?.rank ?? '';
    for (const seen of values(row.seen)) {
      dates.observeSeenLexical(seen);
      if (rank < seen) rank = seen;
    }
    const observed = Math.max(before?.observed ?? UNDATED, dates.forPeer(peer)?.ms ?? UNDATED);
    peers.set(peer, { peer, rank, observed });
  }
  const ranked = [...peers.values()];
  if (ranked.length > CURRENT_PEER_WINDOW) {
    ranked.sort((a, b) => a.rank === b.rank ? comparePeers(a, b) : a.rank > b.rank ? -1 : 1);
  }
  return ranked.slice(0, CURRENT_PEER_WINDOW);
}


function stripQuotes(term: string): string {
  return rdfLiteralBody(term, { plainQuoted: true }) ?? term;
}

interface CurrentPeerRead {
  addressMatch: string;
  nowMs: number;
  staleAfterMs: number;
  limit: number;
  signal?: AbortSignal;
  isLive?: (peerId: string) => boolean;
}

export async function currentPeerRegistry(engine: QueryEngine, options: CurrentPeerRead): Promise<string[]> {
  const { addressMatch, nowMs, staleAfterMs } = options;
  const queryOptions = {
    contextGraphId: AGENT_REGISTRY_CONTEXT_GRAPH, mergeAgentRegistry: true, signal: options.signal,
    maxResponseBytes: PEER_EVIDENCE_BYTES, maxMaterializedBytes: PEER_EVIDENCE_BYTES,
    maxLiteralHydrationBytes: PEER_EVIDENCE_BYTES,
  };
  options.signal?.throwIfAborted();
  const { bindings } = await engine.query(currentPeerQuery(addressMatch), queryOptions);
  if (bindings.length > MAX_PEER_EVIDENCE_ROWS) throw new Error('Agent peer evidence exceeds the registry read budget');
  options.signal?.throwIfAborted();
  return currentPeerWindow(bindings, nowMs)
    .filter(({ peer, observed }) => observed === UNDATED || nowMs - observed <= staleAfterMs || options.isLive?.(peer) === true)
    .sort((a, b) => b.observed - a.observed || comparePeers(a, b))
    .slice(0, options.limit)
    .map(({ peer }) => peer);
}
