// SPDX-License-Identifier: Apache-2.0
import { rememberBounded } from './bounded-map.js';
import type { StoreMutation, StoreMutationObserver } from './internal/store-mutation.js';

const KA_UAL = 'http://dkg.io/ontology/kaUal';

/** How long an asset is asked for at the ordinary pace after a peer first said that it does not have it. */
export const VM_MISSING_ASSET_FRESH_MS = 60 * 60_000;
/** The longest pause between two rounds for an asset that no asked peer has. */
export const VM_MISSING_ASSET_MAX_PAUSE_MS = 6 * 60 * 60_000;
/** Tries that a peer which gives no answer is worth before it no longer keeps an asset from resting. */
export const VM_MISSING_ASSET_UNANSWERED_TRIES = 3;
/** A store write ends the pause of one asset at most this often: sync writes the rows of a share that is already here again. */
export const VM_MISSING_ASSET_STORED_LOOK_MS = 60 * 60_000;
/** Assets remembered; one beyond that is asked for at the ordinary pace. */
export const VM_MISSING_ASSET_MAX_ENTRIES = 5_000;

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
  pauseUntil: number;
  /** When the share or copy that was stored here since a peer was last asked is due for a look. */
  lookAt?: number;
  /** The last look that a store write led to. */
  lookedAt?: number;
  /** Peers that said so, and when. A disconnected peer keeps its answer. */
  readonly answeredAt: Map<string, number>;
  /** Tries since the last answer of a peer that was asked and gave none. */
  readonly unanswered: Map<string, number>;
}

/**
 * Which assets no asked peer has, so that they are asked for less and less.
 *
 * In the first hour there is no pause. After that, each clear "I do not have it"
 * gives the asset a pause of half the time it has been missing, up to six hours.
 * Peers that never answered for it come first in the next round, then the one
 * whose answer is the oldest. Only that answer counts: a peer that could not be
 * reached, was busy or broke off ends no round. The pause also ends when such a
 * peer, or a curator of the graph that was never asked, is connected, when a
 * share or a copy of the asset is stored here (at most once an hour), and when the
 * chain records another version. An asset that this node holds is forgotten. The
 * memory is per process and bounded.
 */
export class VmRecoveryMissingAssets {
  private readonly assets = new Map<string, MissingAsset>();
  private readonly connected = new Map<string, ReadonlySet<string>>();

  constructor(private readonly options: {
    now(): number;
    curatorPeerIds(localCgId: string): readonly string[];
    maxEntries?: number;
  }) {}

  noteAsked(target: MissingAssetTarget, peerId: string): void {
    const asset: MissingAsset = this.current(target)
      ?? { ual: target.ual, merkleRoot: target.merkleRoot, pauseUntil: 0, answeredAt: new Map(), unanswered: new Map() };
    asset.unanswered.set(peerId, (asset.unanswered.get(peerId) ?? 0) + 1);
    // A pass looks at the store before it asks a peer.
    if (asset.lookAt !== undefined && asset.lookAt <= this.options.now()) asset.lookedAt = this.options.now();
    asset.lookAt = undefined;
    rememberBounded(this.assets, slotKey(target), asset, this.options.maxEntries ?? VM_MISSING_ASSET_MAX_ENTRIES);
  }

  /** A peer that was asked does not have the asset. True when the asset rests from now on. */
  noteMissing(target: MissingAssetTarget, peerId: string): boolean {
    const asset = this.current(target);
    if (!asset) return false;
    const now = this.options.now();
    asset.unanswered.delete(peerId);
    asset.answeredAt.set(peerId, now);
    asset.since ??= now;
    if (now - asset.since < VM_MISSING_ASSET_FRESH_MS) return false;
    // What was stored while the peer answered has not been looked at yet.
    asset.pauseUntil = Math.min(asset.lookAt ?? Infinity,
      now + Math.min(VM_MISSING_ASSET_MAX_PAUSE_MS, (now - asset.since) / 2));
    return asset.pauseUntil > now;
  }

  /** A peer that is connected again gets new tries for the assets it gave no answer for. */
  noteConnected(localCgId: string, peerIds: readonly string[]): void {
    const before = this.connected.get(localCgId);
    const back = peerIds.filter((peerId) => before?.has(peerId) !== true);
    rememberBounded(this.connected, localCgId, new Set(peerIds), this.options.maxEntries ?? VM_MISSING_ASSET_MAX_ENTRIES);
    if (back.length === 0) return;
    for (const [key, asset] of this.assets) {
      if (asset.unanswered.size === 0 || !key.startsWith(`${localCgId}\0`)) continue;
      for (const peerId of back) if (asset.unanswered.has(peerId)) asset.unanswered.set(peerId, 1);
    }
  }

  /** Whether the asset waits for its next round, given the peers that can be asked now. */
  rests(slot: MissingAssetSlot, connectedPeerIds: readonly string[]): boolean {
    const asset = this.assets.get(slotKey(slot));
    if (!asset || this.options.now() >= asset.pauseUntil) return false;
    const curators = this.options.curatorPeerIds(slot.localCgId);
    return !connectedPeerIds.some((peerId) => {
      const tries = asset.unanswered.get(peerId) ?? 0;
      return tries > 0
        ? tries < VM_MISSING_ASSET_UNANSWERED_TRIES
        : !asset.answeredAt.has(peerId) && curators.includes(peerId);
    });
  }

  /** Whether the asset has left the ordinary pace: its rounds follow `nextRound`. */
  hasRested(target: MissingAssetTarget): boolean {
    return (this.current(target)?.pauseUntil ?? 0) > 0;
  }

  /** The peers for the next round of an asset that has rested, best first; undefined at the ordinary pace. */
  nextRound(target: MissingAssetTarget, candidatePeerIds: readonly string[]): string[] | undefined {
    const asset = this.current(target);
    if (!asset || asset.pauseUntil === 0) return undefined;
    const turn = (peerId: string) => (
      (asset.unanswered.get(peerId) ?? 0) >= VM_MISSING_ASSET_UNANSWERED_TRIES
        ? Number.MAX_VALUE : asset.answeredAt.get(peerId) ?? -1
    );
    return [...candidatePeerIds].sort((left, right) => turn(left) - turn(right));
  }

  /**
   * A write named assets: a share names its asset last, in the row that points to
   * it, and a copy replaces the rows of the asset itself. Their pause ends, so that
   * the next pass looks at them, or an hour after the last look for that reason. A
   * removal alone stores nothing.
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
      asset.pauseUntil = Math.min(asset.pauseUntil, asset.lookAt);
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
    for (const key of this.assets.keys()) if (key.startsWith(`${localCgId}\0`)) this.assets.delete(key);
  }
  clear(): void { this.assets.clear(); this.connected.clear(); }

  private current(target: MissingAssetTarget): MissingAsset | undefined {
    const asset = this.assets.get(slotKey(target));
    return asset?.ual === target.ual && asset.merkleRoot === target.merkleRoot ? asset : undefined;
  }
}

/** Some writers put the UAL in angle brackets. */
const plainUal = (ual: string): string => ual.replace(/^<|>$/g, '').toLowerCase();

const slotKey = (slot: MissingAssetSlot): string => `${slot.localCgId}\0${slot.onChainCgId}\0${slot.ordinal}`;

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
