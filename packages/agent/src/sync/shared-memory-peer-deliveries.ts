// SPDX-License-Identifier: Apache-2.0

/**
 * When each peer last delivered rows of a graph's shared memory, as this node
 * accepted them page by page. A catch-up asks about a peer whose round is still
 * running, or whose answer broke off part-way: a peer that delivered no row
 * since the job began has shown nothing this node lacks, like a peer that
 * failed before its first page. One that delivered rows may hold data this node
 * lacks, and the job keeps waiting for it.
 *
 * Only times are kept, never rows. An entry this registry had to forget answers
 * every later question about its window as "delivered", so forgetting never
 * makes a peer look quiet. Nor does age: while this node keeps a peer's
 * continuation of the graph (`countRetained`), the peer counts as delivered
 * however long ago its rows came.
 */

/**
 * How far before a job a catch-up looks for rows a peer delivered: a round a
 * few minutes before it may have left them unverified. Rows still kept in a
 * selected transfer's continuation count however old they are.
 */
export const SHARED_MEMORY_DELIVERY_LOOKBACK_MS = 15 * 60_000;
/** Longer than the lookback and a catch-up job together. */
export const SHARED_MEMORY_DELIVERY_RETENTION_MS = 60 * 60_000;
/** Peer and graph pairs kept at once; the oldest go first. */
export const SHARED_MEMORY_DELIVERY_MAX_ENTRIES = 4_096;

export class SharedMemoryPeerDeliveries {
  /** In insertion order, oldest first: `record` moves an entry to the end. */
  readonly #lastRowsAtMs = new Map<string, number>();
  readonly #now: () => number;
  /** The newest delivery time this registry forgot. */
  #forgottenThroughMs = Number.NEGATIVE_INFINITY;
  /** Whether this node still keeps a continuation from the peer for the graph. */
  readonly #retainers = new Set<(peerId: string, contextGraphId: string) => boolean>();

  constructor(options: { readonly now?: () => number } = {}) {
    this.#now = options.now ?? (() => Date.now());
  }

  /** Note `rows` rows of the graph accepted from the peer now. */
  record(peerId: string, contextGraphId: string, rows: number): void {
    if (!(rows > 0)) return;
    const key = deliveryKey(peerId, contextGraphId);
    const nowMs = this.#now();
    this.#lastRowsAtMs.delete(key);
    this.#lastRowsAtMs.set(key, nowMs);
    this.#prune(nowMs);
  }

  /**
   * Also count a peer while `retains` says this node keeps its continuation of
   * the graph: rows it delivered, never verified, or snapshots its manifest
   * names that are not held yet. Returns the call that stops counting it.
   */
  countRetained(retains: (peerId: string, contextGraphId: string) => boolean): () => void {
    this.#retainers.add(retains);
    return () => { this.#retainers.delete(retains); };
  }

  /**
   * Whether the peer delivered any row of the graph at or after `sinceMs`, or
   * this node still keeps its continuation of the graph.
   */
  deliveredSince(peerId: string, contextGraphId: string, sinceMs: number): boolean {
    this.#prune(this.#now());
    const lastRowsAtMs = this.#lastRowsAtMs.get(deliveryKey(peerId, contextGraphId));
    return (lastRowsAtMs !== undefined && lastRowsAtMs >= sinceMs)
      || this.#forgottenThroughMs >= sinceMs
      || [...this.#retainers].some((retains) => retains(peerId, contextGraphId));
  }

  #prune(nowMs: number): void {
    for (const [key, atMs] of this.#lastRowsAtMs) {
      const expired = nowMs - atMs > SHARED_MEMORY_DELIVERY_RETENTION_MS;
      if (!expired && this.#lastRowsAtMs.size <= SHARED_MEMORY_DELIVERY_MAX_ENTRIES) return;
      this.#lastRowsAtMs.delete(key);
      this.#forgottenThroughMs = Math.max(this.#forgottenThroughMs, atMs);
    }
  }
}

function deliveryKey(peerId: string, contextGraphId: string): string {
  return `${peerId}\u0000${contextGraphId}`;
}

const registries = new WeakMap<object, SharedMemoryPeerDeliveries>();

/** The registry of one agent (or any other owner), created on first use. */
export function sharedMemoryPeerDeliveriesFor(owner: object): SharedMemoryPeerDeliveries {
  let registry = registries.get(owner);
  if (!registry) {
    registry = new SharedMemoryPeerDeliveries();
    registries.set(owner, registry);
  }
  return registry;
}
