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

import { deriveCuratorDidFromCgId } from '@origintrail-official/dkg-core';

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
const MAX_LISTED_PEERS = 4_096;
/** A peer that was asked and has not shown it is not asked again by a search for this long. */
export const OWNER_PEER_ASK_AGAIN_AFTER_MS = 10 * 60_000;
const keyOf = (graphOrOwner: string, peerId: string): string => `${peerId}\n${graphOrOwner}`;

/** Per node: when each peer answered the proof question of a graph. */
const provenAt = new WeakMap<object, Map<string, number>>();

/** Whether this node knows without asking that the peer is a node of the graph's owner. */
export async function isKnownOwnerPeer(host: OwnerPeerHost, contextGraphId: string, peerId: string): Promise<boolean> {
  const isKnown = await hasShownOwner(host, contextGraphId, peerId);
  if (isKnown) listedOwnerPeersOf(host).forget(ownerOf(contextGraphId), peerId);
  return isKnown;
}

async function hasShownOwner(host: OwnerPeerHost, contextGraphId: string, peerId: string): Promise<boolean> {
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
    listedOwnerPeersOf(host).forget(ownerOf(contextGraphId), peerId);
    return true;
  } catch {
    return false;
  }
}

/** The wallet in the graph's id, in lower case; empty for an id that names none. */
export const ownerOf = (contextGraphId: string): string =>
  deriveCuratorDidFromCgId(contextGraphId)?.slice('did:dkg:agent:'.length).toLowerCase() ?? '';

/** What is remembered of a peer that is listed for an owner and has not shown yet that it is the owner's. */
interface ListedOwnerPeer {
  /** Its profile came with this node's own search. Then no sync pulls the owner's graphs from it. */
  isLeftOut: boolean;
  /** Whether a sync has left a graph out because of that. */
  passedOver: boolean;
  /** When a search asked it in vain. */
  askedAt?: number;
}

/**
 * The peers that the phonebook lists for an owner's wallet and that have not
 * shown yet that they are the owner's. A sync leaves such a peer out for all
 * graphs of the owner if its profile came with this node's own search. An entry
 * ends when the peer shows it, or when the user names the peer; the end of a
 * connection changes nothing.
 */
export class ListedOwnerPeers {
  readonly #entries = new Map<string, ListedOwnerPeer>();
  /** The look-ups that run now, by owner, with the peers that were listed before them. */
  readonly #lookUps = new Map<string, { readonly before: Promise<Set<string>>; count: number }>();

  /**
   * Runs a search's look-up, and remembers the peers that `listed` names after
   * it and not before. A phonebook fetch can go on when the look-up has ended:
   * what it brings until `fetched` counts, too.
   */
  async whileLookingUp<T>(
    owner: string, listed: () => Promise<Set<string>>, lookUp: () => Promise<T>, fetched: () => Promise<void>,
  ): Promise<T> {
    const run = this.#lookUps.get(owner) ?? { before: listed(), count: 0 };
    this.#lookUps.set(owner, run);
    run.count += 1;
    const rememberNew = async (): Promise<void> => {
      const before = await run.before;
      for (const peerId of await listed()) if (!before.has(peerId)) this.#entry(owner, peerId, true);
    };
    let isFetching = true;
    let rest: Promise<void> | undefined;
    try {
      await run.before;
      const found = await lookUp();
      const end = fetched().catch(() => undefined).finally(() => { isFetching = false; });
      await new Promise(setImmediate);
      if (isFetching) rest = end.then(rememberNew);
      await rememberNew();
      return found;
    } finally {
      void Promise.resolve(rest).catch(() => undefined).finally(() => {
        run.count -= 1;
        if (run.count === 0) this.#lookUps.delete(owner);
      });
    }
  }

  /** Whether a sync with the peer is to leave the owner's graphs out. */
  async isLeftOut(owner: string, peerId: string): Promise<boolean> {
    const entry = this.get(owner, peerId);
    if (entry !== undefined) return entry.isLeftOut;
    const run = this.#lookUps.get(owner);
    return run !== undefined && !(await run.before).has(peerId);
  }

  get(owner: string, peerId: string): ListedOwnerPeer | undefined {
    return this.#entries.get(keyOf(owner, peerId));
  }

  askedInVain(owner: string, peerId: string): void {
    this.#entry(owner, peerId, false).askedAt = Date.now();
  }

  wasAskedInVain(owner: string, peerId: string): boolean {
    return this.get(owner, peerId)?.askedAt !== undefined;
  }

  wasAskedLately(owner: string, peerId: string): boolean {
    const askedAt = this.get(owner, peerId)?.askedAt;
    return askedAt !== undefined && Date.now() - askedAt < OWNER_PEER_ASK_AGAIN_AFTER_MS;
  }

  /** In their order, with those that were asked in vain last, the longest-asked first. */
  inAskOrder(owner: string, peerIds: readonly string[]): readonly string[] {
    const askedAt = (peerId: string): number => this.get(owner, peerId)?.askedAt ?? 0;
    return [...peerIds].sort((left, right) => askedAt(left) - askedAt(right));
  }

  /** The peer has shown that it is the owner's, or the user says so. A look-up that runs does not remember it again. */
  forget(owner: string, peerId: string): void {
    this.#entries.delete(keyOf(owner, peerId));
    void this.#lookUps.get(owner)?.before.then((before) => before.add(peerId), () => undefined);
  }

  #entry(owner: string, peerId: string, isLeftOut: boolean): ListedOwnerPeer {
    const entry = this.get(owner, peerId) ?? { isLeftOut, passedOver: false };
    rememberBounded(this.#entries, keyOf(owner, peerId), entry, MAX_LISTED_PEERS);
    return entry;
  }
}

const listedOwnerPeers = new WeakMap<object, ListedOwnerPeers>();

export function listedOwnerPeersOf(host: object): ListedOwnerPeers {
  let peers = listedOwnerPeers.get(host);
  if (peers === undefined) listedOwnerPeers.set(host, peers = new ListedOwnerPeers());
  return peers;
}
