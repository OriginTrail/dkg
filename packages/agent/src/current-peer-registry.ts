// SPDX-License-Identifier: Apache-2.0
import { escapeSparqlLiteral } from '@origintrail-official/dkg-core';
import type { QueryEngine, QueryResult } from '@origintrail-official/dkg-query';
import { rdfLiteralBody } from '@origintrail-official/dkg-rdf-utils';
import { AGENT_REGISTRY_CONTEXT_GRAPH, AGENT_REGISTRY_GRAPH } from './profile.js';
import { AGENT_DATED_PEER_PREDICATE, ProfilePeerDates } from './agent-profile-updates.js';
import { MAX_AGENT_PEER_PAGE_SIZE } from './agent-peer-discovery.js';

const DKG = 'https://dkg.network/ontology#';

/** Sorts after every dated peer: a profile without a usable `dkg:lastSeen`. */
const UNDATED = Number.NEGATIVE_INFINITY;

// Fail the whole read on overflow. Partial evidence can make an expired peer look current.
const MAX_PEER_EVIDENCE_ROWS = 32 * MAX_AGENT_PEER_PAGE_SIZE;
const PEER_EVIDENCE_BYTES = 16 * 1024 * 1024;
const MAX_PROFILE_DATES = 1024;
const MAX_DATE_LENGTH = 1024;

function addressFilter(address: string, variable: string): string {
  return /^0x[0-9a-fA-F]{40}$/.test(address)
    ? `LCASE(STR(${variable})) = "${escapeSparqlLiteral(address.toLowerCase())}"`
    : `sameTerm(${variable}, "${escapeSparqlLiteral(address)}")`;
}

export function walletPeerSelector(address: string): string {
  return `?agent a <${DKG}Agent> ; <${DKG}peerId> ?storedPeerId ;
      <${DKG}agentAddress> ?storedAgentAddress .
    FILTER(${addressFilter(address, '?storedAgentAddress')})
    FILTER(STRLEN(STR(?storedPeerId)) > 0)`;
}

function currentPeerQuery(address: string): string {
  const profile = walletPeerSelector(address);
  // Only a graph whose own wallet matches can supply evidence. A partial
  // VM copy can instead establish its author from its canonical graph name.
  const prefix = escapeSparqlLiteral(`${AGENT_REGISTRY_GRAPH}/_verifiable_memory/${address.toLowerCase()}/`);
  const copy = (graph: string, body: string) => {
    const wallet = graph + 'Wallet';
    const authored = /^0x[0-9a-fA-F]{40}$/.test(address)
      ? `STRSTARTS(LCASE(STR(${graph})), "${prefix.toLowerCase()}") && REGEX(STRAFTER(LCASE(STR(${graph})), "${prefix.toLowerCase()}"), "^[0-9]+$")`
      : 'false';
    return `GRAPH ${graph} {
      ${body}
      FILTER NOT EXISTS {
        ?agent <${DKG}agentAddress> ?otherWallet .
        FILTER(!(${addressFilter(address, '?otherWallet')}))
      }
    } FILTER((${authored}) || EXISTS {
      GRAPH ${graph} { ?agent <${DKG}agentAddress> ${wallet} . FILTER(${addressFilter(address, wallet)}) }
    })`;
  };
  const localPeer = `?agent <${DKG}peerId> ?storedPeerId .`;
  const dated = copy('?datedCopy', `?agent <${AGENT_DATED_PEER_PREDICATE}> ?date .`);
  const matchesPeer = 'STRSTARTS(STR(?date), CONCAT(STR(?storedPeerId), " "))';
  const legacy = (optional: boolean) => {
    const seen = `?agent <${DKG}lastSeen> ?lastSeen .`;
    return copy('?seenCopy', `${localPeer} ${optional ? `OPTIONAL { ${seen} }` : seen}`);
  };
  const evidence = `{ ${legacy(false)} } UNION { ${dated} }
    FILTER(!BOUND(?date) || ${matchesPeer})`;
  const counted = `SELECT ?agent ?storedPeerId
    (IF(COUNT(DISTINCT ?date) + COUNT(DISTINCT ?lastSeen) > ${MAX_PROFILE_DATES}
      || MAX(STRLEN(COALESCE(STR(?date), STR(?lastSeen), ""))) > ${MAX_DATE_LENGTH}, "over", "") AS ?overflow)
    WHERE { ${profile} OPTIONAL { ${evidence} } }
    GROUP BY ?agent ?storedPeerId`;
  // A legacy profile date describes only the peers listed in that copy.
  // Explicit dates are already tied to the subject and the peer across copies.
  const explicit = `SELECT ?agent ?storedPeerId ?overflow
    (GROUP_CONCAT(?dated; SEPARATOR="|") AS ?dates)
    WHERE { SELECT DISTINCT ?agent ?storedPeerId ?overflow
      (IF(?overflow = "" && BOUND(?date), ENCODE_FOR_URI(STR(?date)), "") AS ?dated)
      WHERE { { ${counted} } OPTIONAL {
        ${dated}
        FILTER(${matchesPeer})
      } } ORDER BY ?dated
    } GROUP BY (?agent) ?storedPeerId ?overflow`;
  // Sort encoded lexical values across all copies. Ordering RDF date terms
  // directly ties distinct spellings of the same instant, making otherwise
  // equivalent subjects consume separate rows before the limit.
  return `SELECT DISTINCT (STR(?storedPeerId) AS ?peerId) ?overflow ?dates
    (SUBSTR(GROUP_CONCAT(DISTINCT ?seen; SEPARATOR=""), 2) AS ?legacy)
    WHERE {
      {
        SELECT DISTINCT ?agent ?storedPeerId (STR(?lastSeen) AS ?lexical) WHERE {
          ${legacy(true)}
        } ORDER BY ?lexical
      }
      # Keep the grouped join on the right of a left join to avoid per-row rescans.
      OPTIONAL { ${explicit} }
      FILTER(BOUND(?overflow))
      BIND(IF(?overflow = "" && BOUND(?lexical), CONCAT("|", ENCODE_FOR_URI(?lexical)), "") AS ?seen)
    } GROUP BY ?agent ?storedPeerId ?overflow ?dates LIMIT ${MAX_PEER_EVIDENCE_ROWS + 1}`;
}

