// SPDX-License-Identifier: Apache-2.0

/**
 * Named sub-graphs a node learns from its peers' copy of a graph's `_meta`.
 *
 * A sub-graph exists as a registration in its graph's `_meta`. The owner
 * writes one with `createSubGraph` (POST /api/sub-graph/create); a node writes
 * one when content of a sub-graph reaches it (`workspace-handler.ts`, the
 * gossip publish handler, `sync/requester/synced-sub-graph-registration.ts`).
 * A node refuses a write into a sub-graph it has not registered. Nothing else
 * carried a registration, so a member of a public graph could not make the
 * first write into a sub-graph the owner had registered until content of the
 * sub-graph reached it by sync (#3293).
 *
 * A peer's `_meta` carries them: a responder serves the registrations of the
 * sub-graphs it holds in the same pages as the graph's definition
 * (`readDurableMetaPage`). This module takes them from there, in two places:
 *  - a `_meta` snapshot the node installs as the graph's definition
 *    (`curator-meta-refresh.ts`, which the RFC-64 metadata bootstrap uses)
 *    registers the sub-graphs it carries ({@link learnPeerSubGraphs});
 *  - a write that names a sub-graph this node has not registered asks the
 *    graph's owner and connected peers before it is refused, and registers
 *    that sub-graph, and any other one a write on this node is waiting for,
 *    when a peer holds it ({@link resolveUnregisteredSubGraphFromPeers}, the
 *    publisher's `resolveUnregisteredSubGraph`). A definition taken from the
 *    chain names no curator: the owner of a public graph is then found by the
 *    wallet in the graph's id. Only the connected peers are asked in the
 *    graph's one lookup; what takes longer, finding the owner and connecting
 *    to it, never holds up another write into the graph.
 *
 * A registration is bookkeeping, not authority: nothing reads `createdBy` or
 * `authorizedWriter` to admit a write, and the live paths register a
 * sub-graph for whoever shares into it. So any peer may serve one. What is
 * taken is still bounded: complete, well-formed registrations of the graph
 * only, at most {@link PEER_SUB_GRAPH_REGISTRATION_LIMIT} from a definition
 * and only the names writes wait for from a lookup, never a writer list,
 * never a name that is a context graph of its own on this node, and an
 * existing registration is left as it is.
 */

import { registerLearnedSubGraph } from './learned-sub-graph-registration.js';
import {
  contextGraphDataGraphUri,
  contextGraphMetaGraphUri,
  createOperationContext,
  SYSTEM_CONTEXT_GRAPHS,
  validateSubGraphName,
  type OperationContext,
} from '@origintrail-official/dkg-core';
import {
  hasSubGraphRegistration,
  withKeyedLocks,
  type UnregisteredSubGraphResolution,
} from '@origintrail-official/dkg-publisher';
import type { Quad, TripleStore } from '@origintrail-official/dkg-storage';
import { setTimeout as delay } from 'node:timers/promises';
import { rememberBounded } from './bounded-map.js';
import { isBoundedOperationTimeoutError, runBoundedOperation, throwIfOperationAborted } from './bounded-operation.js';
import { holdsAuthoritativePublicDefinitionV1 } from './context-graph-meta-confirmation.js';
import { stripLiteral } from './dkg-agent-utils.js';
import { shouldTriggerDhtWalk } from './p2p/messenger.js';
import { rfc64UnregisteredAuthorityOwnerV1 } from './rfc64/unregistered-authority-transport-v1.js';
import { connectToGraphOwner, type GraphOwnerConnectionPorts } from './swm/relay-only-share-routes.js';
import { runSyncSingleFlight, syncSingleFlightKey } from './sync-single-flight.js';
import { isKnownRetryableSyncTransportInterruption } from './sync/error-tags.js';
import { fetchFreshContextGraphMeta, type FreshMetaFetchAgent } from './sync/requester/fresh-meta-fetch.js';
import { isSyncResponderSessionInvalidError } from './sync/requester/page-fetch.js';
import { isKnownContextGraphUri } from './context-graph-classification.js';

/** The most sub-graph registrations taken from one peer's `_meta`. */
export const PEER_SUB_GRAPH_REGISTRATION_LIMIT = 256;
/** Longest sub-graph name taken from a peer (as long as an assertion name may be). */
const MAX_PEER_SUB_GRAPH_NAME_LENGTH = 256;
const MAX_PEER_SUB_GRAPH_DESCRIPTION_LENGTH = 1024;
/** `createdBy` when the peer's registration names no plain agent DID; informational only. */
export const PEER_SUB_GRAPH_CREATED_BY_FALLBACK = 'meta-discovery';
/**
 * How long one resolution may take, the waits for an earlier lookup of the
 * graph and for sync capacity included: it runs inside the write that names
 * the sub-graph.
 */
