// SPDX-License-Identifier: Apache-2.0

/**
 * One search for the settings a graph's owner signed (the seed of
 * `dkg-agent-rfc64-seed-fetch.ts`): the round of connected peers, and the
 * owner's node beside it. The first valid answer ends both.
 *
 * The round asks each connected peer once, in the windows of the node's peer
 * selection. Peers whose list of protocols lacks this one come after all
 * others and get a single attempt. Such a list can lag behind the peer, so
 * they are asked as well.
 *
 * The owner's node is asked beside the round only for a call that a local user
 * waits for (`ownerAddress`):
 *  - connected: it leads the first window, so it is among the first four asked;
 *  - listed in the agent registry but not connected: it is dialled once the
 *    round has run for {@link SEED_SEARCH_OWNER_DIAL_AFTER_MS} without an
 *    answer, or has ended without one;
 *  - else it is looked for when the round has ended without an answer.
 * The registry is a read of the node's own store. When it takes longer than
 * {@link SEED_SEARCH_REGISTRY_WAIT_MS} the round starts without it, and a
 * connected node of the owner is asked as soon as the registry has answered.
 * The bounds of `rfc64-seed-owner-search.ts` hold in every case.
 */

import { untilOperationAborted } from './bounded-operation.js';
import type { DKGAgent } from './dkg-agent.js';
import type { Rfc64UnregisteredAuthorityPeerFailureV1 } from './rfc64/public-catalog-service-v1.js';
import { succeedsWithin } from './internal/succeeds-within.js';
import { toLibp2pPeerId } from './p2p/peer-id.js';
import {
  RFC64_UNREGISTERED_AUTHORITY_FANOUT_TIMEOUT_MS_V1,
  RFC64_UNREGISTERED_AUTHORITY_MAX_FANOUT_PEERS_V1,
  RFC64_UNREGISTERED_AUTHORITY_PROTOCOL_V1,
} from './rfc64/unregistered-authority-transport-v1.js';
import { askOwnerNodesForSeed, type OwnerSearchMiss } from './rfc64-seed-owner-search.js';
import { listedNodesOfWallet, SUB_GRAPH_RESOLUTION_MAX_OWNER_NODES } from './sub-graph-lookup-peers.js';

/** How long the connected peers have to answer before a listed node of the owner is dialled beside them. */
export const SEED_SEARCH_OWNER_DIAL_AFTER_MS = 1_000;
/** How long the round waits for the agent registry. Limited, so that a busy store does not hold up a connected peer that has the settings. */
export const SEED_SEARCH_REGISTRY_WAIT_MS = 300;

export interface SeedSearchInput<Fetched> {
  readonly contextGraphId: string;
  /** The owner's wallet, only when a local user waits: the search may dial then. */
  readonly ownerAddress?: string;
  /** How many connected peers the round may ask. */
  readonly maxPeers: number;
  /** Ask these connected peers; null when none gave a valid answer. `once`: a single attempt per peer. */
  readonly fetch: (peerIds: readonly string[], options: { readonly signal?: AbortSignal; readonly once: boolean; readonly onDispatch: (peerId: string) => void }) => Promise<Fetched | null>;
  /** Keep the first valid answer. Called at most once. */
  readonly store: (fetched: Fetched) => Promise<void>;
  readonly signal?: AbortSignal;
}

export interface SeedSearchResult {
  readonly outcome: 'fetched' | 'no-connected-peers' | 'not-found' | OwnerSearchMiss;
  /** How many distinct peers the round and the owner search actually contacted. */
  readonly askedPeers: number;
}

/** The log line of one asked peer that gave no valid answer. The router makes three attempts unless told to make one. */
export function describeSeedRequestFailure(failure: Rfc64UnregisteredAuthorityPeerFailureV1): string {
  const { remotePeerId, singleAttempt, tookMs, cause } = failure;
  const reason = (cause instanceof Error ? cause.message : String(cause)).replace(/\s+/gu, ' ').slice(0, 200);
  return `RFC-64 seed request to peer ${remotePeerId} failed: attempts<=${singleAttempt ? 1 : 3} took=${tookMs}ms error=${reason}`;
}