interface ProfileObservation {
  readonly peer: string;
  readonly observed: number;
}

function comparePeers(a: ProfileObservation, b: ProfileObservation): number {
  return a.peer === b.peer ? 0 : a.peer < b.peer ? -1 : 1;
}

// Each binding contains one complete subject/peer group. Only combine aliases
// after applying the dated-peer fallback independently to each subject.
function peerObservations(rows: QueryResult['bindings'], nowMs: number): ProfileObservation[] {
  const peers = new Map<string, ProfileObservation>();
  for (const row of rows) {
    if (stripQuotes(row.overflow ?? '') === 'over') throw new Error('Agent profile evidence exceeds the registry read budget');
    const peer = stripQuotes(row.peerId ?? '');
    if (!peer) continue;
    const before = peers.get(peer);
    const dates = new ProfilePeerDates(nowMs);
    for (const item of stripQuotes(row.dates ?? '').split('|')) {
      if (item) dates.observeDatedLexical(decodeURIComponent(item));
    }
    for (const item of stripQuotes(row.legacy ?? '').split('|')) {
      if (!item) continue;
      const value = decodeURIComponent(item);
      dates.observeSeenLexical(value);
    }
    const observed = Math.max(before?.observed ?? UNDATED, dates.forPeer(peer)?.ms ?? UNDATED);
    peers.set(peer, { peer, observed });
  }
  return [...peers.values()];
}

function stripQuotes(term: string): string {
  return rdfLiteralBody(term, { plainQuoted: true }) ?? term;
}

interface CurrentPeerRead {
  agentAddress: string;
  nowMs: number;
  staleAfterMs: number;
  limit: number;
  signal?: AbortSignal;
  isLive?: (peerId: string) => boolean;
}

export async function currentPeerRegistry(engine: QueryEngine, options: CurrentPeerRead): Promise<string[]> {
  const { agentAddress, nowMs, staleAfterMs } = options;
  const queryOptions = {
    contextGraphId: AGENT_REGISTRY_CONTEXT_GRAPH, mergeAgentRegistry: true, signal: options.signal,
    maxResponseBytes: PEER_EVIDENCE_BYTES, maxMaterializedBytes: PEER_EVIDENCE_BYTES,
    maxLiteralHydrationBytes: PEER_EVIDENCE_BYTES,
  };
  options.signal?.throwIfAborted();
  const { bindings } = await engine.query(currentPeerQuery(agentAddress), queryOptions);
  if (bindings.length > MAX_PEER_EVIDENCE_ROWS) throw new Error('Agent peer evidence exceeds the registry read budget');
  options.signal?.throwIfAborted();
  return peerObservations(bindings, nowMs)
    .filter(({ peer, observed }) => observed === UNDATED || nowMs - observed <= staleAfterMs || options.isLive?.(peer) === true)
    .sort((a, b) => b.observed - a.observed || comparePeers(a, b))
    .slice(0, options.limit)
    .map(({ peer }) => peer);
}
