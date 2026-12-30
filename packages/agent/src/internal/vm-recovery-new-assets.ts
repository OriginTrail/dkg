// SPDX-License-Identifier: Apache-2.0
import { rememberBounded } from '../bounded-map.js';
import type { MissingAssetSlot } from '../vm-recovery-missing-assets.js';

/** How long an asset, or another version of one, is new after the chain's event of it. */
export const VM_NEW_ASSET_MS = 10 * 60_000;
/** The first pause of a new asset. Each further one is twice as long. */
export const VM_NEW_ASSET_PAUSE_MS = 10_000;
/** Pauses end at multiples of this, so that the assets of a graph share its passes. */
const PAUSE_GRID_MS = 5_000;
/** So many versions of one asset are remembered: an asset can be updated for years. */
const MAX_VERSIONS = 8;

/** A position in a graph, and the asset that is missing there. */
interface MissingAt extends MissingAssetSlot {
  readonly kaId: string;
}

interface MissingAsset extends MissingAt {
  readonly merkleRoot: string;
}

interface News {
  /** When the chain's event arrived. */
  readonly since: number;
  /** The version that the last event of an update named. */
  readonly reported?: string;
  /** The versions that fetches asked for or met, the last ones. */
  readonly met: readonly string[];
}

interface Rounds extends MissingAt {
  /** The news that these belong to: another version starts anew. */
  readonly since: number;
  /** How often every known peer was asked for the asset. */
  readonly done: number;
  readonly nextAt: number;
  /** Whether the timer still has to set off the pass of the next round. */
  wakes: boolean;
}

const keyOf = ({ localCgId, onChainCgId, ordinal }: MissingAssetSlot): string => `${localCgId}\0${onChainCgId}\0${ordinal}`;

/**
 * Which missing assets are new, and when to ask for them again (#4550).
 *
 * Other nodes have an asset some seconds after the chain confirmed it, so the first questions often come too early.
 * What follows a fetch without success is made for assets that have been missing for long: their whole graph pauses
 * for a minute, and then nothing asks for a pass but the graph's next chain event or its turn in the sweep, which
 * takes minutes on a node that follows many graphs. A new asset therefore does not wait for the pause of its graph.
 * It has rounds of its own: every known peer is asked at once, and again after about 10, 20, 40, 80 ... seconds. A
 * timer sets off the passes for them, and in between no pass asks for it, whatever else happens in its graph.
 *
 * New is what the chain's events report, for ten minutes: an asset that was registered, or another version of one.
 * After that it waits like any other. The assets that a graph already had when the node began to follow it are not
 * new, however many of them are missing: asking for all of them at this pace would only keep the other nodes busy.
 */
export class VmRecoveryNewAssets {
  /** By the asset's id on chain. */
  private readonly news = new Map<string, News>();
  /** By its position in a graph: the asset that a pass found missing there last. */
  private readonly missing = new Map<string, MissingAt>();
  /** By position too. */
  private readonly rounds = new Map<string, Rounds>();
  private wake: { readonly at: number; readonly timer: ReturnType<typeof setTimeout> } | undefined;

  /** Set by the node's scheduler: a new asset of the graph is due, ask for a pass. Must not throw, as a timer calls it. */
  onDue: ((localCgId: string) => void) | undefined;

  constructor(private readonly options: { now(): number; readonly maxEntries: number }) {}

  /**
   * The chain's event of an asset: it was registered, or `updatedTo` is its version now. Returns the positions where it
   * is missing already. An event can be handled twice, and a fetch can meet a version before its event: that is no news.
   */
  noteEvent(kaId: string, updatedTo?: string): readonly MissingAssetSlot[] {
    const known = this.news.get(kaId);
    const reported = updatedTo?.toLowerCase();
    if (reported === undefined ? known : known?.reported === reported || known?.met.includes(reported)) return [];
    const slots = [...this.known()].filter((asset) => asset.kaId === kaId);
    // A copy that is here in an older version is refreshed elsewhere.
    if (reported !== undefined && slots.length === 0) return [];
    this.remember(kaId, { since: this.options.now(), reported });
    return slots;
  }

  /**
   * A fetch asked for one version, and after it the chain names another. True when the node should ask for that one at
   * once, which is the first time that it comes up. Two endpoints that disagree for a while name both by turns.
   */
  noteOtherVersion(kaId: string, askedFor: string, named: string): boolean {
    const met = this.news.get(kaId)?.met ?? [];
    const versions = [askedFor.toLowerCase(), named.toLowerCase()];
    if (met.includes(versions[1]!)) return false;
    this.remember(kaId, { since: this.options.now(), met: [...met.filter((root) => !versions.includes(root)), ...versions] });
    return true;
  }

  /** A pass found the asset missing. True while it is new. */
  noteMissing({ localCgId, onChainCgId, ordinal, kaId }: MissingAsset): boolean {
    const asset = { localCgId, onChainCgId, ordinal, kaId };
    rememberBounded(this.missing, keyOf(asset), asset, this.options.maxEntries);
    return this.isNew(kaId);
  }

  /** The chain's events reported the asset, or this version of it, not long ago. */
  isNew(kaId: string): boolean { return this.newSince(kaId) !== undefined; }

