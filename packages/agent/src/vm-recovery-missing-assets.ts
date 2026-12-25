// SPDX-License-Identifier: Apache-2.0
import { rememberBounded } from './bounded-map.js';
import type { StoreMutation, StoreMutationObserver } from './internal/store-mutation.js';

const KA_UAL = 'http://dkg.io/ontology/kaUal';

/** How long an asset is asked for at the ordinary pace after a peer first said that it does not have it. */
export const VM_MISSING_ASSET_FRESH_MS = 60 * 60_000;
/** The longest pause between two rounds for an asset that no asked peer has. */
export const VM_MISSING_ASSET_MAX_PAUSE_MS = 6 * 60 * 60_000;
/** How long a peer that gave no answer is left alone, for all resting assets of a graph that it may have. */
export const VM_MISSING_ASSET_UNDECIDED_PAUSE_MS = 15 * 60_000;
/** A store write leads to a look at one resting asset at most this often: sync writes the rows of a share that is already here again. */
export const VM_MISSING_ASSET_STORED_LOOK_MS = 60 * 60_000;
/** Assets remembered; one beyond that is asked for at the ordinary pace. */
export const VM_MISSING_ASSET_MAX_ENTRIES = 5_000;
/** Peers without an answer that are remembered for one asset. */
const MAX_UNDECIDED_PEERS = 256;

export interface MissingAssetSlot {
  readonly localCgId: string;
  readonly onChainCgId: string;
  readonly ordinal: number;
}
export interface MissingAssetTarget extends MissingAssetSlot {
  readonly ual: string;
  readonly merkleRoot: string;
}

interface MissingAsset {
  readonly ual: string;
  readonly merkleRoot: string;
  /** When a peer first said that it does not have the asset; absent before that. */
  since?: number;
  /** End of the last pause; 0 before the first one. */
  pauseUntil: number;
  /** When the share or copy that was stored here since the last look is due for one. */
  lookAt?: number;
  /** The last look that a store write led to. */
  lookedAt?: number;
  /** Peers that were asked and did not say whether they have it: busy, out of reach, or broken off. */
  readonly undecided: Map<string, true>;
  /** Curators of the graph that said that they do not have it. */
  readonly curatorsWithout: Set<string>;
}

/**
 * Which assets no asked peer has, so that they are asked for less and less.
 *
 * In the first hour there is no pause. After that, a round over all connected
 * peers in which nobody had the asset gives it a pause of half the time it has been
 * missing, up to six hours. Then comes the next round over all of them, in the
 * ordinary order. A round without a single "I do not have it" starts no pause.
 *
 * A peer that was busy, could not be reached or broke off may be the only one that
 * has the asset. During the pause it is asked again, alone, every quarter of an
 * hour, and when a pass sees it connected again. While it gives no answer, that is
 * one request for all resting assets of the graph. The same goes for a curator of
 * the graph that was never asked.
 *
 * A share or a copy of the asset that is stored here is looked at (at most once an
 * hour) without asking anybody. The pause ends when an operator starts a pass and
 * when the chain records another version. An asset that this node holds is
 * forgotten. The memory is per process and bounded.
 */
export class VmRecoveryMissingAssets {
  private readonly assets = new Map<string, MissingAsset>();
  private readonly connected = new Map<string, ReadonlySet<string>>();
  /** Per graph and peer without an answer: when it is asked again. */
  private readonly askAgainAt = new Map<string, number>();

  constructor(private readonly options: {
    now(): number;
    curatorPeerIds(localCgId: string): readonly string[];
    maxEntries?: number;
  }) {}