export const SUB_GRAPH_RESOLUTION_TIMEOUT_MS = 30_000;
/** Peers one resolution asks: the graph's owner first when the node can name it, then connected peers. */
export const SUB_GRAPH_RESOLUTION_MAX_PEERS = 3;
/**
 * Nodes of the owner's wallet one resolution asks besides those, when only the
 * wallet in the graph's id names the owner ({@link ownerNodesByWallet}).
 */
export const SUB_GRAPH_RESOLUTION_MAX_OWNER_NODES = 2;
/**
 * How long one resolution may take to connect to an owner this node is not
 * connected to and to ask it: long enough for a DHT walk that finds nothing
 * and a dial through the owner's relay after it.
 */
export const SUB_GRAPH_RESOLUTION_OWNER_TIMEOUT_MS = 10_000;
/**
 * How long a write waits for the agent phonebook when this node knows no node
 * of the owner: enough on a small network. On a large one the fetch takes
 * most of a resolution's time, so the write is refused, the fetch goes on, and
 * the next try finds the owner.
 */
export const SUB_GRAPH_RESOLUTION_PHONEBOOK_WAIT_MS = 2_000;
/** A sub-graph that no peer asked held is not asked for again for this long. */
export const SUB_GRAPH_RESOLUTION_MISS_COOLDOWN_MS = 30_000;
/** After a resolution in which no peer could be asked, so that a write retried in a loop does not ask on every try. */
export const SUB_GRAPH_RESOLUTION_FAILURE_COOLDOWN_MS = 5_000;
/** Resolutions remembered at most; the oldest is forgotten first. */
export const SUB_GRAPH_RESOLUTION_REMEMBERED_MISSES = 1024;
/**
 * The wait before a lookup asks again a peer whose answer broke off: up to
 * this much in the first round, doubling each round up to
 * {@link RETRY_MAX_DELAY_MS}, at least half of it (jittered).
 */
const RETRY_FIRST_DELAY_MS = 300;
const RETRY_MAX_DELAY_MS = 2_000;

// The terms `generateSubGraphRegistration` writes and the responder serves.
const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
const SUB_GRAPH_TYPE = 'http://dkg.io/ontology/SubGraph';
const SCHEMA_NAME = 'http://schema.org/name';
const SCHEMA_DESCRIPTION = 'http://schema.org/description';
const CREATED_BY = 'http://dkg.io/ontology/createdBy';
const CREATED_AT = 'http://dkg.io/ontology/createdAt';
const PLAIN_AGENT_DID = /^did:dkg:agent:[A-Za-z0-9]{1,128}$/;

/** One sub-graph registration a peer's `_meta` holds. */
export interface PeerSubGraphRegistration {
  readonly name: string;
  readonly createdBy: string;
  readonly createdAt?: Date;
  readonly description?: string;
}

/** What registering sub-graphs needs of the agent. */
export interface PeerSubGraphRegistrationPorts {
  readonly store: TripleStore;
  /** The agent's write locks: the sync path registers a sub-graph under the same key. */
  readonly writeLocks: Map<string, Promise<void>>;
  readonly contextGraphMetaProjection: { markDirty(contextGraphId: string): void };
  readonly log: {
    info(ctx: OperationContext, message: string): void;
    warn(ctx: OperationContext, message: string): void;
  };
}

/** What a resolution needs of the agent besides that. */
interface PeerSubGraphResolutionAgent extends PeerSubGraphRegistrationPorts, FreshMetaFetchAgent {
  readonly peerId: string;
  readonly node: { libp2p: { getConnections(): Array<{ remotePeer: { toString(): string } }> } };
  readonly localContextGraphProvenance: { hasLocalCreate(contextGraphId: string): boolean };
  readonly subscribedContextGraphs: ReadonlyMap<string, { readonly subscribed?: boolean }>;
  readonly discovery: {
    findCurrentAgentPeerIds(
      agentAddress: string,
      options: { limit: number; signal?: AbortSignal; isLive?: (peerId: string) => boolean },
    ): Promise<string[]>;
  };
  ensureAgentsInOnDemandPhonebook(wallets: readonly string[], signal: undefined, need: 'peer'): Promise<ReadonlySet<string>>;
  graphOwnerConnectionPortsV1(): GraphOwnerConnectionPorts;
  resolveCuratorPeerId(contextGraphId: string, options: { signal?: AbortSignal }): Promise<string | undefined>;
  resolveRfc64UnregisteredAuthoritySeedPeersV1(options: { contextGraphId?: string; maxPeers?: number }): readonly string[];
}

/**
 * The sub-graph registrations of `contextGraphId` in `quads`, a peer's copy of
 * the graph's `_meta`: subject `<graph>/<name>` typed `dkg:SubGraph` and named
 * `<name>`, at most {@link PEER_SUB_GRAPH_REGISTRATION_LIMIT}. `options.first`
 * (the sub-graph a write names) is taken first when the snapshot holds it, so
 * the limit never leaves it out; the rest follow in name order. Names in
 * `options.exclude` (the registrations this node holds) are left out before
 * the limit applies, so repeated reads of a large snapshot progress through it.
 */
