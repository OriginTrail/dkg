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

import { createOperationContext, deriveCuratorDidFromCgId, Logger } from '@origintrail-official/dkg-core';
import type { Quad, TripleStore } from '@origintrail-official/dkg-storage';

import { rememberBounded } from './bounded-map.js';
import { CURATOR_NODE_PROOF_VALIDITY_MS, PROTOCOL_CURATOR_NODE_PROOF } from './curator-node-proof.js';
import {
  approvingCuratorPeerId, curatorWalletOf, signedPeerWalletsOf, type PeerMetadataHost,
} from './private-graph-member-proof.js';

type ListedOwnerPeersStore = Pick<TripleStore, 'query' | 'insert' | 'delete'>;
/** An entry of the phonebook. */
type ListedPeer = { readonly agentAddress?: string; readonly peerId: string };

export interface OwnerPeerHost extends Pick<PeerMetadataHost, 'getOwnCgMetaFacts'> {
  readonly store: ListedOwnerPeersStore;
  /** False when the peer is known not to support the protocol; undefined when that is not known. */
  peerAdvertisesProtocol(peerId: string, protocol: string): Promise<boolean | undefined>;
  /** False also for a graph whose id names no wallet. */
  askForCuratorNodeProof(peerId: string, contextGraphId: string, signal: AbortSignal): Promise<boolean>;
}

const MAX_PROVEN_PEERS = 1_024;
/** Marks in the store; the phonebook of Base mainnet had about 1,900 entries in September 2026. */
const MAX_KEPT_MARKS = 10_000;
/** A peer that was asked and has not shown it is not asked again by a search for this long: after the first time, and later. */
const OWNER_PEER_FIRST_ASK_AGAIN_AFTER_MS = 60_000;
const OWNER_PEER_ASK_AGAIN_AFTER_MS = 10 * 60_000;
/** Node-local: `urn:dkg:local:*` graphs are never served or synced. A chain reset clears this one (`chain-reset-wipe.ts`). */
const GRAPH = 'urn:dkg:local:listed-owner-peers';
const WALLET = `${GRAPH}:wallet`;
const keyOf = (graphOrOwner: string, peerId: string): string => `${peerId}\n${graphOrOwner}`;
/** The key of an entry with a peer id and a wallet that can be real. */
const LISTED_PEER = /^[1-9A-HJ-NP-Za-km-z]{1,128}\n0x[0-9a-f]{40}$/;
const markOf = (key: string): Quad => {
  const [peerId, wallet] = key.split('\n');
  return { graph: GRAPH, subject: `${GRAPH}:${peerId}`, predicate: WALLET, object: `"${wallet}"` };
};

/** Per node: when each peer answered the proof question of a graph. */
const provenAt = new WeakMap<object, Map<string, number>>();

/** Whether this node knows without asking that the peer is a node of the graph's owner. */
export async function isKnownOwnerPeer(host: OwnerPeerHost, contextGraphId: string, peerId: string): Promise<boolean> {
  const isKnown = await hasShownOwner(host, contextGraphId, peerId);
  if (isKnown) await listedOwnerPeersOf(host).forget(ownerOf(contextGraphId), peerId);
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
  /** The mark: its profile came with a fetch for the look-up of an owner. Then no sync pulls the owner's graphs from it. */
  isLeftOut: boolean;
  /** Whether the store has the mark. */
  isKept: boolean;
  /** Whether a sync has left a graph out because of the mark. */
  passedOver: boolean;
  /** When a search asked it in vain the last time, and how often that was. */
  askedAt?: number;
  timesAsked: number;
}

/**
 * The peers that the phonebook lists for a wallet and that have not shown yet
 * that they are the owner's. A sync leaves a marked peer out for all graphs of
 * the owner. The marks are kept in the store, for the next start. An entry ends
 * when the peer shows it, or when the user names the peer.
 */
export class ListedOwnerPeers {
  readonly #entries = new Map<string, ListedOwnerPeer>();
  readonly #store: ListedOwnerPeersStore;
  readonly #maxKept: number;
  readonly #log = new Logger('ListedOwnerPeers');
  #loading: Promise<void> | undefined;
  #writes: Promise<void> = Promise.resolve();
  #saidFull = false;
  /** The fetch that runs, and the list it started with. It stays when the list could not be read at the end. */
  #fetch: { readonly before: Set<string>; findsOwner: () => boolean } | undefined;

  constructor(store: ListedOwnerPeersStore, maxKept = MAX_KEPT_MARKS) {
    this.#store = store;
    this.#maxKept = maxKept;
  }

  /** Runs a fetch of the phonebook. If it is for the look-up of an owner, the peers it brings are marked, for every wallet. */
  async whileFetching(
    listed: () => Promise<readonly ListedPeer[]>, findsOwner: () => boolean, fetch: () => Promise<void>,
  ): Promise<void> {
    const keys = async (): Promise<string[]> => (await listed())
      .map(({ agentAddress, peerId }) => keyOf(agentAddress?.toLowerCase() ?? '', peerId)).filter((key) => LISTED_PEER.test(key));
    const run = this.#fetch ??= { before: new Set(await keys()), findsOwner };
    try {
      await fetch();
    } finally {
      if (run.findsOwner()) {
        run.findsOwner = () => true;
        for (const key of await keys()) if (!run.before.has(key)) this.#entry(key).isLeftOut = true;
        await this.#write(() => this.#keepMarks());
      }
      this.#fetch = undefined;
    }
  }

