import type { QueryEngine, QueryResult } from '@origintrail-official/dkg-query';
import {
  DKG_ONTOLOGY,
  escapeSparqlLiteral,
  assertSafeIri,
  normalizeAgentDid,
  sparqlIri,
} from '@origintrail-official/dkg-core';
import { rdfLiteralBody } from '@origintrail-official/dkg-rdf-utils';
import { AGENT_REGISTRY_CONTEXT_GRAPH } from './profile.js';
import { AGENT_DATED_PEER_PREDICATE, ProfilePeerDates } from './agent-profile-updates.js';
import { AGENT_PROFILE_STALE_THRESHOLD_MS } from './dkg-agent-constants.js';
import {
  MAX_AGENT_PEER_PAGE_SIZE,
  validateAgentPeerPage,
  validateAgentPeerPageRequest,
  type AgentPeerDiscovery,
  type AgentPeerPage,
  type AgentPeerPageRequest,
} from './agent-peer-discovery.js';

const SKILL = 'https://dkg.origintrail.io/skill#';
const DKG = 'https://dkg.network/ontology#';
const SCHEMA = 'https://schema.org/';

export interface DiscoveredAgent {
  agentUri: string;
  name: string;
  peerId: string;
  framework?: string;
  nodeRole?: string;
  relayAddress?: string;
  agentAddress?: string;
  /**
   * Direct libp2p multiaddrs the agent has published via
   * `dkg:multiaddr` (PR feat/chain-agents-cg-phonebook). Empty
   * array when the profile pre-dates the phonebook schema or the
   * agent has nothing dialable to advertise.
   */
  multiaddrs?: string[];
  /**
   * ISO-8601 timestamp from the agent's `dkg:lastSeen` triple.
   * Undefined when the profile pre-dates the phonebook schema;
   * consumers should treat undefined as "unknown freshness" and
   * fall back to `relayAddress` only.
   */
  lastSeen?: string;
}

/**
 * Stable identity used by keyset pagination and identity-level conflict handling.
 *
 * Only the canonical agent URI participates. Mutable profile fields are deliberately excluded,
 * so changing a name, peer binding, framework, or future optional field cannot move an agent
 * across an in-progress page walk. EVM-address DIDs are case-normalized to the same canonical
 * shape emitted by the profile writer.
 */
export function discoveredAgentIdentityKey(
  agent: Pick<DiscoveredAgent, 'agentUri'>,
): string {
  return normalizeAgentDid(agent.agentUri);
}

function defineDiscoveredAgentRowFields<
  const Fields extends readonly (keyof DiscoveredAgent)[],
>(
  fields: Fields,
  ..._missing: [Exclude<keyof DiscoveredAgent, Fields[number]>] extends [never]
    ? []
    : ['Missing DiscoveredAgent row fields', Exclude<keyof DiscoveredAgent, Fields[number]>]
): Fields {
  return fields;
}

/**
 * The one ordered projection used by exact-row deduplication and pagination.
 * Adding a public DiscoveredAgent field makes this declaration fail to compile until the field is
 * included, so the serialized key cannot silently lag behind the model.
 */
const DISCOVERED_AGENT_ROW_FIELDS = defineDiscoveredAgentRowFields([
  'agentUri',
  'name',
  'peerId',
  'framework',
  'nodeRole',
  'relayAddress',
  'agentAddress',
  'multiaddrs',
  'lastSeen',
] as const);

function normalizeDiscoveredAgentRow(agent: DiscoveredAgent): DiscoveredAgent {
  return {
    ...agent,
    agentUri: discoveredAgentIdentityKey(agent),
    ...(agent.multiaddrs ? { multiaddrs: [...agent.multiaddrs].sort() } : {}),
  };
}

export function discoveredAgentRowKey(agent: DiscoveredAgent): string {
  const normalized = normalizeDiscoveredAgentRow(agent);
  return JSON.stringify(
    DISCOVERED_AGENT_ROW_FIELDS.map((field) => normalized[field] ?? null),
  );
}

