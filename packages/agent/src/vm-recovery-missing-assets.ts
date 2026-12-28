// SPDX-License-Identifier: Apache-2.0
import { rememberBounded } from './bounded-map.js';
import type { StoreMutation, StoreMutationObserver } from './internal/store-mutation.js';

const KA_UAL = 'http://dkg.io/ontology/kaUal';

/** How long an asset is asked for at the ordinary pace after a peer first said that it does not have it. */
export const VM_MISSING_ASSET_FRESH_MS = 60 * 60_000;
/** The longest time until a peer that does not have the asset is asked for it again. */
export const VM_MISSING_ASSET_MAX_PAUSE_MS = 6 * 60 * 60_000;
/** One question for an older missing asset is due this often, for all graphs together. */
export const VM_MISSING_ASSET_TURN_MS = 15_000;
/** Turns that a graph can save up. */
const MAX_SAVED_TURNS = 20;
/** Turns planned for one pass: one more than it has for three peers, so that another pass follows at once. */
const MAX_TURNS_PER_PASS = 4;
/** Questions that one asset found at a peer adds for it. */
export const VM_MISSING_ASSET_FOUND_QUESTIONS = 20;
/** Such questions that one pass asks, of all peers: fewer than it has room for, so that a fresh asset doesn't wait for them. */
export const VM_MISSING_ASSET_FOUND_QUESTIONS_PER_PASS = 8;
/** How long a peer that gave no answer is left alone, for all older missing assets of a graph. */
export const VM_MISSING_ASSET_UNDECIDED_PAUSE_MS = 15 * 60_000;
/** The first such pause for a peer that has such questions left. It doubles until it is as long as the others'. */
export const VM_MISSING_ASSET_FOUND_PAUSE_MS = 30_000;
/** A store write leads to a look at one resting asset at most this often: sync writes the rows of a share that is already here again. */
export const VM_MISSING_ASSET_STORED_LOOK_MS = 60 * 60_000;
/** Assets remembered; one beyond that is asked for at the ordinary pace. */
export const VM_MISSING_ASSET_MAX_ENTRIES = 5_000;
/** Peers remembered for one asset, and for one graph. */
const MAX_PEERS = 256;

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
  readonly localCgId: string;
  readonly ordinal: number;
  readonly ual: string;
  readonly merkleRoot: string;
  /** The address in the UAL, in lower case. */
  readonly author: string;
  /** When a peer first said that it does not have the asset; absent before that. */
  since?: number;
  /** When the share or copy that was stored here since the last look is due for one. */
  lookAt?: number;
  /** The last look that a store write led to. */
  lookedAt?: number;
  /** When each peer was last asked. */
  readonly askedAt: Map<string, number>;
  /** Those of them that did not say whether they have it: busy, out of reach, or broken off. */
  readonly undecided: Set<string>;
}

interface MissingAssetPeer {
  /** When it was last asked for an older missing asset. */
  turnAt: number;
  /** When it was last asked for an asset of an author that lives on it. */
  ownAt: number;
  /** Set while it gives no answer: when it is asked again. */
  askAgainAt: number;
  /** How many pauses in a row it has had for that. */
  unanswered: number;
  /** When it last had an older missing asset, and the questions left for that reason. */
  foundAt: number;
  questions: number;
  /** When the delivery began that these questions belong to. */
  deliversFrom: number;
}

interface MissingAssetGraph {
  connected: ReadonlySet<string>;
  readonly peers: Map<string, MissingAssetPeer>;
  /** The turns it had saved up at `turnsAt`. */
  turns: number;
  turnsAt: number;
  /** Whether the next turn goes to an author's node. */
  authorNext: boolean;
  /** Which peers this pass asks for which asset. */
  plan: Map<string, readonly string[]>;
  /** The asset of its one turn beside a delivery. */
  turnBeside?: string;
}