  /** Whether a sync with the peer is to leave the owner's graphs out. */
  async isLeftOut(owner: string, peerId: string): Promise<boolean> {
    if ((await this.get(owner, peerId))?.isLeftOut) return true;
    return this.#fetch !== undefined && !this.#fetch.before.has(keyOf(owner, peerId)) && this.#fetch.findsOwner();
  }

  async get(owner: string, peerId: string): Promise<ListedOwnerPeer | undefined> {
    await this.#load();
    return this.#entries.get(keyOf(owner, peerId));
  }

  askedInVain(owner: string, peerId: string): void {
    const entry = this.#entry(keyOf(owner, peerId));
    entry.askedAt = Date.now();
    entry.timesAsked += 1;
  }

  wasAskedInVain(owner: string, peerId: string): boolean {
    return this.#entries.get(keyOf(owner, peerId))?.askedAt !== undefined;
  }

  wasAskedLately(owner: string, peerId: string): boolean {
    const { askedAt, timesAsked } = this.#entries.get(keyOf(owner, peerId)) ?? {};
    return askedAt !== undefined
      && Date.now() - askedAt < (timesAsked === 1 ? OWNER_PEER_FIRST_ASK_AGAIN_AFTER_MS : OWNER_PEER_ASK_AGAIN_AFTER_MS);
  }

  /** In their order, with those that were asked in vain last, the longest-asked first. */
  inAskOrder(owner: string, peerIds: readonly string[]): readonly string[] {
    const askedAt = (peerId: string): number => this.#entries.get(keyOf(owner, peerId))?.askedAt ?? 0;
    return [...peerIds].sort((left, right) => askedAt(left) - askedAt(right));
  }

  /** The peer has shown that it is the owner's, or the user says so. A fetch that runs does not mark it again. */
  async forget(owner: string, peerId: string): Promise<void> {
    const key = keyOf(owner, peerId);
    this.#fetch?.before.add(key);
    const entry = await this.get(owner, peerId).catch(() => undefined);
    this.#entries.delete(key);
    if (entry?.isLeftOut) void this.#write(() => this.#store.delete([markOf(key)]));
  }

  #entry(key: string): ListedOwnerPeer {
    const entry = this.#entries.get(key) ?? { isLeftOut: false, isKept: false, passedOver: false, timesAsked: 0 };
    this.#entries.set(key, entry);
    return entry;
  }

  #load(): Promise<void> {
    return this.#loading ??= (async () => {
      const found = await this.#store.query(`SELECT ?peer ?wallet WHERE { GRAPH <${GRAPH}> { ?peer <${WALLET}> ?wallet } }`);
      for (const { peer, wallet } of found.type === 'bindings' ? found.bindings : []) {
        const key = keyOf(/0x[0-9a-f]{40}/.exec(wallet!)?.[0] ?? '', peer!.slice(GRAPH.length + 1));
        Object.assign(this.#entry(key), { isLeftOut: true, isKept: true });
      }
    })().catch((error: unknown) => {
      this.#loading = undefined;
      throw error;
    });
  }

  /** Writes the marks that the store does not have yet, as far as there is room. The others hold until the node stops. */
  async #keepMarks(): Promise<void> {
    await this.#load();
    const marks = [...this.#entries].filter(([, { isLeftOut }]) => isLeftOut);
    const missing = marks.filter(([, { isKept }]) => !isKept);
    const room = this.#maxKept - (marks.length - missing.length);
    if (missing.length > room && !this.#saidFull) {
      this.#saidFull = true;
      this.#log.warn(createOperationContext('sync'), `The store keeps ${this.#maxKept} listed peers that have not shown `
        + 'whose they are, and takes no more. Further ones are remembered until this node stops');
    }
    const kept = missing.slice(0, Math.max(room, 0));
    if (kept.length === 0) return;
    await this.#store.insert(kept.map(([key]) => markOf(key)));
    for (const [, entry] of kept) entry.isKept = true;
  }

  /** One write after the other. A mark that can't be written still holds, and is written with the next ones. */
  #write(work: () => Promise<void>): Promise<void> {
    return this.#writes = this.#writes.then(work).catch((error: unknown) => {
      this.#log.warn(createOperationContext('sync'), 'Could not update the listed peers in the store: '
        + `${error instanceof Error ? error.message : String(error)}`);
    });
  }
}

const listedOwnerPeers = new WeakMap<object, ListedOwnerPeers>();

export function listedOwnerPeersOf(host: Pick<OwnerPeerHost, 'store'>): ListedOwnerPeers {
  let peers = listedOwnerPeers.get(host);
  if (peers === undefined) listedOwnerPeers.set(host, peers = new ListedOwnerPeers(host.store));
  return peers;
}
