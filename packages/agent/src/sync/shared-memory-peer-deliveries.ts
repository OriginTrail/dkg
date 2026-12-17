// SPDX-License-Identifier: Apache-2.0

import { AsyncLocalStorage } from 'node:async_hooks';

const requestScope = new AsyncLocalStorage<SharedMemoryRequestScope>();

/**
 * One caller's shared-memory transfer. A caller joining an existing single
 * flight waits on its physical requests too. A caller queued behind a different
 * flight must never inherit that flight's silence, even for the same graph.
 */
export class SharedMemoryRequestScope {
  #transfer = Symbol();

  run<T>(work: () => T): T {
    return requestScope.run(this, work);
  }

  static join(transfer: SharedMemoryRequestScope): void {
    const caller = requestScope.getStore();
    if (caller) caller.#transfer = transfer.#transfer;
  }

  matches(transfer: SharedMemoryRequestScope | undefined): boolean {
    return transfer !== undefined && this.#transfer === transfer.#transfer;
  }
}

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
 *
 * It also keeps the requests of a graph this node has sent a peer and is still
 * waiting on (`asking`), each attempt on its own from when the transport writes
 * it to a stream to the peer. A round with none is waiting on this node
 * instead: for local admission, while it builds a request, while the transport
 * admits, dials or queues it, before a retry, or between its requests. Its
 * silence then says nothing about the peer.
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
  /** When each request still unanswered was sent, by peer and graph. */
  readonly #unanswered = new Map<string, Set<{ readonly sentAtMs: number; scope?: SharedMemoryRequestScope }>>();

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
   * Note a request of the graph sent to the peer now. The call it returns
   * notes that the request ended: answered, failed or given up.
   */
  asking(peerId: string, contextGraphId: string): () => void {
    const key = deliveryKey(peerId, contextGraphId);
    const request = { sentAtMs: this.#now(), scope: requestScope.getStore() };
    let requests = this.#unanswered.get(key);
    if (!requests) {
      requests = new Set();
      this.#unanswered.set(key, requests);
    }
    requests.add(request);
    return () => {
      const current = this.#unanswered.get(key);
      if (!current?.delete(request) || current.size > 0) return;
      this.#unanswered.delete(key);
    };
  }

  /**
   * How long the peer has left a request of the graph unanswered: since the
   * oldest one this node still waits on. With a scope, only requests of the
   * transfer that caller started or joined count. Undefined while none are open.
   */
  unansweredForMs(peerId: string, contextGraphId: string, scope?: SharedMemoryRequestScope): number | undefined {
    const requests = this.#unanswered.get(deliveryKey(peerId, contextGraphId));
    if (!requests) return undefined;
    let oldestMs = Number.POSITIVE_INFINITY;
    for (const request of requests) {
      if (!scope || scope.matches(request.scope)) oldestMs = Math.min(oldestMs, request.sentAtMs);
    }
    return Number.isFinite(oldestMs) ? Math.max(0, this.#now() - oldestMs) : undefined;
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