/**
 * Whom to ask for the assets that no asked peer has.
 *
 * In the first hour an asset is asked for at the ordinary pace. After that it is
 * asked for in turns: one question every 15 seconds for all graphs together. Each
 * graph's share goes by the square root of its number of such assets: evenly shared,
 * a large graph would wait for weeks, and by the number itself a small one would. A
 * turn goes to the peer of the graph that waited longest for one, for the asset that
 * it was asked for the longest time ago. A peer
 * that does not have an asset is not asked for it again for half the time the asset
 * was missing then, up to six hours.
 *
 * Every second turn goes to the node of an asset's own author, if one is due: to the
 * node that waited longest for such a turn, first for an asset that it was never asked
 * for, then for the one asked for the longest time ago. So an author who is back for a
 * short time is asked for the author's own, also beside the node of many other authors.
 *
 * A peer that has one of these assets may have more: that begins a delivery. Twenty
 * questions to it are due at once, and twenty more with each further find. They use no
 * turns, and an asset that it says it does not have is not asked for again in the same
 * delivery. A pass asks up to eight of them and has one turn beside them, so the other
 * peers don't wait and a fresh asset has its place; the next pass follows at once.
 * While the peer gives no answer, it gets one of these questions after half a minute,
 * and then after pauses that double.
 *
 * A peer that was busy, could not be reached or broke off is asked again every
 * quarter of an hour, and when a pass sees it connected again. While it gives no
 * answer, that is one question, for one asset after the other.
 *
 * A share or a copy of the asset that is stored here is looked at (at most once an
 * hour) without asking anybody. When an operator starts a pass, or the chain records
 * another version, the asset counts as newly missing. One that this node holds is
 * forgotten. The memory is per process and bounded.
 */
export class VmRecoveryMissingAssets {
  private readonly assets = new Map<string, MissingAsset>();
  private readonly graphs = new Map<string, MissingAssetGraph>();

  /** `agentsOnPeer` answers with what is known now, in lower case. */
  constructor(private readonly options: { now(): number; maxEntries?: number; agentsOnPeer?(peerId: string): ReadonlySet<string> }) {}

  /** A peer is asked for the asset. It counts as one without an answer until it gives one. */
  noteAsked(target: MissingAssetTarget, peerId: string): void {
    const now = this.options.now();
    const asset: MissingAsset = this.current(target)
      ?? {
        localCgId: target.localCgId, ordinal: target.ordinal, ual: target.ual, merkleRoot: target.merkleRoot,
        author: target.ual.split('/')[1]?.toLowerCase() ?? '', askedAt: new Map(), undecided: new Set(),
      };
    const graph = this.graph(target.localCgId), peer = peerOf(graph, peerId);
    // Others that it was asked in the same pause count with the first one.
    if (now >= peer.askAgainAt) peer.unanswered += 1;
    const pause = peer.questions > 0 ? VM_MISSING_ASSET_FOUND_PAUSE_MS * 2 ** (peer.unanswered - 1) : Infinity;
    if (this.isOlder(asset)) {
      peer.turnAt = now;
      if (peer.questions > 0 && isOpen(asset, peerId, peer)) peer.questions -= 1;
      else {
        graph.turns -= 1;
        graph.authorNext = !this.options.agentsOnPeer?.(peerId).has(asset.author);
        if (!graph.authorNext) peer.ownAt = now;
      }
      const left = graph.plan.get(slotKey(target))?.filter((planned) => planned !== peerId) ?? [];
      if (left.length > 0) graph.plan.set(slotKey(target), left);
      else graph.plan.delete(slotKey(target));
    }
    peer.askAgainAt = now + Math.min(pause, VM_MISSING_ASSET_UNDECIDED_PAUSE_MS);
    rememberBounded(asset.askedAt, peerId, now, MAX_PEERS);
    asset.undecided.add(peerId);
    // A pass looks at the store before it asks a peer.
    this.noteLooked(asset, now);
    rememberBounded(this.assets, slotKey(target), asset, this.options.maxEntries ?? VM_MISSING_ASSET_MAX_ENTRIES);
  }

  /** A peer that was asked does not have the asset. */
  noteMissing(target: MissingAssetTarget, peerId: string): void {
    noteAnswer(peerOf(this.graph(target.localCgId), peerId));
    const asset = this.current(target);
    if (!asset) return;
    asset.undecided.delete(peerId);
    asset.since ??= this.options.now();
  }

  /** A peer that was asked had the asset, so this node holds it now and may have forgotten it already. */
  noteFound(target: MissingAssetTarget, peerId: string, askedInTurns: boolean): void {
    const peer = peerOf(this.graph(target.localCgId), peerId);
    noteAnswer(peer);
    if (askedInTurns) {
      peer.foundAt = this.options.now();
      if (peer.questions === 0) peer.deliversFrom = peer.foundAt;
      peer.questions += VM_MISSING_ASSET_FOUND_QUESTIONS;
    }
    this.forget(target);
  }

  /** Whether the asset is past the ordinary pace. */
  asksInTurns(target: MissingAssetTarget): boolean { return this.isOlder(this.current(target)); }