export function readPeerSubGraphRegistrations(
  contextGraphId: string,
  quads: readonly Quad[],
  options: { readonly first?: string; readonly exclude?: ReadonlySet<string> } = {},
): PeerSubGraphRegistration[] {
  const metaGraph = contextGraphMetaGraphUri(contextGraphId);
  const prefix = `${contextGraphDataGraphUri(contextGraphId)}/`;
  const rowsByName = new Map<string, Quad[]>();
  for (const quad of quads) {
    if (quad.graph !== metaGraph || !quad.subject.startsWith(prefix)) continue;
    const name = quad.subject.slice(prefix.length);
    if (options.exclude?.has(name)) continue;
    const rows = rowsByName.get(name) ?? [];
    rows.push(quad);
    rowsByName.set(name, rows);
  }
  const found: PeerSubGraphRegistration[] = [];
  const names = [...rowsByName.keys()].sort();
  if (options.first !== undefined && rowsByName.has(options.first)) {
    names.splice(names.indexOf(options.first), 1);
    names.unshift(options.first);
  }
  for (const name of names) {
    if (found.length >= PEER_SUB_GRAPH_REGISTRATION_LIMIT) break;
    const registration = parsePeerSubGraphRegistration(name, rowsByName.get(name)!);
    if (registration !== undefined) found.push(registration);
  }
  return found;
}

/**
 * The names of the sub-graphs this node holds a complete registration of in
 * the graph's `_meta` (type, name and creator, what `hasSubGraphRegistration`
 * requires). An incomplete row is not a registration: a peer's complete one
 * is still taken and repairs it.
 */
export async function readLocalSubGraphNames(store: TripleStore, contextGraphId: string): Promise<Set<string>> {
  const prefix = `${contextGraphDataGraphUri(contextGraphId)}/`;
  const result = await store.query(
    `SELECT ?s WHERE { GRAPH <${contextGraphMetaGraphUri(contextGraphId)}> {
      ?s <${RDF_TYPE}> <${SUB_GRAPH_TYPE}> ; <${SCHEMA_NAME}> ?name ; <${CREATED_BY}> ?createdBy .
    } }`,
    { source: 'agent.peerSubGraphRegistration.localNames' },
  );
  const names = new Set<string>();
  if (result.type !== 'bindings') return names;
  for (const row of result.bindings) {
    const subject = row['s'];
    if (typeof subject === 'string' && subject.startsWith(prefix)) names.add(subject.slice(prefix.length));
  }
  return names;
}

/**
 * Register each sub-graph of `found` that this node has not registered.
 * Returns the names it registered; a store failure is thrown.
 */
export async function registerPeerSubGraphs(
  ports: PeerSubGraphRegistrationPorts,
  contextGraphId: string,
  found: readonly PeerSubGraphRegistration[],
  sourcePeerId: string,
  ctx: OperationContext,
): Promise<string[]> {
  const registered: string[] = [];
  for (const subGraph of found) {
    const made = await registerLearnedSubGraph({
      store: ports.store, writeLocks: ports.writeLocks,
      isKnownChildContextGraph: (id, name) => isKnownContextGraphUri(ports.store, `${contextGraphDataGraphUri(id)}/${name}`),
    }, {
      contextGraphId,
      subGraphName: subGraph.name,
      createdBy: subGraph.createdBy,
      timestamp: subGraph.createdAt ?? new Date(),
      ...(subGraph.description === undefined ? {} : { description: subGraph.description }),
    }, 'agent.peerSubGraphRegistration');
    if (made) registered.push(subGraph.name);
  }
  if (registered.length > 0) {
    ports.contextGraphMetaProjection.markDirty(contextGraphId);
    ports.log.info(
      ctx,
      `Registered sub-graph(s) ${registered.map((name) => `"${name}"`).join(', ')} of context graph `
      + `"${contextGraphId}" from the metadata of peer ${sourcePeerId.slice(-8)}`,
    );
  }
  return registered;
}

/**
 * {@link registerPeerSubGraphs} for a `_meta` snapshot just installed as the
 * graph's definition. The definition stands whatever happens here, so a
 * failure is logged, not thrown: a write into one of these sub-graphs then
 * resolves it again.
 */
