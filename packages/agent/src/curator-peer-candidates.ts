// SPDX-License-Identifier: Apache-2.0

/**
 * Peers that may be a node of a graph's curator, for `listed-member-join.ts`
 * (#2862). Only a suggestion: anyone can write a profile that names the
 * curator's wallet, so each peer still has to prove itself. This decides whom
 * to ask, in which order and how many at a time; it asks nobody.
 */

import { mapWithConcurrency } from './map-with-concurrency.js';

/** Connected peers asked per attempt, of the directory and of the others each. */
const MAX_CONNECTED_PEERS = 8;
/** Peers of the directory that are not connected: how many one attempt dials, at the same time. */
const MAX_DIALED_PEERS = 3;
/** Connected peers whose protocols are looked up at the same time. */
const MAX_PROTOCOL_LOOKUPS = 16;

/** What the agent knows of its peers. */
export interface CuratorPeerDiscovery {
  /** Connected peers that may be asked, the preferred ones first. */
  connectedPeers(): readonly string[];
  /** Peers that the local directory names for the curator's wallet, connected or not. */
  directoryPeers(signal: AbortSignal): Promise<readonly string[]>;
  /** Bring that directory up to date, in a bounded time. */
  refreshDirectory(signal: AbortSignal): Promise<unknown>;
  /** Whether the peer speaks the proof protocol; undefined while it has not told its protocols. */
  speaksProofProtocol(peerId: string): Promise<boolean | undefined>;
  /** Connect to the peer; false when it is out of reach. */
  dial(peerId: string, signal: AbortSignal): Promise<boolean>;
}

type ProtocolPolicy = (speaksProofProtocol: boolean | undefined) => boolean;
/** For a peer the directory names: it is asked too when it has not told its protocols yet. */
const unlessItCannotAnswer: ProtocolPolicy = (speaks) => speaks !== false;
/** For any other peer. */
const onlyIfItCanAnswer: ProtocolPolicy = (speaks) => speaks === true;

/** The part of `items` that attempt number `attempt` takes, so that later attempts reach all of them. */
function turnOf<T>(items: readonly T[], size: number, attempt: number): T[] {
  const start = items.length <= size ? 0 : (attempt * size) % items.length;
  return [...items.slice(start), ...items.slice(0, start)].slice(0, size);
}

/**
 * The peers to ask in this attempt, each once, the cheapest first: connected
 * ones that the directory names, other connected ones that speak the protocol,
 * then the directory's others, which are dialled first. An Edge keeps no
 * directory of its own, so one refresh follows and what it adds comes last.
 * Each attempt takes its turn of every group. A group is looked up, and dialled,
 * only once the ones before it have been asked.
 */
export async function* curatorPeerCandidates(
  discovery: CuratorPeerDiscovery,
  attempt: number,
  signal: AbortSignal,
): AsyncGenerator<string> {
  const suggested = new Set<string>();
  // Applied after the turn is taken: the turns of a group do not depend on the groups before it.
  function* once(peerIds: readonly string[]): Generator<string> {
    for (const peerId of peerIds) {
      if (suggested.has(peerId)) continue;
      suggested.add(peerId);
      yield peerId;
    }
  }
  const askable = async (peerIds: readonly string[], mayBeAsked: ProtocolPolicy) => {
    const speaks = await mapWithConcurrency(
      peerIds, MAX_PROTOCOL_LOOKUPS, (peerId) => discovery.speaksProofProtocol(peerId),
    );
    return turnOf(peerIds.filter((_peerId, index) => mayBeAsked(speaks[index])), MAX_CONNECTED_PEERS, attempt);
  };
  const dialed = async (peerIds: readonly string[]) => {
    const turn = turnOf(peerIds, MAX_DIALED_PEERS, attempt).filter((peerId) => !suggested.has(peerId));
    const reached = await Promise.all(turn.map((peerId) => discovery.dial(peerId, signal)));
    return turn.filter((_peerId, index) => reached[index]);
  };

  const named = await discovery.directoryPeers(signal);
  const known = new Set(named);
  const connected = new Set(discovery.connectedPeers());
  yield* once(await askable(named.filter((peerId) => connected.has(peerId)), unlessItCannotAnswer));
  yield* once(await askable(discovery.connectedPeers().filter((peerId) => !known.has(peerId)), onlyIfItCanAnswer));
  yield* once(await dialed(named.filter((peerId) => !connected.has(peerId))));

  await discovery.refreshDirectory(signal);
  signal.throwIfAborted();
  const added = (await discovery.directoryPeers(signal)).filter((peerId) => !known.has(peerId));
  const connectedNow = new Set(discovery.connectedPeers());
  yield* once(await askable(added.filter((peerId) => connectedNow.has(peerId)), unlessItCannotAnswer));
  yield* once(await dialed(added.filter((peerId) => !connectedNow.has(peerId))));
}