/** Throws only when the caller's signal ends the search, or when `fetch` or `store` does. */
export async function searchSeed<Fetched>(agent: DKGAgent, input: SeedSearchInput<Fetched>): Promise<SeedSearchResult> {
  const { ownerAddress } = input;
  // Ends what still runs beside the first valid answer. A round of its own has nothing beside it.
  const stop = new AbortController();
  const signal = ownerAddress === undefined ? input.signal
    : input.signal === undefined ? stop.signal : AbortSignal.any([input.signal, stop.signal]);
  const listing = ownerAddress === undefined ? undefined
    : untilOperationAborted(listedNodesOfWallet(agent, ownerAddress, signal ?? stop.signal), signal);
  /** What the registry lists for the owner, once it has answered. */
  let known: readonly string[] | undefined;
  if (listing !== undefined) {
    await succeedsWithin(listing.then((found) => { known = found; }), SEED_SEARCH_REGISTRY_WAIT_MS);
    input.signal?.throwIfAborted();
  }
  const leading = known;
  /** The peers the round asked, and those the owner search asked. */
  const asked = new Set<string>();
  const askedAsOwner = new Set<string>();

  const dispatched = new Set<string>();
  const onDispatch = (peerId: string) => { dispatched.add(peerId); };
  let stored: Promise<void> | undefined;
  const ask = async (peerIds: readonly string[], once = false): Promise<boolean> => {
    const fetched = await input.fetch(peerIds, { ...(signal === undefined ? {} : { signal }), once, onDispatch });
    if (fetched === null) return false;
    stored ??= input.store(fetched).catch((error: unknown) => {
      stop.abort(error);
      throw error;
    });
    await stored;
    return true;
  };

  try {
    const startedAt = Date.now();
    const round = askConnectedPeers(agent, {
      contextGraphId: input.contextGraphId, maxPeers: input.maxPeers, listed: leading ?? [], asked, askedAsOwner, ask,
    });
    if (ownerAddress === undefined || listing === undefined) {
      const outcome = await round ? 'fetched' : asked.size === 0 ? 'no-connected-peers' : 'not-found';
      return { outcome, askedPeers: dispatched.size };
    }
    const askOwner = async (listed: readonly string[]): Promise<'fetched' | OwnerSearchMiss> => {
      if (leading === undefined) {
        const connected = connectedOwnerNodes(agent, listed).filter((peerId) => !asked.has(peerId));
        for (const peerId of connected) askedAsOwner.add(peerId);
        if (connected.length > 0 && await ask(connected)) return 'fetched';
      }
      return askOwnerBesideRound(agent, { round, startedAt, listed }, () => askOwnerNodesForSeed(agent, {
        contextGraphId: input.contextGraphId,
        ownerAddress,
        listed,
        asked: { has: (peerId) => asked.has(peerId) || askedAsOwner.has(peerId) },
        ask: async (peerId) => {
          if (asked.has(peerId)) return false;
          askedAsOwner.add(peerId);
          return ask([peerId]);
        },
        signal,
      }));
    };
    const owner = listing.then(askOwner);
    return { outcome: await firstAnswer(round, owner), askedPeers: dispatched.size };
  } finally {
    stop.abort();
  }
}

/** The first of the two that has the settings. Without them: the error of the round, else what the owner search found. */
async function firstAnswer(
  round: Promise<boolean>,
  owner: Promise<'fetched' | OwnerSearchMiss>,
): Promise<'fetched' | OwnerSearchMiss> {
  const orFail = async (answer: Promise<boolean>): Promise<'fetched'> => {
    if (await answer) return 'fetched';
    throw new Error('no settings');
  };
  return Promise.any([orFail(round), orFail(owner.then((outcome) => outcome === 'fetched'))]).catch(async () => {
    await round;
    return owner;
  });
}

/** The listed nodes of the owner that this node is connected to, as many as one search asks. */
function connectedOwnerNodes(agent: DKGAgent, listed: readonly string[]): readonly string[] {
  if (listed.length === 0) return listed;
  const { isConnected } = agent.graphOwnerConnectionPortsV1();
  return listed.filter(isConnected).slice(0, SUB_GRAPH_RESOLUTION_MAX_OWNER_NODES);
}