export interface DiscoveredAgentIdentityRows {
  identity: string;
  rows: DiscoveredAgent[];
}

/**
 * Group exact-distinct public bindings behind their stable canonical identity.
 *
 * The registry does not currently expose provenance that can prove which of two peer bindings is
 * authoritative. Discarding either binding would therefore invent a winner. Keep every distinct
 * binding together in one deterministic group; consumers can retain every conflicting row instead
 * of inventing an authoritative winner.
 */
export function groupDiscoveredAgentIdentityRows(
  agents: readonly DiscoveredAgent[],
): DiscoveredAgentIdentityRows[] {
  const rowsByIdentity = new Map<string, Map<string, DiscoveredAgent>>();
  for (const agent of agents) {
    const identity = discoveredAgentIdentityKey(agent);
    const normalized = normalizeDiscoveredAgentRow(agent);
    let rows = rowsByIdentity.get(identity);
    if (!rows) {
      rows = new Map<string, DiscoveredAgent>();
      rowsByIdentity.set(identity, rows);
    }
    rows.set(discoveredAgentRowKey(normalized), normalized);
  }
  return [...rowsByIdentity].map(([identity, rows]) => ({
    identity,
    rows: [...rows]
      .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
      .map(([, row]) => row),
  }));
}

export interface DiscoveredOffering {
  agentUri: string;
  agentName: string;
  offeringUri: string;
  skillType: string;
  pricePerCall?: number;
  successRate?: number;
  currency?: string;
}

export interface SkillSearchOptions {
  skillType?: string;
  maxPrice?: number;
  minSuccessRate?: number;
  framework?: string;
  limit?: number;
}

/**
 * Discovers agents and skill offerings by querying the local Agent Registry
 * context graph. All queries are strictly local (Spec §1.6 Store Isolation).
 */
export class DiscoveryClient implements AgentPeerDiscovery {
  private readonly engine: QueryEngine;

  constructor(engine: QueryEngine) {
    this.engine = engine;
  }

  /** Bounded routing hints only. Snapshot callers authenticate the live peer
   * and its chain registration before trusting anything from this directory. */
  async findSnapshotCorePeerIds(signal: AbortSignal): Promise<string[]> {
    const result = await this.engine.query(`
      SELECT DISTINCT ?peerId WHERE {
        ?agent a <${DKG}Agent> ;
               <${DKG}nodeRole> "core" ;
               <${DKG}peerId> ?peerId .
      } ORDER BY ?peerId LIMIT 128
    `, { contextGraphId: AGENT_REGISTRY_CONTEXT_GRAPH, signal });
    signal.throwIfAborted();
    return result.bindings.slice(0, 128).map(row => stripQuotes(row['peerId']));
  }