  /** The asset is new, and nobody asks for it before its next round. */
  waits(asset: MissingAt): boolean {
    const rounds = this.rounds.get(keyOf(asset));
    return rounds !== undefined && rounds.since === this.newSince(asset.kaId) && rounds.nextAt > this.options.now();
  }

  /** Whether a pass for new assets leaves the position out: no asset is known to be missing there, or it is older or waits. */
  rests(slot: MissingAssetSlot): boolean {
    const kaId = (this.missing.get(keyOf(slot)) ?? this.rounds.get(keyOf(slot)))?.kaId;
    return kaId === undefined || this.newSince(kaId) === undefined || this.waits({ ...slot, kaId });
  }

  /** Whether a new asset of the graph is known to be missing that no pass has asked for in its present round. */
  isDue({ localCgId, onChainCgId }: Omit<MissingAssetSlot, 'ordinal'>): boolean {
    for (const asset of this.known()) {
      // The graph can have been another one on chain before.
      if (asset.localCgId === localCgId && asset.onChainCgId === onChainCgId
        && this.newSince(asset.kaId) !== undefined && !this.waits(asset)) return true;
    }
    return false;
  }

  /**
   * A pass has asked for the asset, and nothing goes on at once: its pause begins, also when its round broke off.
   * A pause that runs already, because every known peer was asked, stays as it is.
   */
  endRound(asset: MissingAsset): void {
    if (!this.waits(asset)) this.nextRoundAt(asset, Number.POSITIVE_INFINITY);
  }

  /** Every known peer was asked for the asset, and it did not come. When to ask again: then, or sooner while it is new. */
  nextRoundAt(asset: MissingAsset, then: number): number {
    const key = keyOf(asset);
    const since = this.newSince(asset.kaId);
    if (since === undefined) return then;
    const { met } = this.news.get(asset.kaId)!;
    const version = asset.merkleRoot.toLowerCase();
    if (!met.includes(version)) this.remember(asset.kaId, { met: [...met, version] });
    const before = this.rounds.get(key);
    const done = before?.since === since ? before.done + 1 : 1;
    const pauseEnds = this.options.now() + VM_NEW_ASSET_PAUSE_MS * 2 ** (done - 1);
    const nextAt = Math.min(Math.round(pauseEnds / PAUSE_GRID_MS) * PAUSE_GRID_MS, then);
    rememberBounded(this.rounds, key, {
      localCgId: asset.localCgId, onChainCgId: asset.onChainCgId, ordinal: asset.ordinal, kaId: asset.kaId,
      since, done, nextAt, wakes: nextAt < since + VM_NEW_ASSET_MS,
    }, this.options.maxEntries);
    this.arm();
    return nextAt;
  }

  /** The asset is there. */
  forget(slot: MissingAssetSlot): void {
    this.missing.delete(keyOf(slot));
    if (this.rounds.delete(keyOf(slot))) this.arm();
  }

  /** The graph's assets stay new, but their pauses start anew. */
  forgetGraph(localCgId: string): void {
    for (const [key, rounds] of this.rounds) if (rounds.localCgId === localCgId) this.rounds.delete(key);
    this.arm();
  }

  clear(): void {
    this.news.clear();
    this.missing.clear();
    this.rounds.clear();
    this.arm();
  }

  /** The assets known to be missing. Many older ones can be found missing between two rounds, more than `missing` holds. */
  private *known(): Iterable<MissingAt> {
    yield* this.missing.values();
    for (const [key, rounds] of this.rounds) if (!this.missing.has(key)) yield rounds;
  }

  private newSince(kaId: string): number | undefined {
    const since = this.news.get(kaId)?.since;
    return since !== undefined && this.options.now() - since < VM_NEW_ASSET_MS ? since : undefined;
  }

  private remember(kaId: string, changes: Partial<News>): void {
    const { met, ...news }: News = { since: this.options.now(), met: [], ...this.news.get(kaId), ...changes };
    rememberBounded(this.news, kaId, { ...news, met: met.slice(-MAX_VERSIONS) }, this.options.maxEntries);
  }

  /** Keep the one timer at the first pause that ends. */
  private arm(): void {
    let next = Number.POSITIVE_INFINITY;
    if (this.onDue) for (const { wakes, nextAt } of this.rounds.values()) if (wakes) next = Math.min(next, nextAt);
    if (next === this.wake?.at) return;
    clearTimeout(this.wake?.timer);
    this.wake = undefined;
    if (next === Number.POSITIVE_INFINITY) return;
    const timer = setTimeout(() => this.askForDue(), Math.max(0, Math.ceil(next - this.options.now())));
    timer.unref?.();
    this.wake = { at: next, timer };
  }

  private askForDue(): void {
    this.wake = undefined;
    const now = this.options.now();
    const graphs = new Set<string>();
    for (const rounds of this.rounds.values()) {
      if (!rounds.wakes || rounds.nextAt > now) continue;
      rounds.wakes = false;
      graphs.add(rounds.localCgId);
    }
    this.arm();
    for (const localCgId of graphs) this.onDue?.(localCgId);
  }
}