export async function learnPeerSubGraphs(
  ports: PeerSubGraphRegistrationPorts,
  contextGraphId: string,
  found: readonly PeerSubGraphRegistration[],
  sourcePeerId: string,
  ctx: OperationContext,
): Promise<void> {
  if (found.length === 0) return;
  try {
    await registerPeerSubGraphs(ports, contextGraphId, found, sourcePeerId, ctx);
  } catch (error) {
    ports.log.warn(
      ctx,
      `Could not register the sub-graphs of context graph "${contextGraphId}" that peer ${sourcePeerId.slice(-8)} `
      + `holds: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/**
 * The registrations of the sub-graphs `names` that `quads` hold, however many
 * others they hold: what a write asks for is never left out by the limit of
 * {@link readPeerSubGraphRegistrations}.
 */
function readRequestedPeerSubGraphRegistrations(
  contextGraphId: string,
  quads: readonly Quad[],
  names: ReadonlySet<string>,
): PeerSubGraphRegistration[] {
  const metaGraph = contextGraphMetaGraphUri(contextGraphId);
  const prefix = `${contextGraphDataGraphUri(contextGraphId)}/`;
  return [...names].flatMap((name) => {
    const rows = quads.filter((quad) => quad.graph === metaGraph && quad.subject === `${prefix}${name}`);
    return rows.length === 0 ? [] : parsePeerSubGraphRegistration(name, rows) ?? [];
  });
}

/** The registration `rows` make for `name`, when they make a complete, well-formed one. */
function parsePeerSubGraphRegistration(name: string, rows: readonly Quad[]): PeerSubGraphRegistration | undefined {
  if (name.length > MAX_PEER_SUB_GRAPH_NAME_LENGTH || !validateSubGraphName(name).valid) return undefined;
  const objects = (predicate: string) => rows.filter((row) => row.predicate === predicate).map((row) => row.object);
  if (!objects(RDF_TYPE).includes(SUB_GRAPH_TYPE)) return undefined;
  if (!objects(SCHEMA_NAME).some((value) => value.startsWith('"') && stripLiteral(value) === name)) return undefined;
  const createdAt = objects(CREATED_AT)
    .map((value) => new Date(stripLiteral(value)))
    .find((date) => Number.isFinite(date.getTime()));
  const description = objects(SCHEMA_DESCRIPTION)
    .filter((value) => value.startsWith('"'))
    .map(stripLiteral)
    .find((text) => text.length > 0 && text.length <= MAX_PEER_SUB_GRAPH_DESCRIPTION_LENGTH);
  return {
    name,
    createdBy: objects(CREATED_BY).find((value) => PLAIN_AGENT_DID.test(value)) ?? PEER_SUB_GRAPH_CREATED_BY_FALLBACK,
    ...(createdAt === undefined ? {} : { createdAt }),
    ...(description === undefined ? {} : { description }),
  };
}

/** A resolution that did not find its sub-graph, remembered for a while. */
interface RememberedMiss {
  readonly at: number;
  readonly forMs: number;
  readonly detail: string;
}

interface PeerSubGraphResolutionState {
  /**
   * One lookup of a graph at a time (`withKeyedLocks`, by graph). Each lookup
   * opens a fresh session at the peer it asks, and the peer keeps one
   * metadata session per requester and graph, so a second lookup would
   * supersede the first one's remaining pages. An owner this node is not
   * connected to is asked under a key of its own (`<graph>\0owner`), one
   * resolution at a time, so its dial does not hold up the graph's lookups.
   */
  readonly lookupLocks: Map<string, Promise<void>>;
  /**
   * The names the resolutions of each graph are waiting for. A lookup
   * registers every one of them that its peer holds, so the lookups queued
   * behind it usually find their sub-graph without asking again.
   */
  readonly wanted: Map<string, Set<string>>;
  /** The last resolution of each `<graph>\0<name>` that did not find it. */
  readonly misses: Map<string, RememberedMiss>;
}

const resolutionStates = new WeakMap<object, PeerSubGraphResolutionState>();

function resolutionStateOf(agent: object): PeerSubGraphResolutionState {
  let state = resolutionStates.get(agent);
  if (state === undefined) {
    state = { lookupLocks: new Map(), wanted: new Map(), misses: new Map() };
    resolutionStates.set(agent, state);
  }
  return state;
}

/**
 * Resolve a sub-graph that a write names and this node has not registered:
 * ask the graph's owner and connected peers for the graph's `_meta`, and
 * register the sub-graph when one holds it. Asks only for a graph this node
 * follows and did not create (the creator registers its own sub-graphs). One
 * resolution of a sub-graph runs at a time, and a write that comes meanwhile
 * shares it; one lookup of a graph runs at a time, and the wait for an owner
 * that is not connected is not part of it.
 * A peer whose answer breaks off (its metadata session superseded, for one)
 * is asked again after a short wait while the time lasts.
 * Never throws for a peer that cannot be asked, or for running out of its
 * `timeoutMs` (default {@link SUB_GRAPH_RESOLUTION_TIMEOUT_MS}), which bounds
 * the whole resolution; the outcome says what was found. A sub-graph that no
 * peer asked held is not asked for again for
 * {@link SUB_GRAPH_RESOLUTION_MISS_COOLDOWN_MS}, nor for
 * {@link SUB_GRAPH_RESOLUTION_FAILURE_COOLDOWN_MS} after no peer could be asked.
 */
export function resolveUnregisteredSubGraphFromPeers(
  agentObject: object,
  contextGraphId: string,
  subGraphName: string,
  options: { readonly timeoutMs?: number } = {},
): Promise<UnregisteredSubGraphResolution> {
  const agent = agentObject as PeerSubGraphResolutionAgent;
  if ((Object.values(SYSTEM_CONTEXT_GRAPHS) as string[]).includes(contextGraphId)) {
    return Promise.resolve({ registered: false, detail: 'a system context graph has no sub-graphs to look up' });
  }
  if (agent.localContextGraphProvenance.hasLocalCreate(contextGraphId)) {
    return Promise.resolve({ registered: false, detail: 'this node created the context graph and registers its sub-graphs itself' });
  }
  if (agent.subscribedContextGraphs.get(contextGraphId)?.subscribed !== true) {
    return Promise.resolve({ registered: false, detail: 'this node does not follow the context graph, so it asked no peer' });
  }
  const state = resolutionStateOf(agentObject);
  const key = `${contextGraphId}\0${subGraphName}`;
  const missed = state.misses.get(key);
  if (missed !== undefined) {
    const sinceMs = Date.now() - missed.at;
    if (sinceMs < missed.forMs) {
      return Promise.resolve({ registered: false, detail: `asked ${Math.round(sinceMs / 1000)} s ago: ${missed.detail}` });
    }
  }
  return runSyncSingleFlight(
    agentObject,
    syncSingleFlightKey('sub-graph-resolution', { contextGraphId, subGraphName }),
    () => resolveWithinBudget(agent, state, key, contextGraphId, subGraphName, options.timeoutMs ?? SUB_GRAPH_RESOLUTION_TIMEOUT_MS),
    { scope: 'durable' },
  );
}

/** One resolution, and what it learned so far: its end keeps that when the time runs out. */
interface PeerLookup {
  readonly agent: PeerSubGraphResolutionAgent;
  readonly state: PeerSubGraphResolutionState;
  readonly ctx: OperationContext;
  readonly contextGraphId: string;
  readonly subGraphName: string;
  readonly deadline: number;
  /** The nodes of the graph's owner this node knows. */
  owners: readonly string[];
  /** The agent phonebook, which may list the owner, is still being fetched. */
  phonebookFetch?: Promise<boolean>;
  readonly asked: Set<string>;
  /** The peers that answered and do not hold the sub-graph. */
  readonly answered: string[];
  lastFailure: string;
}

const OUT_OF_TIME = 'out of time';
const OWNER_NOT_REACHED = 'the node of the graph\'s owner could not be reached';

async function resolveWithinBudget(
  agent: PeerSubGraphResolutionAgent,
  state: PeerSubGraphResolutionState,
  key: string,
  contextGraphId: string,
  subGraphName: string,
  timeoutMs: number,
): Promise<UnregisteredSubGraphResolution> {
  const ctx = createOperationContext('sync');
  const lookup: PeerLookup = {
    agent, state, ctx, contextGraphId, subGraphName, deadline: Date.now() + timeoutMs,
    owners: [], asked: new Set(), answered: [], lastFailure: '',
  };
  const stopWaiting = waitFor(state, contextGraphId, subGraphName);
  let registered = false;
  try {
    // One budget for the whole resolution: the wait for an earlier lookup of
    // the graph, the owner's lookup, the waits for sync capacity and for the
    // peer, every fetch, the registrations and the check after them. Its end
    // is an answer, not an error; what it cut short goes on without the
    // caller, and a registration it started still completes.
    registered = await runBoundedOperation((signal) => lookUp(lookup, signal), { timeoutMs, label: 'Sub-graph lookup' });
  } catch (error) {
    if (!isBoundedOperationTimeoutError(error)) throw error;
    lookup.lastFailure = OUT_OF_TIME;
  } finally {
    stopWaiting();
  }
  if (registered) {
    state.misses.delete(key);
    return { registered: true };
  }
  const { answered, owners, phonebookFetch } = lookup;
  if (answered.length > 0) {
    const detail = `none of the ${answered.length} peer(s) of the context graph asked holds it${ownerNote(lookup)}`;
    const miss = { at: Date.now(), forMs: SUB_GRAPH_RESOLUTION_MISS_COOLDOWN_MS, detail };
    rememberMiss(state, key, miss);
    // Once the owner is listed there is somebody new to ask: the next try does so at once.
    void phonebookFetch?.then((listed) => {
      if (listed && state.misses.get(key) === miss) state.misses.delete(key);
    });
    agent.log.info(
      ctx,
      `Sub-graph "${subGraphName}" of context graph "${contextGraphId}" not found: ${detail} `
      + `(answered: ${answered.map((peerId) => peerId.slice(-8)).join(', ')})`,
    );
    return { registered: false, detail };
  }
  if (lookup.lastFailure === '' && owners.length === 0) {
    return { registered: false, detail: 'no peer of the context graph was there to ask' };
  }
  const lastFailure = lookup.lastFailure || OUT_OF_TIME;
  const detail = `no peer of the context graph could be asked: ${lastFailure}`;
  rememberMiss(state, key, { at: Date.now(), forMs: SUB_GRAPH_RESOLUTION_FAILURE_COOLDOWN_MS, detail });
  agent.log.warn(ctx, `Could not look up sub-graph "${subGraphName}" of context graph "${contextGraphId}": ${lastFailure}`);
  return { registered: false, detail };
}

/** What a refusal says of the owner, when it is not among the peers that answered. */
function ownerNote({ owners, answered, phonebookFetch }: PeerLookup): string {
  if (phonebookFetch !== undefined) {
    return '; this node is still looking for the node of the graph\'s owner, so a new try in half a minute can succeed';
  }
  return owners.length > 0 && !owners.some((peerId) => answered.includes(peerId)) ? `; ${OWNER_NOT_REACHED}` : '';
}

/**
 * Whether the sub-graph is registered once the graph's peers were asked for
 * it: first the connected ones, in the graph's one lookup; then, outside of
 * it, an owner this node is not connected to, once and for at most
 * {@link SUB_GRAPH_RESOLUTION_OWNER_TIMEOUT_MS}. When this node knows no node
 * of a public graph's owner, the agent phonebook is asked in between
 * ({@link ownerNodesFromPhonebook}).
 */
async function lookUp(lookup: PeerLookup, signal: AbortSignal): Promise<boolean> {
  const { agent, state, contextGraphId, subGraphName, deadline } = lookup;
  const inTurn = (key: string, ask: () => Promise<boolean>) => withKeyedLocks(state.lookupLocks, [key], async () => {
    // The resolution may have ended while this lookup waited for the one before it.
    throwIfOperationAborted(signal);
    // The lookup before this one may have registered it.
    return await hasSubGraphRegistration(agent.store, contextGraphId, subGraphName) || ask();
  });
  let unknownOwner: string | undefined;
  const found = await inTurn(contextGraphId, async () => {
    const selected = await resolutionPeers(agent, contextGraphId, signal);
    lookup.owners = selected.owners;
    unknownOwner = selected.unknownOwner;
    const ownerLeft = unknownOwner !== undefined || selected.owners.some((peerId) => !selected.connected.includes(peerId));
    // A connected peer that does not answer leaves time for the owner.
    const left = deadline - Date.now();
    const kept = ownerLeft ? Math.min(SUB_GRAPH_RESOLUTION_OWNER_TIMEOUT_MS, Math.floor(left / 3)) : 0;
    return askPeers(lookup, selected.connected, deadline - kept, signal);
  });
  if (found) return true;
  if (unknownOwner !== undefined && lookup.asked.size > 0) {
    lookup.owners = await ownerNodesFromPhonebook(lookup, unknownOwner, signal);
  }
  if (lookup.owners.every((peerId) => lookup.asked.has(peerId))) return false;
  return inTurn(`${contextGraphId}\0owner`, () => askUnconnectedOwner(lookup, signal));
}

/**
 * Connect to the owner's nodes that were not asked yet, and ask them. A node
 * a connection failed to lately, for a share too, is not dialled again for a
 * while (`GRAPH_OWNER_RETRY_AFTER_MS`), so an owner that is offline costs the
 * writes after the first one no time.
 */
async function askUnconnectedOwner(lookup: PeerLookup, signal: AbortSignal): Promise<boolean> {
  const { agent, contextGraphId, deadline } = lookup;
  const until = Math.min(deadline, Date.now() + SUB_GRAPH_RESOLUTION_OWNER_TIMEOUT_MS);
  const ports = agent.graphOwnerConnectionPortsV1();
  for (const owner of ports.inConnectOrder(lookup.owners.filter((peerId) => !lookup.asked.has(peerId)))) {
    throwIfOperationAborted(signal);
    const left = until - Date.now();
    if (left <= 0) break;
    const reached = await connectToGraphOwner({ ...ports, ownerPeerIds: async () => [owner] }, contextGraphId, { timeoutMs: left });
    if (reached.length === 0) lookup.lastFailure = OWNER_NOT_REACHED;
    else if (await askPeers(lookup, reached, until, signal)) return true;
  }
  return false;
}

/**
 * Ask `peerIds` in order until one holds the sub-graph, and register each
 * sub-graph of the graph that a resolution waits for and the answer holds.
 * Each peer has its share of the time left before `until` (the time left over
 * the peers still to ask in the round), so a peer that does not answer cannot
 * keep the lookup from the ones after it. A peer whose answer broke off or
 * ran out of its share is asked again in a later round, after a short
 * jittered wait, until it answers; a peer that answered is not asked again.
 * Stops once `signal` ends the resolution.
 *
 * An answer breaks off when the peer's metadata session for this node and
 * the graph is superseded, for one: an ordinary durable sync round of the
 * graph from the same peer opens a session of its own. The peer's refusal
 * mostly reaches this node as a reset stream, so a retryable interruption of
 * the transport counts too ({@link answerBrokeOff}).
 */
async function askPeers(lookup: PeerLookup, peerIds: readonly string[], until: number, signal: AbortSignal): Promise<boolean> {
  const { agent, state, ctx, contextGraphId, subGraphName } = lookup;
  let asking = peerIds;
  for (let round = 0; asking.length > 0; round += 1) {
    if (round > 0) {
      const waitMs = retryDelayMs(round);
      if (Date.now() + waitMs >= until) {
        lookup.lastFailure = OUT_OF_TIME;
        return false;
      }
      await delay(waitMs, undefined, { signal, ref: false });
    }
    const brokenOff: string[] = [];
    for (const [index, peerId] of asking.entries()) {
      throwIfOperationAborted(signal);
      lookup.asked.add(peerId);
      // A peer gets its share of the time left, so one that does not answer
      // leaves time for the peers after it.
      const shareMs = Math.max(1, (until - Date.now()) / (asking.length - index));
      let quads: readonly Quad[] | undefined;
      try {
        quads = await runBoundedOperation(
          (attempt) => fetchPeerMeta(agent, ctx, peerId, contextGraphId, Date.now() + shareMs, attempt),
          { timeoutMs: shareMs, label: 'Sub-graph lookup at a peer', signal },
        );
      } catch (error) {
        const outOfShare = isBoundedOperationTimeoutError(error);
        lookup.lastFailure = outOfShare
          ? `peer ${peerId.slice(-8)} did not answer in time`
          : error instanceof Error ? error.message : String(error);
        if (outOfShare || answerBrokeOff(error)) brokenOff.push(peerId);
        continue;
      }
      if (quads === undefined) {
        lookup.lastFailure = `peer ${peerId.slice(-8)} sent an incomplete answer`;
        continue;
      }
      const wanted = new Set(state.wanted.get(contextGraphId)).add(subGraphName);
      const found = readRequestedPeerSubGraphRegistrations(contextGraphId, quads, wanted);
      await registerPeerSubGraphs(agent, contextGraphId, found, peerId, ctx);
      if (found.some((registration) => registration.name === subGraphName)
        && await hasSubGraphRegistration(agent.store, contextGraphId, subGraphName)) {
        return true;
      }
      // Only now: a peer that holds it does not count when the time runs out during the registration.
      lookup.answered.push(peerId);
    }
    asking = brokenOff;
  }
  return false;
}

/**
 * Whether a fetch that failed with `error` broke off a peer's answer, so that
 * asking again can help: a session the peer refused (its own words, when they
 * get through) or a retryable interruption of the transport. A peer this node
 * found no address for is not asked again within the lookup.
 */
function answerBrokeOff(error: unknown): boolean {
  if (isSyncResponderSessionInvalidError(error)) return true;
  // The failures that start the messenger's DHT walk are the ones in which
  // the dialer found no address for the peer.
  return isKnownRetryableSyncTransportInterruption(error)
    && !shouldTriggerDhtWalk(error instanceof Error ? error.message : String(error));
}

/** The wait before round `round` (1 and up) of a lookup asks again the peers whose answer broke off. */
function retryDelayMs(round: number): number {
  const ceiling = Math.min(RETRY_MAX_DELAY_MS, RETRY_FIRST_DELAY_MS * 2 ** (round - 1));
  return ceiling / 2 + Math.random() * (ceiling / 2);
}

/** Note that a resolution waits for `subGraphName`; the returned function ends that. */
function waitFor(state: PeerSubGraphResolutionState, contextGraphId: string, subGraphName: string): () => void {
  const names = state.wanted.get(contextGraphId) ?? new Set<string>();
  state.wanted.set(contextGraphId, names.add(subGraphName));
  return () => {
    names.delete(subGraphName);
    if (names.size === 0 && state.wanted.get(contextGraphId) === names) state.wanted.delete(contextGraphId);
  };
}

function rememberMiss(state: PeerSubGraphResolutionState, key: string, miss: RememberedMiss): void {
  rememberBounded(state.misses, key, miss, SUB_GRAPH_RESOLUTION_REMEMBERED_MISSES);
}

/**
 * The peers to ask, never this node. `connected`: the graph's owner first when
 * this node can name its peer and is connected to it, then connected peers
 * (the node's selection puts Cores, which keep and serve the owner's
 * definition of the registered graphs they host, before other peers, keeps a
 * slot for a peer that is not a Core, and rotates its window on each call, so
 * repeated resolutions reach every connected peer). `owners` are all nodes of
 * the owner this node knows. One it is not connected to is asked after the
 * connected peers, so a member that reaches the graph only through Cores (an
 * Edge behind NAT) does not spend its budget on a dial before it asks them.
 *
 * A definition taken from the chain names no curator, so the owner of a public
 * graph is then found by its wallet. Its nodes are asked besides the connected
 * peers, in the same order. `unknownOwner` is that wallet while this node
 * knows no node of it.
 */
async function resolutionPeers(
  agent: PeerSubGraphResolutionAgent,
  contextGraphId: string,
  signal: AbortSignal,
): Promise<{ readonly connected: readonly string[]; readonly owners: readonly string[]; readonly unknownOwner?: string }> {
  // An owner this node cannot name still leaves the connected peers to ask.
  const owner = await agent.resolveCuratorPeerId(contextGraphId, { signal }).catch(() => undefined);
  const ownerNamed = owner !== undefined && owner !== agent.peerId;
  const wallet = ownerNamed ? undefined : await publicGraphOwnerWallet(agent, contextGraphId);
  const owners = ownerNamed ? [owner] : wallet === undefined ? [] : await ownerNodesByWallet(agent, wallet, signal);
  const maxPeers = ownerNamed ? SUB_GRAPH_RESOLUTION_MAX_PEERS - 1 : SUB_GRAPH_RESOLUTION_MAX_PEERS;
  const peers = [...new Set(agent.resolveRfc64UnregisteredAuthoritySeedPeersV1({ contextGraphId, maxPeers }))]
    .filter((peerId) => peerId !== agent.peerId && !owners.includes(peerId))
    .slice(0, maxPeers);
  const connections = connectedPeerIds(agent);
  return {
    connected: [...owners.filter((peerId) => connections.has(peerId)), ...peers],
    owners,
    ...(wallet === undefined || owners.length > 0 ? {} : { unknownOwner: wallet }),
  };
}

function connectedPeerIds(agent: PeerSubGraphResolutionAgent): Set<string> {
  return new Set(agent.node.libp2p.getConnections().map((connection) => connection.remotePeer.toString()));
}

/**
 * The owner wallet in the graph's id (`<owner wallet>/<name>`), only for a
 * graph whose public definition this node holds: which node owns a private
 * graph is never looked up this way, and nobody is asked about one for it.
 */
async function publicGraphOwnerWallet(agent: PeerSubGraphResolutionAgent, contextGraphId: string): Promise<string | undefined> {
  const wallet = rfc64UnregisteredAuthorityOwnerV1(contextGraphId);
  if (wallet === null) return undefined;
  return await holdsAuthoritativePublicDefinitionV1(agent.store, contextGraphId).catch(() => false) ? wallet : undefined;
}

/**
 * The nodes this node's agent registry lists for `wallet`, connected ones
 * first, then the newest. An entry is the listed node's own word. That is
 * enough here: it only decides who is asked, and any peer may serve a
 * registration.
 */
async function ownerNodesByWallet(agent: PeerSubGraphResolutionAgent, wallet: string, signal: AbortSignal): Promise<string[]> {
  const connected = connectedPeerIds(agent);
  try {
    const listed = await agent.discovery.findCurrentAgentPeerIds(wallet, {
      limit: 16, signal, isLive: (peerId) => connected.has(peerId),
    });
    const others = listed.filter((peerId) => peerId !== agent.peerId);
    return [
      ...others.filter((peerId) => connected.has(peerId)),
      ...others.filter((peerId) => !connected.has(peerId)),
    ].slice(0, SUB_GRAPH_RESOLUTION_MAX_OWNER_NODES);
  } catch {
    throwIfOperationAborted(signal);
    return [];
  }
}

/**
 * {@link ownerNodesByWallet} once the agent phonebook was fetched: an Edge
 * keeps none and fetches a Core's on demand (when it subscribes to a public
 * graph, for one), so a write soon after the subscribe comes before the
 * owner's entry. Joins the fetch that runs, or starts one within the
 * phonebook's own limits (its cooldown, for one). The write waits for it only
 * {@link SUB_GRAPH_RESOLUTION_PHONEBOOK_WAIT_MS}; after that the fetch goes on
 * without it, for the next try, and `lookup.phonebookFetch` says so.
 */
async function ownerNodesFromPhonebook(lookup: PeerLookup, wallet: string, signal: AbortSignal): Promise<readonly string[]> {
  const { agent, deadline } = lookup;
  const waitMs = Math.min(SUB_GRAPH_RESOLUTION_PHONEBOOK_WAIT_MS, deadline - Date.now());
  if (waitMs <= 0) return [];
  // Without a signal: the fetch is for the next try as well.
  const fetch = agent.ensureAgentsInOnDemandPhonebook([wallet], undefined, 'peer').then((listed) => listed.has(wallet));
  lookup.phonebookFetch = fetch;
  try {
    await runBoundedOperation(() => fetch, { timeoutMs: waitMs, label: 'Agent phonebook', signal });
  } catch (error) {
    if (!isBoundedOperationTimeoutError(error)) throw error;
    return [];
  }
  lookup.phonebookFetch = undefined;
  return ownerNodesByWallet(agent, wallet, signal);
}

/**
 * The peer's complete `_meta` of the graph in a fresh session
 * ({@link fetchFreshContextGraphMeta}, the curator metadata refresh's fetch),
 * or undefined when its answer was incomplete.
 */
async function fetchPeerMeta(
  agent: PeerSubGraphResolutionAgent,
  ctx: OperationContext,
  peerId: string,
  contextGraphId: string,
  deadline: number,
  signal: AbortSignal,
): Promise<readonly Quad[] | undefined> {
  const result = await fetchFreshContextGraphMeta(agent, ctx, peerId, contextGraphId, { deadline: () => deadline, signal });
  agent.syncCheckpoints.delete(result.checkpointKey);
  return result.completed && result.resumedFromOffset === 0 ? result.quads : undefined;
}