  async findAgents(options: {
    framework?: string;
    agentAddress?: string;
    limit?: number;
    signal?: AbortSignal;
  } = {}): Promise<DiscoveredAgent[]> {
    let filter = '';
    if (options.framework) {
      filter += `\n      ?agent <${SKILL}framework> "${escapeSparqlLiteral(options.framework)}" .`;
    }
    if (options.agentAddress) {
      filter += `\n      ?agent <${DKG}agentAddress> "${escapeSparqlLiteral(options.agentAddress)}" .`;
    }

    const sparql = `
      SELECT DISTINCT ?agent ?name ?peerId ?framework ?nodeRole ?relayAddress ?agentAddress WHERE {
        ?agent a <${DKG}Agent> ;
               <${SCHEMA}name> ?name ;
               <${DKG}peerId> ?peerId .${filter}
        OPTIONAL { ?agent <${SKILL}framework> ?framework }
        OPTIONAL { ?agent <${DKG}nodeRole> ?nodeRole }
        OPTIONAL { ?agent <${DKG}relayAddress> ?relayAddress }
        OPTIONAL { ?agent <${DKG}agentAddress> ?agentAddress }
      }
    `;

    const result = await this.engine.query(sparql, {
      contextGraphId: AGENT_REGISTRY_CONTEXT_GRAPH,
      signal: options.signal,
      source: 'discovery.findAgents',
    });

    const discovered = result.bindings.map((row) => ({
      agentUri: row['agent'],
      name: stripQuotes(row['name']),
      peerId: stripQuotes(row['peerId']),
      framework: row['framework'] ? stripQuotes(row['framework']) : undefined,
      nodeRole: row['nodeRole'] ? stripQuotes(row['nodeRole']) : undefined,
      relayAddress: row['relayAddress'] ? stripQuotes(row['relayAddress']) : undefined,
      agentAddress: row['agentAddress'] ? stripQuotes(row['agentAddress']) : undefined,
    }));

    // DISTINCT is the primary query-boundary guarantee. Keep an explicit
    // typed-row fence as well because different RDF term encodings can
    // normalize to the same public string values after `stripQuotes`.
    const seen = new Set<string>();
    const unique = discovered.filter((agent) => {
      const key = discoveredAgentRowKey(agent);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    // RDF-distinct bindings may normalize to one public row. Applying LIMIT in SPARQL would let
    // those encodings consume the caller-visible slots and hide later unique agents permanently.
    return options.limit === undefined ? unique : unique.slice(0, options.limit);
  }

  /**
   * @deprecated Use findAgentPeerPageByAddress for bounded page consumption.
   * Preserves the existing optional-limit array API for explicit legacy callers;
   * bounded recovery never calls this facade or accumulates this full result.
   */
  async findAgentPeerIdsByAddress(
    agentAddress: string,
    options: { afterPeerId?: string; limit?: number; signal?: AbortSignal } = {},
  ): Promise<string[]> {
    const requestedLimit = options.limit === undefined ? undefined : Math.max(1, Math.floor(options.limit));
    if (requestedLimit !== undefined && !Number.isSafeInteger(requestedLimit)) {
      throw new RangeError('Peer lookup limit must be finite');
    }
    const signal = options.signal;
    let afterPeerId = options.afterPeerId || undefined;
    const peerIds: string[] = [];
    do {
      const page = await this.findAgentPeerPageByAddress(agentAddress, {
        limit: Math.min(MAX_AGENT_PEER_PAGE_SIZE, requestedLimit === undefined ? MAX_AGENT_PEER_PAGE_SIZE : requestedLimit - peerIds.length),
        afterPeerId,
        signal,
      });
      peerIds.push(...page.peerIds);
      afterPeerId = page.nextAfterPeerId ?? undefined;
    } while (afterPeerId !== undefined && (requestedLimit === undefined || peerIds.length < requestedLimit));
    return peerIds;
  }

  /**
   * Deterministic, duplicate-free wallet-to-peer lookup for bounded recovery.
   * Rich profile rows are deliberately not selected here: OPTIONAL profile
   * properties can multiply rows before LIMIT and permanently hide a peer.
   */
  async findAgentPeerPageByAddress(
    agentAddress: string,
    options: AgentPeerPageRequest,
  ): Promise<AgentPeerPage> {
    options = Object.freeze({ ...options });
    validateAgentPeerPageRequest(options);
    const addressMatch = agentAddressMatch(agentAddress);
    const afterFilter = options.afterPeerId
      ? `FILTER(STR(?storedPeerId) > "${escapeSparqlLiteral(options.afterPeerId)}")`
      : '';
    const result = await this.engine.query(`
      SELECT DISTINCT (STR(?storedPeerId) AS ?peerId) WHERE {
        ?agent a <${DKG}Agent> ;
               <${DKG}peerId> ?storedPeerId .
        ${addressMatch}
        FILTER(STRLEN(STR(?storedPeerId)) > 0)
        ${afterFilter}
      }
      ORDER BY ASC(STR(?peerId))
      LIMIT ${options.limit + 1}
    `, {
      contextGraphId: AGENT_REGISTRY_CONTEXT_GRAPH,
      signal: options.signal,
    });

    options.signal?.throwIfAborted();
    if (result.bindings.length > options.limit + 1) {
      throw new Error('Peer registry query exceeded its row limit');
    }
    const peerIds = result.bindings.slice(0, options.limit)
      .map((row) => stripQuotes(row['peerId'] ?? ''));
    return validateAgentPeerPage({
      peerIds,
      nextAfterPeerId: result.bindings.length > options.limit ? peerIds[peerIds.length - 1] : null,
    }, options);
  }

  /**
   * The peers to try for a wallet now, newest first, by the date its profile
   * holds for each peer, or else the profile's own `dkg:lastSeen`. A peer whose
   * newest date is older than `staleAfterMs` is left out, so a wallet with no
   * current peer has none, unless `isLive` says it is alive whatever its profile
   * says. A profile with no usable date says nothing about its age: its peers
   * stay, after the dated ones. {@link findAgentPeerPageByAddress} pages every
   * listed peer in a fixed order.
   */
  async findCurrentAgentPeerIds(
    agentAddress: string,
    options: { limit: number; staleAfterMs?: number; nowMs?: number; signal?: AbortSignal; isLive?: (peerId: string) => boolean },
  ): Promise<string[]> {
    const nowMs = options.nowMs ?? Date.now();
    const staleAfterMs = options.staleAfterMs ?? AGENT_PROFILE_STALE_THRESHOLD_MS;
    const addressMatch = agentAddressMatch(agentAddress);
    const queryOptions = {
      contextGraphId: AGENT_REGISTRY_CONTEXT_GRAPH, signal: options.signal,
      maxResponseBytes: PEER_EVIDENCE_BYTES, maxMaterializedBytes: PEER_EVIDENCE_BYTES,
      maxLiteralHydrationBytes: PEER_EVIDENCE_BYTES,
    };
    options.signal?.throwIfAborted();
    const { bindings } = await this.engine.query(currentPeerQuery(addressMatch), queryOptions);
    if (bindings.length > MAX_PEER_EVIDENCE_ROWS) throw new Error('Agent peer evidence exceeds the registry read budget');
    options.signal?.throwIfAborted();
    return currentPeerWindow(bindings, nowMs)
      .filter(({ peer, observed }) => observed === UNDATED || nowMs - observed <= staleAfterMs || options.isLive?.(peer) === true)
      .sort((a, b) => b.observed - a.observed || comparePeers(a, b))
      .slice(0, options.limit)
      .map(({ peer }) => peer);
  }

  async findSkillOfferings(options: SkillSearchOptions = {}): Promise<DiscoveredOffering[]> {
    const filters: string[] = [];

    let skillMatch = `?offering <${SKILL}skill> ?skillType .`;
    if (options.skillType) {
      const skillUri = assertSafeIri(`${SKILL}${options.skillType}`);
      skillMatch = `?offering <${SKILL}skill> <${skillUri}> .
        BIND(<${skillUri}> AS ?skillType)`;
    }

    if (options.maxPrice !== undefined) {
      filters.push(`FILTER(xsd:decimal(?price) <= ${options.maxPrice})`);
    }
    if (options.minSuccessRate !== undefined) {
      filters.push(`FILTER(xsd:float(?successRate) >= ${options.minSuccessRate})`);
    }
    if (options.framework) {
      filters.push(`?agent <${SKILL}framework> "${escapeSparqlLiteral(options.framework)}" .`);
    }

    const limitClause = options.limit ? `LIMIT ${options.limit}` : '';
    const filterBlock = filters.join('\n        ');

    const sparql = `
      PREFIX xsd: <http://www.w3.org/2001/XMLSchema#>
      SELECT ?agent ?agentName ?offering ?skillType ?price ?successRate ?currency WHERE {
        ?agent a <${DKG}Agent> ;
               <${SCHEMA}name> ?agentName ;
               <${SKILL}offersSkill> ?offering .
        ${skillMatch}
        OPTIONAL { ?offering <${SKILL}pricePerCall> ?price }
        OPTIONAL { ?offering <${SKILL}successRate> ?successRate }
        OPTIONAL { ?offering <${SKILL}currency> ?currency }
        ${filterBlock}
      }
      ${limitClause}
    `;

    const result = await this.engine.query(sparql, { contextGraphId: AGENT_REGISTRY_CONTEXT_GRAPH });

    return result.bindings.map((row) => ({
      agentUri: row['agent'],
      agentName: stripQuotes(row['agentName']),
      offeringUri: row['offering'],
      skillType: row['skillType']?.replace(SKILL, '') ?? 'Unknown',
      pricePerCall: row['price'] ? parseFloat(stripQuotes(row['price'])) : undefined,
      successRate: row['successRate'] ? parseFloat(stripQuotes(row['successRate'])) : undefined,
      currency: row['currency'] ? stripQuotes(row['currency']) : undefined,
    }));
  }

  async findAgentByPeerId(
    peerId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<DiscoveredAgent | null> {
    // Two-query path keeps the existing single-row SELECT semantics
    // for scalar columns (name, framework, nodeRole, relayAddress,
    // lastSeen) while a separate query gathers all `dkg:multiaddr`
    // rows. Pulling multiaddrs inline would force a GROUP_CONCAT
    // round-trip; that works but is harder to test deterministically
    // (engine-specific ordering / separator semantics). Two queries
    // keep each result simple.
    // `FILTER(isIRI(?agent))` constrains the first query at the engine
    // layer so blank-node subjects (`_:b1`) and other non-IRI bindings
    // never reach the JS code. The `assertSafeIri` / `sparqlIri` call
    // below is defense-in-depth — an IRI that survives `isIRI` but
    // contains a `>` / whitespace / control char would still break
    // the second query's `<${agentUri}>` interpolation. Codex review
    // of PR #700 round 3 caught the prior unguarded interpolation.
    const scalar = `
      SELECT ?agent ?name ?framework ?nodeRole ?relayAddress ?agentAddress ?lastSeen WHERE {
        ?agent a <${DKG}Agent> ;
               <${SCHEMA}name> ?name ;
               <${DKG}peerId> "${escapeSparqlLiteral(peerId)}" .
        FILTER(isIRI(?agent))
        OPTIONAL { ?agent <${SKILL}framework> ?framework }
        OPTIONAL { ?agent <${DKG}nodeRole> ?nodeRole }
        OPTIONAL { ?agent <${DKG}relayAddress> ?relayAddress }
        OPTIONAL { ?agent <${DKG}agentAddress> ?agentAddress }
        OPTIONAL { ?agent <${DKG}lastSeen> ?lastSeen }
      }
      LIMIT 1
    `;

    const scalarResult = await this.engine.query(scalar, {
      contextGraphId: AGENT_REGISTRY_CONTEXT_GRAPH,
      signal: options.signal,
    });
    if (scalarResult.bindings.length === 0) return null;

    const row = scalarResult.bindings[0];
    const agentUri = row['agent'];

    // Defense-in-depth: even though `FILTER(isIRI(?agent))` above
    // already drops blank-node subjects at the engine layer, the IRI
    // could still contain a character that breaks SPARQL `<...>`
    // interpolation (`>`, whitespace, control chars). If that happens
    // we treat the whole entry as not-found rather than returning a
    // partial profile — letting a malformed `agentUri` propagate to
    // downstream consumers (who may re-interpolate it into their own
    // queries) would just relocate the bug. With the engine-side
    // FILTER in place this branch is "should never happen in
    // practice"; the guard is purely a hardening fence.
    let safeAgentIri: string;
    try {
      safeAgentIri = assertSafeIri(agentUri);
    } catch {
      return null;
    }

    const multiSparql = `
      SELECT ?multiaddr WHERE {
        ${sparqlIri(safeAgentIri)} <${DKG}multiaddr> ?multiaddr .
      }
    `;
    const multiResult = await this.engine.query(multiSparql, {
      contextGraphId: AGENT_REGISTRY_CONTEXT_GRAPH,
      signal: options.signal,
    });
    const multiaddrs = multiResult.bindings
      .map((r) => (r['multiaddr'] ? stripQuotes(r['multiaddr']) : ''))
      .filter((s) => s.length > 0);

    return {
      agentUri: safeAgentIri,
      name: stripQuotes(row['name']),
      peerId,
      framework: row['framework'] ? stripQuotes(row['framework']) : undefined,
      nodeRole: row['nodeRole'] ? stripQuotes(row['nodeRole']) : undefined,
      relayAddress: row['relayAddress'] ? stripQuotes(row['relayAddress']) : undefined,
      // `agentAddress` is what `DKGAgent.drainPendingSenderKeyForPeer` keys
      // its pending-by-agent queue lookups against. Omitting it here makes
      // `drainPendingSenderKeyForPeer` an unconditional no-op in production
      // — the queue grows but never replays. Match `findAgents()`'s scalar
      // surface (`SELECT ... ?agentAddress`) so both discovery entry points
      // resolve the same identity for the same peer.
      agentAddress: row['agentAddress'] ? stripQuotes(row['agentAddress']) : undefined,
      multiaddrs: multiaddrs.length > 0 ? multiaddrs : undefined,
      lastSeen: row['lastSeen'] ? stripQuotes(row['lastSeen']) : undefined,
    };
  }
}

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
  // Count before concatenation. Preserve an overflow row so incomplete
  // timestamps can never turn an expired profile into an undated candidate.
  return `SELECT DISTINCT (STR(?storedPeerId) AS ?peerId) ?overflow
    (GROUP_CONCAT(DISTINCT COALESCE(ENCODE_FOR_URI(STR(?date)), ""); SEPARATOR="|") AS ?dates)
    (GROUP_CONCAT(DISTINCT COALESCE(ENCODE_FOR_URI(STR(?lastSeen)), ""); SEPARATOR="|") AS ?seen)
    WHERE {
      { SELECT ?agent ?storedPeerId
          (IF(COUNT(DISTINCT ?date) + COUNT(DISTINCT ?lastSeen) > ${MAX_PROFILE_DATES}
            || MAX(STRLEN(COALESCE(STR(?date), STR(?lastSeen), ""))) > ${MAX_DATE_LENGTH}, "over", "") AS ?overflow)
        WHERE { ${profile} OPTIONAL { ${evidence} } }
        GROUP BY ?agent ?storedPeerId }
      OPTIONAL { ${evidence} FILTER(?overflow = "") }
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
    for (const date of values(row.dates)) dates.observeDatedPeer(date);
    let rank = before?.rank ?? '';
    for (const seen of values(row.seen)) {
      dates.observeLastSeen(seen);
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

function agentAddressMatch(agentAddress: string): string {
  return /^0x[0-9a-fA-F]{40}$/.test(agentAddress)
    ? `?agent <${DKG}agentAddress> ?storedAgentAddress .
        FILTER(LCASE(STR(?storedAgentAddress)) = "${escapeSparqlLiteral(agentAddress.toLowerCase())}")`
    : `?agent <${DKG}agentAddress> "${escapeSparqlLiteral(agentAddress)}" .`;
}

function stripQuotes(s: string): string {
  return rdfLiteralBody(s, { plainQuoted: true }) ?? s;
}