  /** A peer is asked for the asset. It counts as one without an answer until it gives one. */
  noteAsked(target: MissingAssetTarget, peerId: string): void {
    const now = this.options.now();
    const asset: MissingAsset = this.current(target)
      ?? { ual: target.ual, merkleRoot: target.merkleRoot, pauseUntil: 0, undecided: new Map(), curatorsWithout: new Set() };
    rememberBounded(asset.undecided, peerId, true, MAX_UNDECIDED_PEERS);
    this.remember(this.askAgainAt, peerKey(target.localCgId, peerId), now + VM_MISSING_ASSET_UNDECIDED_PAUSE_MS);
    // A pass looks at the store before it asks a peer.
    this.noteLooked(asset, now);
    this.remember(this.assets, slotKey(target), asset);
  }

  /** A peer that was asked does not have the asset. */
  noteMissing(target: MissingAssetTarget, peerId: string): void {
    this.noteAnswered(target.localCgId, peerId);
    const asset = this.current(target);
    if (!asset) return;
    asset.undecided.delete(peerId);
    if (this.options.curatorPeerIds(target.localCgId).includes(peerId)) asset.curatorsWithout.add(peerId);
    asset.since ??= this.options.now();
  }

  /** The peer answers, so the other assets that it may have need not wait. */
  noteAnswered(localCgId: string, peerId: string): void { this.askAgainAt.delete(peerKey(localCgId, peerId)); }

  /** Whether a peer said an hour ago or earlier that it does not have the asset. */
  pastFirstHour(target: MissingAssetTarget): boolean {
    return this.options.now() - (this.current(target)?.since ?? Infinity) >= VM_MISSING_ASSET_FRESH_MS;
  }

  /** Every peer had its turn, and none had the asset. True when it rests from now on. */
  noteRoundOver(target: MissingAssetTarget): boolean {
    const asset = this.current(target);
    const now = this.options.now();
    if (asset?.since === undefined || !this.pastFirstHour(target)) return false;
    // A peer that was asked alone during the pause does not make it longer.
    if (now >= asset.pauseUntil) asset.pauseUntil = now + Math.min(VM_MISSING_ASSET_MAX_PAUSE_MS, (now - asset.since) / 2);
    return true;
  }

  /** A peer that is connected again has its turn in this pass for the assets it gave no answer for. */
  noteConnected(localCgId: string, peerIds: readonly string[]): void {
    const before = this.connected.get(localCgId);
    for (const peerId of peerIds) if (before?.has(peerId) !== true) this.noteAnswered(localCgId, peerId);
    this.remember(this.connected, localCgId, new Set(peerIds));
  }

  /** Whether there is nothing to do for the asset now, given the peers that can be asked. */
  rests(slot: MissingAssetSlot, connectedPeerIds: readonly string[]): boolean {
    const asset = this.assets.get(slotKey(slot));
    if (!asset) return false;
    const now = this.options.now();
    return now < asset.pauseUntil && now < (asset.lookAt ?? Infinity)
      && this.undecidedPeers(slot.localCgId, asset, connectedPeerIds).length === 0;
  }

  /** The only peers to ask while the asset has its pause, possibly none; undefined when all have their turn. */
  duringPause(target: MissingAssetTarget, candidatePeerIds: readonly string[]): string[] | undefined {
    const asset = this.current(target);
    const now = this.options.now();
    if (!asset || now >= asset.pauseUntil) return undefined;
    this.noteLooked(asset, now);
    return this.undecidedPeers(target.localCgId, asset, candidatePeerIds);
  }

  /** Whether the asset is past the ordinary pace. */
  hasRested(target: MissingAssetTarget): boolean { return (this.current(target)?.pauseUntil ?? 0) !== 0; }

  /** An operator starts a pass over the graph: all peers have their turn for each of its assets. */
  endPauses(localCgId: string): void {
    const now = this.options.now();
    for (const [key, asset] of this.assets) if (key.startsWith(`${localCgId}\0`)) asset.pauseUntil = Math.min(asset.pauseUntil, now);
  }

