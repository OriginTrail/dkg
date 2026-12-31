// SPDX-License-Identifier: Apache-2.0

/**
 * Finds the node of a graph's owner and asks it for the owner's signed
 * settings (the seed of `dkg-agent-rfc64-seed-fetch.ts`), beside the round of
 * connected peers or after it (`rfc64-seed-search.ts`). The id of such a graph starts with the owner's wallet, and
 * the agent registry lists that wallet's nodes, so a subscribe does not have
 * to wait until the owner's node happens to connect.
 *
 * Only for a call that a local user waits for: the id is free text, and this
 * may dial. The bounds:
 *  - at most two nodes of the wallet a call, and only nodes that the registry
 *    lists ({@link listedNodesOfWallet}), so a made-up wallet causes no dial;
 *  - {@link OWNER_SEARCH_CONNECT_TIMEOUT_MS} for the connections of one call
 *    (an answer has the limit of its own request);
 *  - a node that could not be reached is not dialled again for a minute, for
 *    any graph and by any path (`GRAPH_OWNER_RETRY_AFTER_MS`), one that was
 *    reached is not dialled while it is connected (through a relay that is
 *    about half an hour), and calls at the same time share one dial.
 * A registry entry is the listed node's own word. It only decides who is
 * asked: the settings carry the owner's signature, whoever hands them over.
 */

import { isBoundedOperationTimeoutError, runBoundedOperation, throwIfOperationAborted, untilOperationAborted } from './bounded-operation.js';
import type { DKGAgent } from './dkg-agent.js';
import { listedNodesOfWallet, SUB_GRAPH_RESOLUTION_MAX_OWNER_NODES } from './sub-graph-lookup-peers.js';
import { connectToGraphOwner } from './swm/relay-only-share-routes.js';

/** How long one search may take to connect to the owner's nodes, all of them together. */
export const OWNER_SEARCH_CONNECT_TIMEOUT_MS = 10_000;
/**
 * With less than this left no connection is started. One without a known
 * address looks for it for up to 5 seconds before it tries a relay, so a
 * shorter one fails for a node that can be reached, and a failed one keeps the
 * node from being dialled for a while. The next call then starts with it.
 */
export const OWNER_SEARCH_CONNECT_MIN_MS = 8_000;
/**
 * How long a search waits for the agent phonebook when this node knows no node
 * of the owner that is left to ask: it was asked already, or a connection to it
 * failed lately (an Edge keeps no phonebook and fetches it on demand). The fetch
 * has its own bounds and goes on afterwards, for the next try.
 */
export const OWNER_SEARCH_PHONEBOOK_WAIT_MS = 5_000;

/**
 * Why the owner's node did not give the settings: the owner's wallet is one of
 * this node's, and no other node of it is known yet; the agent registry lists no
 * current node for the wallet; no listed node could be reached, now or less
 * than a minute ago; or one was asked and gave none, whatever its reason.
 */
const OWNER_SEARCH_MISSES = ['owner-is-this-node', 'owner-node-unknown', 'owner-node-unreachable', 'owner-node-without-settings'] as const;
export type OwnerSearchMiss = (typeof OWNER_SEARCH_MISSES)[number];

export function isOwnerSearchMiss(outcome: string): outcome is OwnerSearchMiss {
  return (OWNER_SEARCH_MISSES as readonly string[]).includes(outcome);
}

export interface OwnerSearchInput {
  readonly contextGraphId: string;
  readonly ownerAddress: string;
  /** The nodes the agent registry lists for the wallet ({@link listedNodesOfWallet}). */
  readonly listed: readonly string[];
  /** The peers that were asked already. */
  readonly asked: Pick<ReadonlySet<string>, 'has'>;
  /** Ask one connected peer for the settings; true once they are stored. */
  readonly ask: (peerId: string) => Promise<boolean>;
  readonly signal?: AbortSignal;
}

/** Throws only when the caller's signal ends the search, or when `ask` does. */
export async function askOwnerNodesForSeed(agent: DKGAgent, input: OwnerSearchInput): Promise<'fetched' | OwnerSearchMiss> {
  const signal = input.signal ?? new AbortController().signal;
  const ports = agent.graphOwnerConnectionPortsV1();
  let { listed } = input;
  if (listed.every((peerId) => input.asked.has(peerId) || (!ports.isConnected(peerId) && ports.failedRecently(peerId)))) {
    // The owner may have another node than the listed ones. Also for a wallet of this node: another node may have it, too.
    await waitForPhonebook(agent, input.ownerAddress, signal);
    listed = await listedNodesOfWallet(agent, input.ownerAddress, signal);
  }
  if (listed.length === 0) return agent.hasLocalAgent(input.ownerAddress) ? 'owner-is-this-node' : 'owner-node-unknown';

  // Neither a node that was asked already nor one that just failed takes the place of another.
  const nodes = ports
    .inConnectOrder(listed.filter((peerId) => !input.asked.has(peerId)))
    .slice(0, SUB_GRAPH_RESOLUTION_MAX_OWNER_NODES);
  // Only connecting counts: a node that takes long to answer leaves the next one its time.
  let connectMs = OWNER_SEARCH_CONNECT_TIMEOUT_MS;
  let askedOne = listed.some((peerId) => input.asked.has(peerId));
  for (const peerId of nodes) {
    throwIfOperationAborted(signal);
    const startedAt = Date.now();
    const reached = await untilOperationAborted(reach(agent, input.contextGraphId, peerId, connectMs), signal);
    connectMs -= Date.now() - startedAt;
    if (!reached) continue;
    askedOne = true;
    if (await input.ask(peerId)) return 'fetched';
  }
  return askedOne ? 'owner-node-without-settings' : 'owner-node-unreachable';
}

async function waitForPhonebook(agent: DKGAgent, ownerAddress: string, signal: AbortSignal): Promise<void> {
  // The fetch gets no signal: it is for the next try as well. The search has decided that the listed nodes do not do.
  const fetch = () => agent.ensureAgentsInOnDemandPhonebook([ownerAddress], undefined, 'peer', true);
  try {
    await runBoundedOperation(fetch, { timeoutMs: OWNER_SEARCH_PHONEBOOK_WAIT_MS, label: 'Agent phonebook', signal });
  } catch (error) {
    if (!isBoundedOperationTimeoutError(error)) throw error;
  }
}

/** The connections being made now, by peer. */
const dialsByAgent = new WeakMap<DKGAgent, Map<string, Promise<boolean>>>();

/** Whether the node is connected, after a dial if it may be dialled now. Never throws. */
function reach(agent: DKGAgent, contextGraphId: string, peerId: string, timeoutMs: number): Promise<boolean> {
  const ports = agent.graphOwnerConnectionPortsV1();
  if (ports.isConnected(peerId)) return Promise.resolve(true);
  const dials = dialsByAgent.get(agent) ?? new Map<string, Promise<boolean>>();
  dialsByAgent.set(agent, dials);
  const running = dials.get(peerId);
  if (running !== undefined) return running;
  if (timeoutMs < OWNER_SEARCH_CONNECT_MIN_MS) return Promise.resolve(false);
  const dial = connectToGraphOwner({ ...ports, ownerPeerIds: async () => [peerId] }, contextGraphId, { timeoutMs })
    .then((reached) => reached.length > 0)
    .finally(() => dials.delete(peerId));
  dials.set(peerId, dial);
  return dial;
}
