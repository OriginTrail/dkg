// SPDX-License-Identifier: Apache-2.0

/** Whom a lookup of a sub-graph asks (`peer-sub-graph-registration.ts`): the graph's owner, and connected peers. */

import type { TripleStore } from '@origintrail-official/dkg-storage';
import { throwIfOperationAborted } from './bounded-operation.js';
import { holdsAuthoritativePublicDefinitionV1 } from './context-graph-meta-confirmation.js';
import { rfc64UnregisteredAuthorityOwnerV1 } from './rfc64/unregistered-authority-transport-v1.js';

/** Peers one resolution asks: the graph's owner first when the node can name it, then connected peers. */
export const SUB_GRAPH_RESOLUTION_MAX_PEERS = 3;
/**
 * Nodes of the owner's wallet one resolution asks besides those, when only the
 * wallet in the graph's id names the owner ({@link ownerNodesByWallet}).
 */
export const SUB_GRAPH_RESOLUTION_MAX_OWNER_NODES = 2;

/**
 * Whose the graph is: this node's (its peer id, or one of its wallets), somebody
 * else's (a peer the graph names, or the wallet in its id), or nothing here says.
 */
export type SubGraphLookupOwnership = 'this-node' | 'other' | 'unknown';

/** What finding them needs of the agent. */
export interface SubGraphLookupPeersAgent {
  readonly peerId: string;
  /** Whether `agentAddress` is one of this node's own wallets. */
  hasLocalAgent(agentAddress: string): boolean;
  readonly store: TripleStore;
  readonly node: { libp2p: { getConnections(): Array<{ remotePeer: { toString(): string } }> } };
  readonly discovery: {
    findCurrentAgentPeerIds(
      agentAddress: string,
      options: { limit: number; signal?: AbortSignal; isLive?: (peerId: string) => boolean },
    ): Promise<string[]>;
  };
  resolveCuratorPeerId(contextGraphId: string, options: { signal?: AbortSignal }): Promise<string | undefined>;
  resolveRfc64UnregisteredAuthoritySeedPeersV1(options: { contextGraphId?: string; maxPeers?: number }): readonly string[];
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
export async function resolutionPeers(
  agent: SubGraphLookupPeersAgent,
  contextGraphId: string,
  signal: AbortSignal,
): Promise<{
  readonly connected: readonly string[];
  readonly owners: readonly string[];
  readonly unknownOwner?: string;
  readonly ownership: SubGraphLookupOwnership;
}> {
  // An owner this node cannot name still leaves the connected peers to ask.
  const owner = await agent.resolveCuratorPeerId(contextGraphId, { signal }).catch(() => undefined);
  const ownerInId = rfc64UnregisteredAuthorityOwnerV1(contextGraphId);
  const own = owner === agent.peerId || (ownerInId !== null && agent.hasLocalAgent(ownerInId));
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
    ...(wallet === undefined || owners.length > 0 || own ? {} : { unknownOwner: wallet }),
    ownership: own ? 'this-node' : ownerNamed || ownerInId !== null ? 'other' : 'unknown',
  };
}

function connectedPeerIds(agent: SubGraphLookupPeersAgent): Set<string> {
  return new Set(agent.node.libp2p.getConnections().map((connection) => connection.remotePeer.toString()));
}

/**
 * The owner wallet in the graph's id (`<owner wallet>/<name>`), only for a
 * graph whose public definition this node holds: which node owns a private
 * graph is never looked up this way, and nobody is asked about one for it.
 */
async function publicGraphOwnerWallet(agent: SubGraphLookupPeersAgent, contextGraphId: string): Promise<string | undefined> {
  const wallet = rfc64UnregisteredAuthorityOwnerV1(contextGraphId);
  if (wallet === null) return undefined;
  return await holdsAuthoritativePublicDefinitionV1(agent.store, contextGraphId).catch(() => false) ? wallet : undefined;
}

/** The first {@link SUB_GRAPH_RESOLUTION_MAX_OWNER_NODES} of {@link listedNodesOfWallet}. */
export async function ownerNodesByWallet(agent: SubGraphLookupPeersAgent, wallet: string, signal: AbortSignal): Promise<string[]> {
  return (await listedNodesOfWallet(agent, wallet, signal)).slice(0, SUB_GRAPH_RESOLUTION_MAX_OWNER_NODES);
}

/**
 * The nodes this node's agent registry lists for `wallet`, never this one:
 * connected ones first, then the newest. An entry is the listed node's own
 * word. That is enough here: it only decides who is asked, and any peer may
 * serve a registration.
 */
export async function listedNodesOfWallet(agent: SubGraphLookupPeersAgent, wallet: string, signal: AbortSignal): Promise<string[]> {
  const connected = connectedPeerIds(agent);
  try {
    const listed = await agent.discovery.findCurrentAgentPeerIds(wallet, {
      limit: 16, signal, isLive: (peerId) => connected.has(peerId),
    });
    const others = listed.filter((peerId) => peerId !== agent.peerId);
    return [
      ...others.filter((peerId) => connected.has(peerId)),
      ...others.filter((peerId) => !connected.has(peerId)),
    ];
  } catch {
    throwIfOperationAborted(signal);
    return [];
  }
}