  /**
   * A write named assets: a share names its asset last, in the row that points to
   * it, and a copy replaces the rows of the asset itself. The next pass looks at
   * them, or an hour after the last look for that reason. A removal alone stores
   * nothing.
   */
  noteStored({ quads, removals }: StoreMutation): void {
    if (this.assets.size === 0 || !quads?.length) return;
    const named = new Set(removals?.map(({ subject }) => subject && plainUal(subject)));
    for (const { predicate, object } of quads) if (predicate === KA_UAL) named.add(plainUal(object));
    named.delete(undefined);
    if (named.size === 0) return;
    for (const asset of this.assets.values()) {
      if (!named.has(plainUal(asset.ual))) continue;
      asset.lookAt ??= Math.max(this.options.now(), (asset.lookedAt ?? -Infinity) + VM_MISSING_ASSET_STORED_LOOK_MS);
    }
  }

  /** This node holds the asset. */
  forget(slot: MissingAssetSlot): void { this.assets.delete(slotKey(slot)); }

  /** The chain has another version of the asset: its peers are asked again at the ordinary pace. */
  wake(ual: string): void {
    for (const [key, asset] of this.assets) if (asset.ual === ual) this.assets.delete(key);
  }

  forgetGraph(localCgId: string): void {
    this.connected.delete(localCgId);
    for (const memory of [this.assets, this.askAgainAt]) {
      for (const key of memory.keys()) if (key.startsWith(`${localCgId}\0`)) memory.delete(key);
    }
  }
  clear(): void { this.assets.clear(); this.connected.clear(); this.askAgainAt.clear(); }

  /** Those of the peers that may have the asset, did not say so, and are due to be asked. */
  private undecidedPeers(localCgId: string, asset: MissingAsset, peerIds: readonly string[]): string[] {
    const curators = this.options.curatorPeerIds(localCgId), now = this.options.now();
    return peerIds.filter((peerId) => (asset.undecided.has(peerId) || (curators.includes(peerId) && !asset.curatorsWithout.has(peerId)))
      && now >= (this.askAgainAt.get(peerKey(localCgId, peerId)) ?? 0));
  }

  private noteLooked(asset: MissingAsset, now: number): void {
    if (asset.lookAt === undefined || asset.lookAt > now) return;
    asset.lookedAt = now;
    asset.lookAt = undefined;
  }

  private remember<V>(memory: Map<string, V>, key: string, value: V): void {
    rememberBounded(memory, key, value, this.options.maxEntries ?? VM_MISSING_ASSET_MAX_ENTRIES);
  }

  private current(target: MissingAssetTarget): MissingAsset | undefined {
    const asset = this.assets.get(slotKey(target));
    return asset?.ual === target.ual && asset.merkleRoot === target.merkleRoot ? asset : undefined;
  }
}

/** Some writers put the UAL in angle brackets. */
const plainUal = (ual: string): string => ual.replace(/^<|>$/g, '').toLowerCase();

const slotKey = (slot: MissingAssetSlot): string => `${slot.localCgId}\0${slot.onChainCgId}\0${slot.ordinal}`;

const peerKey = (localCgId: string, peerId: string): string => `${localCgId}\0${peerId}`;

/** Lets the memory see each store write that may have changed something, after its other observer. */
export function withStoredAssets(inner: StoreMutationObserver, noteStored: (mutation: StoreMutation) => void): StoreMutationObserver {
  return {
    begin(mutation) {
      const settle = inner.begin(mutation);
      return (outcome, execution) => {
        settle(outcome, execution);
        if (outcome !== 'unchanged') noteStored(mutation);
      };
    },
  };
}

/** The peers connected now; none before the node has started. */
export function connectedPeerIds(node: unknown): string[] {
  const libp2p = (node as { libp2p?: { getConnections?(): ReadonlyArray<{ remotePeer?: { toString(): string } }> } } | undefined)?.libp2p;
  const peerIds = (libp2p?.getConnections?.() ?? []).map(({ remotePeer }) => remotePeer?.toString());
  return [...new Set(peerIds.filter((peerId) => peerId !== undefined))];
}
