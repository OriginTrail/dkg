// SPDX-License-Identifier: Apache-2.0

/**
 * Which peers have shown that they are a node of a private graph's owner.
 *
 * A peer has shown it when it approved this node's join, when the owner's
 * wallet signed a sync request for the graph on it, or when it answers the
 * proof question (`curator-node-proof.ts`). A node that does not support the
 * question can show it in the first two ways only.
 *
 * The search for the owner's node (`dkg-agent-agents-phonebook.ts`) and the
 * member list before a share (`curator-meta-refresh.ts`) go by this.
 */

import { rememberBounded } from './bounded-map.js';
import { CURATOR_NODE_PROOF_VALIDITY_MS, PROTOCOL_CURATOR_NODE_PROOF } from './curator-node-proof.js';
import {
  approvingCuratorPeerId, curatorWalletOf, signedPeerWalletsOf, type PeerMetadataHost,
} from './private-graph-member-proof.js';

export interface OwnerPeerHost extends Pick<PeerMetadataHost, 'getOwnCgMetaFacts'> {
  /** False when the peer is known not to support the protocol; undefined when that is not known. */
  peerAdvertisesProtocol(peerId: string, protocol: string): Promise<boolean | undefined>;
  /** False also for a graph whose id names no wallet. */
  askForCuratorNodeProof(peerId: string, contextGraphId: string, signal: AbortSignal): Promise<boolean>;
}

const MAX_PROVEN_PEERS = 1_024;
const MAX_SEARCH_CONNECTIONS = 1_024;
const keyOf = (contextGraphId: string, peerId: string): string => `${peerId}\n${contextGraphId}`;

/** Per node: when each peer answered the proof question of a graph. */
const provenAt = new WeakMap<object, Map<string, number>>();

/** Whether this node knows without asking that the peer is a node of the graph's owner. */
export async function isKnownOwnerPeer(host: OwnerPeerHost, contextGraphId: string, peerId: string): Promise<boolean> {
  const answeredAt = provenAt.get(host)?.get(keyOf(contextGraphId, peerId));
  if (answeredAt !== undefined && Date.now() - answeredAt < CURATOR_NODE_PROOF_VALIDITY_MS) return true;
  if (await approvingCuratorPeerId(host, contextGraphId) === peerId) return true;
  const signer = signedPeerWalletsOf(host).walletOf(contextGraphId, peerId);
  return signer !== undefined && signer === curatorWalletOf(contextGraphId, await host.getOwnCgMetaFacts(contextGraphId));
}

/**
 * Whether the peer has shown that it is a node of the graph's owner; asks it
 * when that is not known yet. An answer counts for as long as the proof holds.
 * Never throws: a failed question is a "no".
 */
export async function showsOwnerPeer(
  host: OwnerPeerHost, contextGraphId: string, peerId: string, signal: AbortSignal,
): Promise<boolean> {
  try {
    if (await isKnownOwnerPeer(host, contextGraphId, peerId)) return true;
    if (await host.peerAdvertisesProtocol(peerId, PROTOCOL_CURATOR_NODE_PROOF) === false) return false;
    if (!await host.askForCuratorNodeProof(peerId, contextGraphId, signal)) return false;
    const proven = provenAt.get(host) ?? new Map<string, number>();
    provenAt.set(host, proven);
    rememberBounded(proven, keyOf(contextGraphId, peerId), Date.now(), MAX_PROVEN_PEERS);
    return true;
  } catch {
    return false;
  }
}

/** The part of libp2p that tells when the last connection to a peer has ended. */
interface PeerDisconnects {
  addEventListener?(type: 'peer:disconnect', listener: (event: { readonly detail: { toString(): string } }) => void): void;
}

/**
 * The connections that only the search for a graph's owner has made, to peers
 * that have not shown yet that they are the owner's. A new connection starts a
 * sync of its own, so until the peer has shown it, that sync leaves the graph
 * out, as if the search had not connected the two. The end of the connection
 * ends this, too.
 */
class OwnerSearchConnections {
  /** With each one, whether a sync has left the graph out. */
  readonly #held = new Map<string, boolean>();
  #watched?: PeerDisconnects;

  /** Before the first connection of a started node: learn when the last connection to a peer has ended. */
  watch(libp2p: PeerDisconnects): void {
    if (this.#watched === libp2p) return;
    this.#watched = libp2p;
    this.#held.clear();
    libp2p.addEventListener?.('peer:disconnect', ({ detail }) => {
      for (const key of this.#held.keys()) if (key.startsWith(`${detail.toString()}\n`)) this.#held.delete(key);
    });
  }

  hold(contextGraphId: string, peerId: string): void {
    rememberBounded(this.#held, keyOf(contextGraphId, peerId), false, MAX_SEARCH_CONNECTIONS);
  }

  /** Whether a sync with the peer is to leave the graph out; it then counts as left out. */
  leavesOut(contextGraphId: string, peerId: string): boolean {
    const key = keyOf(contextGraphId, peerId);
    if (!this.#held.has(key)) return false;
    this.#held.set(key, true);
    return true;
  }

  /** The peer is treated as any other again. Whether a sync has left the graph out until now. */
  release(contextGraphId: string, peerId: string): boolean {
    const key = keyOf(contextGraphId, peerId);
    const wasLeftOut = this.#held.get(key) === true;
    this.#held.delete(key);
    return wasLeftOut;
  }
}

const searchConnections = new WeakMap<object, OwnerSearchConnections>();

export function ownerSearchConnectionsOf(host: object): OwnerSearchConnections {
  let connections = searchConnections.get(host);
  if (connections === undefined) searchConnections.set(host, connections = new OwnerSearchConnections());
  return connections;
}