async function askOwnerBesideRound(
  agent: DKGAgent,
  { round, startedAt, listed }: { readonly round: Promise<boolean>; readonly startedAt: number; readonly listed: readonly string[] },
  search: () => Promise<'fetched' | OwnerSearchMiss>,
): Promise<'fetched' | OwnerSearchMiss> {
  const ports = agent.graphOwnerConnectionPortsV1();
  const mayDial = !listed.some((peerId) => ports.isConnected(peerId)) && listed.some((peerId) => !ports.failedRecently(peerId));
  if (!mayDial) return await round ? 'fetched' : search();
  let served = false;
  const waitMs = Math.max(0, SEED_SEARCH_OWNER_DIAL_AFTER_MS - (Date.now() - startedAt));
  await succeedsWithin(round.then((found) => { served = found; }), waitMs);
  return served ? 'fetched' : search();
}

interface PeerRound {
  readonly contextGraphId: string;
  readonly maxPeers: number;
  /** The owner's nodes that the agent registry lists, as far as it has answered. */
  readonly listed: readonly string[];
  readonly asked: Set<string>;
  readonly askedAsOwner: ReadonlySet<string>;
  readonly ask: (peerIds: readonly string[], once?: boolean) => Promise<boolean>;
}

/** Whether a connected peer gave the settings. No window starts once the time for them is used up. */
async function askConnectedPeers(agent: DKGAgent, round: PeerRound): Promise<boolean> {
  const startedAt = Date.now();
  const inTime = () => Date.now() - startedAt < RFC64_UNREGISTERED_AUTHORITY_FANOUT_TIMEOUT_MS_V1;
  const seen = new Set<string>();
  const ready: string[] = [];
  const setAside: string[] = [];
  const add = async (peerIds: readonly string[]): Promise<void> => {
    for (const peerId of peerIds) seen.add(peerId);
    for (const peerId of peerIds) (await lacksSeedProtocol(agent, peerId) ? setAside : ready).push(peerId);
  };
  const next = (queue: string[]): string[] => {
    const window = queue.filter((peerId) => !round.askedAsOwner.has(peerId)).slice(0, RFC64_UNREGISTERED_AUTHORITY_MAX_FANOUT_PEERS_V1);
    for (const peerId of window) round.asked.add(peerId);
    queue.splice(0, queue.length, ...queue.filter((peerId) => !round.asked.has(peerId) && !round.askedAsOwner.has(peerId)));
    return window;
  };

  await add(connectedOwnerNodes(agent, round.listed));
  do {
    let before: number;
    do {
      before = setAside.length;
      if (seen.size >= round.maxPeers) break;
      await add(agent.resolveRfc64UnregisteredAuthoritySeedPeersV1({ contextGraphId: round.contextGraphId })
        .filter((peerId) => !seen.has(peerId) && !round.askedAsOwner.has(peerId))
        .slice(0, round.maxPeers - seen.size));
      // A window that peers were taken out of is filled up from the next one.
    } while (setAside.length > before && ready.length < RFC64_UNREGISTERED_AUTHORITY_MAX_FANOUT_PEERS_V1);
    const window = next(ready);
    if (window.length === 0) break;
    if (await round.ask(window)) return true;
  } while (inTime());
  // The first window of these is asked in any case: they are asked last, not left out.
  do {
    const window = next(setAside);
    if (window.length === 0) break;
    if (await round.ask(window, true)) return true;
  } while (inTime());
  return false;
}

/** Whether the peer told its protocols and this one is not among them. A peer that told none yet may have it. */
async function lacksSeedProtocol(agent: DKGAgent, peerId: string): Promise<boolean> {
  const id = toLibp2pPeerId({ toString: () => peerId });
  const peerStore = agent.node.libp2p.peerStore as { get(peer: unknown): Promise<{ protocols: string[] }> } | undefined;
  if (id === undefined || peerStore === undefined) return false;
  try {
    const { protocols } = await peerStore.get(id);
    return protocols.length > 0 && !protocols.includes(RFC64_UNREGISTERED_AUTHORITY_PROTOCOL_V1);
  } catch {
    return false;
  }
}