  /** A pass over the graph starts. Chooses whom it asks for which older asset, among its candidate peers. */
  plan(localCgId: string, connectedPeerIds: readonly string[], candidatePeerIds: readonly string[]): void {
    const now = this.options.now(), graph = this.graph(localCgId);
    for (const peerId of connectedPeerIds) if (!graph.connected.has(peerId)) peerOf(graph, peerId).askAgainAt = 0;
    graph.connected = new Set(connectedPeerIds);
    graph.plan = new Map();
    graph.turnBeside = undefined;
    const olderIn = new Map<string, number>(), older: Array<[string, MissingAsset]> = [];
    for (const [key, asset] of this.assets) {
      if (!this.isOlder(asset)) continue;
      olderIn.set(asset.localCgId, (olderIn.get(asset.localCgId) ?? 0) + 1);
      if (asset.localCgId === localCgId) older.push([key, asset]);
    }
    if (older.length === 0) return;
    const weights = [...olderIn.values()].reduce((sum, count) => sum + Math.sqrt(count), 0);
    const turnMs = VM_MISSING_ASSET_TURN_MS * weights / Math.sqrt(older.length);
    graph.turns = Math.min(MAX_SAVED_TURNS, graph.turns + (now - graph.turnsAt) / turnMs);
    graph.turnsAt = now;
    const add = (key: string, peerId: string) => graph.plan.set(key, [...graph.plan.get(key) ?? [], peerId]);
    const peers = candidatePeerIds.map((peerId) => ({ peerId, ...peerOf(graph, peerId) })).sort((left, right) => left.turnAt - right.turnAt);
    const due = (peerId: string, isDue: (asset: MissingAsset) => boolean) => older.filter(([, asset]) => isDue(asset))
      .sort(([, left], [, right]) => Math.max(askedAt(left, peerId), 0) - Math.max(askedAt(right, peerId), 0) || left.ordinal - right.ordinal);

    let room = VM_MISSING_ASSET_FOUND_QUESTIONS_PER_PASS;
    for (const { peerId, askAgainAt, foundAt, deliversFrom, questions } of peers) {
      // While it gives no answer, it gets one of them after each pause, and the others have their turns.
      if (room === 0 || questions === 0 || now < askAgainAt) continue;
      const next = due(peerId, (asset) => isOpen(asset, peerId, { foundAt, deliversFrom })).slice(0, askAgainAt > 0 ? 1 : Math.min(questions, room));
      if (next.length === 0) peerOf(graph, peerId).questions = 0;
      for (const [key] of next) add(key, peerId);
      room -= next.length;
    }
    // Beside a delivery there is place for one turn.
    const mostTurns = graph.plan.size > 0 ? 1 : MAX_TURNS_PER_PASS;

    const queues: Array<{ peerId: string; keys: string[] }> = [];
    for (const { peerId, askAgainAt } of peers) {
      if (queues.length === MAX_TURNS_PER_PASS) break;
      if (now < askAgainAt) continue;
      const keys = due(peerId, (asset) => now >= askAgainFrom(asset, peerId)).map(([key]) => key);
      if (keys.length > 0) queues.push({ peerId, keys: askAgainAt > 0 ? keys.slice(0, 1) : keys });
    }
    let authors = peers.flatMap(({ peerId, askAgainAt, ownAt }) => {
      const agents = this.options.agentsOnPeer?.(peerId);
      if (!agents?.size || now < askAgainAt) return [];
      return older.filter(([, asset]) => agents.has(asset.author) && now >= askAgainFrom(asset, peerId))
        .map(([key, asset]) => ({ key, peerId, ownAt, once: askAgainAt > 0, at: Math.max(askedAt(asset, peerId), 0), ordinal: asset.ordinal }));
    }).sort((left, right) => left.ownAt - right.ownAt || left.at - right.at || left.ordinal - right.ordinal);
    let authorNext = graph.authorNext;
    for (let turns = Math.min(mostTurns, Math.floor(graph.turns + 1e-6)); turns > 0 && queues.length > 0; turns -= 1) {
      const own = authorNext ? authors[0] : undefined;
      const at = own ? queues.findIndex(({ peerId }) => peerId === own.peerId) : 0;
      const queue = at < 0 ? undefined : queues.splice(at, 1)[0]!;
      const { peerId } = own ?? queue!;
      // A pass asks one peer for an asset, so another asset goes first.
      const key = own?.key ?? queue!.keys.find((candidate) => !graph.plan.has(candidate)) ?? queue!.keys[0]!;
      add(key, peerId);
      if (mostTurns === 1) graph.turnBeside = key;
      authorNext = !own;
      authors = authors.filter((other) => other.key !== key && !(other.once && other.peerId === peerId));
      // The next one of these goes to another author's node.
      if (own) authors = [...authors.filter((other) => other.peerId !== peerId), ...authors.filter((other) => other.peerId === peerId)];
      const keys = own?.once ? [] : queue?.keys.filter((other) => other !== key) ?? [];
      if (keys.length > 0) queues.push({ peerId, keys });
    }
  }

  /** Whether this pass asks for it in its turn beside a delivery. That goes first: a pass can end with the first assets that a peer delivers. */
  isTurnBeside(slot: MissingAssetSlot): boolean { return this.graphs.get(slot.localCgId)?.turnBeside === slotKey(slot); }

  /** Whether this pass has nothing to do for the asset. */
  rests(slot: MissingAssetSlot): boolean {
    const asset = this.assets.get(slotKey(slot));
    return this.isOlder(asset) && this.options.now() < (asset?.lookAt ?? Infinity)
      && !this.graphs.get(slot.localCgId)?.plan.has(slotKey(slot));
  }

  /** The only peers that this pass asks for the asset, possibly none; undefined at the ordinary pace. */
  plannedPeers(target: MissingAssetTarget, candidatePeerIds: readonly string[]): string[] | undefined {
    const asset = this.current(target);
    if (!asset || !this.isOlder(asset)) return undefined;
    this.noteLooked(asset, this.options.now());
    const planned = this.graphs.get(target.localCgId)?.plan.get(slotKey(target)) ?? [];
    return candidatePeerIds.filter((peerId) => planned.includes(peerId));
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
    this.graphs.delete(localCgId);
    for (const [key, asset] of this.assets) if (asset.localCgId === localCgId) this.assets.delete(key);
  }
  clear(): void { this.assets.clear(); this.graphs.clear(); }

  private isOlder(asset: MissingAsset | undefined): boolean {
    return this.options.now() - (asset?.since ?? Infinity) >= VM_MISSING_ASSET_FRESH_MS;
  }

  private graph(localCgId: string): MissingAssetGraph {
    const graph = this.graphs.get(localCgId)
      ?? { connected: new Set(), peers: new Map(), turns: MAX_SAVED_TURNS, turnsAt: 0, authorNext: true, plan: new Map() };
    rememberBounded(this.graphs, localCgId, graph, this.options.maxEntries ?? VM_MISSING_ASSET_MAX_ENTRIES);
    return graph;
  }

  private noteLooked(asset: MissingAsset, now: number): void {
    if (asset.lookAt === undefined || asset.lookAt > now) return;
    asset.lookedAt = now;
    asset.lookAt = undefined;
  }

  private current(target: MissingAssetTarget): MissingAsset | undefined {
    const asset = this.assets.get(slotKey(target));
    return asset?.ual === target.ual && asset.merkleRoot === target.merkleRoot ? asset : undefined;
  }
}

/** Some writers put the UAL in angle brackets. */
const plainUal = (ual: string): string => ual.replace(/^<|>$/g, '').toLowerCase();

const slotKey = (slot: MissingAssetSlot): string => `${slot.localCgId}\0${slot.onChainCgId}\0${slot.ordinal}`;

const askedAt = (asset: MissingAsset, peerId: string): number => asset.askedAt.get(peerId) ?? -Infinity;

/** When the peer is due to be asked for the asset again, given that it answers. */
function askAgainFrom(asset: MissingAsset, peerId: string): number {
  const at = askedAt(asset, peerId);
  if (asset.undecided.has(peerId)) return at;
  return at + Math.min(VM_MISSING_ASSET_MAX_PAUSE_MS, Math.max(VM_MISSING_ASSET_FRESH_MS, at - asset.since!) / 2);
}

/** Whether a delivering peer is still to be asked for the asset: not asked since the delivery began, or left without an answer before the last find. */
function isOpen(asset: MissingAsset, peerId: string, { foundAt, deliversFrom }: Pick<MissingAssetPeer, 'foundAt' | 'deliversFrom'>): boolean {
  const at = askedAt(asset, peerId);
  return at < deliversFrom || (asset.undecided.has(peerId) && at < foundAt);
}

function peerOf(graph: MissingAssetGraph, peerId: string): MissingAssetPeer {
  const peer = graph.peers.get(peerId) ?? { turnAt: 0, ownAt: 0, askAgainAt: 0, unanswered: 0, foundAt: 0, questions: 0, deliversFrom: 0 };
  rememberBounded(graph.peers, peerId, peer, MAX_PEERS);
  return peer;
}

function noteAnswer(peer: MissingAssetPeer): void {
  peer.askAgainAt = 0;
  peer.unanswered = 0;
}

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
