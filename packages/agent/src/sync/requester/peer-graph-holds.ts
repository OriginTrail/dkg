// SPDX-License-Identifier: Apache-2.0
import { readSyncNotServableReply, SyncNotSentError } from '../error-tags.js';
import { type SyncNotServable, type SyncNotServableReason } from '../not-servable.js';

/** First hold after a peer could not serve a whole-graph sync of a graph. */
export const SYNC_PEER_GRAPH_HOLD_BASE_MS = 10 * 60_000;
/** The hold doubles with each consecutive refusal up to this cap. */
export const SYNC_PEER_GRAPH_HOLD_MAX_MS = 60 * 60_000;
/** A hold is lengthened by up to this fraction, never shortened. */
export const SYNC_PEER_GRAPH_HOLD_JITTER = 0.2;
/** Shortest time between two fetches sent in spite of the same hold. */
export const SYNC_PEER_GRAPH_HOLD_EARLY_ASK_MS = 60_000;
const SYNC_PEER_GRAPH_HOLD_MAX_ENTRIES = 4_096;

export interface SyncHoldTarget {
  readonly peerId: string;
  readonly contextGraphId: string;
  readonly phase: string;
  readonly selection: 'full' | 'batch';
  readonly stage: 'walk' | 'start' | 'continuation';
}

export interface SyncPeerGraphHold extends SyncHoldTarget {
  readonly scope: string;
  readonly reason: SyncNotServableReason;
  /** Consecutive refusals; that fetch has not completed from this peer in between. */
  readonly refusals: number;
  readonly heldUntil: number;
  /** Last time the hold was lifted before its end. */
  readonly liftedAt?: number;
  /** Lifted, and not refused since. */
  readonly lifted?: true;
}

function inForce(hold: SyncPeerGraphHold, at: number): boolean {
  return at < hold.heldUntil && hold.lifted !== true;
}

/**
 * The fetches a hold applies to: a whole-graph durable walk of one phase,
 * either the full walk or the walk from a batch id. It mirrors what a responder
 * tells apart when it refuses a request, so a refused metadata walk does not
 * hold the data walk. Shared-memory sync, exact-asset fetches and recovery are
 * outside it (`undefined`).
 */
export function syncPeerGraphHoldScope(fetch: {
  readonly includeSharedMemory: boolean;
  readonly phase: string;
  readonly assetUals?: readonly string[];
  readonly recovery?: boolean;
  readonly sinceBatchId?: string;
}): Pick<SyncHoldTarget, 'phase' | 'selection'> | undefined {
  if (fetch.includeSharedMemory || fetch.assetUals !== undefined || fetch.recovery === true) return undefined;
  return { phase: fetch.phase, selection: fetch.sinceBatchId === undefined ? 'full' : 'batch' };
}

function describeScope(target: SyncHoldTarget): string {
  const stage = target.stage === 'walk' ? '' : ' ' + target.stage;
  return target.phase + (target.selection === 'batch' ? ' from a batch id' : '') + stage;
}

/**
 * Which graphs this node should not ask which peers for, for now.
 *
 * The reconciler's backoff is per peer: it cannot express "this peer serves
 * every graph but one", and it starts over whenever another graph syncs or the
 * connection changes. A peer that answers a whole-graph sync with "not
 * servable" (or whose store deadline ended the request) would give the same
 * answer to the same request, so that one fetch is held for that one peer: the
 * hold doubles with each consecutive refusal up to a cap, the fetch is sent
 * again when it ends, and it clears once the fetch completes from that peer.
 * Other graphs of the peer and other peers of the graph are not affected.
 *
 * Two things lift a hold before it ends, because the peer may answer
 * differently now: a catch-up the user started, and a new connection of the
 * peer, which may have been restarted. Each lifts it at most once a minute. If
 * the peer refuses again, the hold goes on to the end it had, no longer.
 *
 * The hold is enforced where every such fetch passes, the page fetch itself:
 * while it is in force the fetch fails at once with
 * {@link SyncPeerGraphHeldError}, without a request, so each caller's own
 * failure handling applies and no caller has to know about holds.
 */
export class SyncPeerGraphHolds {
  private readonly entries = new Map<string, SyncPeerGraphHold>();
  private readonly now: () => number;
  private readonly random: () => number;
  private readonly baseMs: number;
  private readonly maxMs: number;

  constructor(options: {
    now?: () => number;
    random?: () => number;
    baseMs?: number;
    maxMs?: number;
  } = {}) {
    this.now = options.now ?? Date.now;
    this.random = options.random ?? Math.random;
    this.baseMs = options.baseMs ?? SYNC_PEER_GRAPH_HOLD_BASE_MS;
    this.maxMs = options.maxMs ?? SYNC_PEER_GRAPH_HOLD_MAX_MS;
  }

  private key({ peerId, contextGraphId, phase, selection, stage }: SyncHoldTarget): string {
    return JSON.stringify([peerId, contextGraphId, phase, selection, stage]);
  }

  /**
   * The peer could not serve the fetch. Returns the hold when this starts or
   * extends one, `undefined` when a hold is already in force: a reply to a
   * request that was in flight when the hold began is the same refusal.
   */
  refused(operation: SyncHoldTarget, reply: SyncNotServable, probeUntil?: number): SyncPeerGraphHold | undefined {
    const key = this.key(operation);
    const at = this.now();
    const previous = this.entries.get(key);
    if (previous && at < previous.heldUntil) {
      if (previous.lifted !== true) return undefined;
      const { lifted: _lifted, ...resumed } = previous;
      const hold: SyncPeerGraphHold = { ...resumed, reason: reply.reason };
      this.entries.set(key, hold);
      return hold;
    }
    const refusals = (previous?.refusals ?? 0) + 1;
    const own = Math.min(this.baseMs * 2 ** Math.min(refusals - 1, 30), this.maxMs);
    // The responder's own time left is honoured up to the cap, so a peer cannot
    // put a graph out of reach for longer than this node would by itself.
    // A delta walk has only its expiring responder token to resume from.
    // Give a progressing walk one early probe. Repeated refusals back off normally.
    const hint = reply.retryAfterMs ?? 0;
    const probe = operation.stage === 'continuation' && operation.selection === 'batch' && probeUntil !== undefined
      && at + hint < probeUntil && !previous && hint > 0 && hint < own;
    const period = probe ? hint : Math.min(Math.max(own, hint), this.maxMs);
    const hold: SyncPeerGraphHold = {
      ...operation,
      get scope() { return describeScope(this); },
      reason: reply.reason,
      refusals,
      ...(previous?.liftedAt === undefined ? {} : { liftedAt: previous.liftedAt }),
      heldUntil: at + (probe ? period : Math.ceil(period * (1 + this.random() * SYNC_PEER_GRAPH_HOLD_JITTER))),
    };
    this.entries.delete(key);
    this.entries.set(key, hold);
    this.prune(at);
    return hold;
  }

  /** A new connection of the peer: it may have been restarted, so each of its held fetches may be sent once. */
  peerConnected(peerId: string): void {
    for (const [key, hold] of this.entries) if (hold.peerId === peerId) this.lift(key);
  }

  /** Lift a hold in force, unless that was done less than a minute ago. */
  private lift(key: string): void {
    const hold = this.entries.get(key);
    const at = this.now();
    if (hold === undefined || !inForce(hold, at)) return;
    if (hold.liftedAt !== undefined && at < hold.liftedAt + SYNC_PEER_GRAPH_HOLD_EARLY_ASK_MS) return;
    this.entries.set(key, { ...hold, liftedAt: at, lifted: true });
  }

  /**
   * Only retire the refusal history observed at admission. `userStarted` sends
   * the fetch in spite of a hold (see {@link lift}).
   */
  begin(operation: SyncHoldTarget, report?: (hold: SyncPeerGraphHold) => void, userStarted = false) {
    const key = this.key(operation);
    if (userStarted) this.lift(key);
    const previous = this.entries.get(key);
    return {
      held: previous && inForce(previous, this.now()) ? new SyncPeerGraphHeldError(previous, this.now()) : undefined,
      assertAvailable: () => {
        const held = this.current(operation);
        if (held) throw new SyncPeerGraphHeldError(held, this.now());
      },
      served: () => { if (previous && this.entries.get(key) === previous) this.entries.delete(key); },
      failed: (error: unknown, probeUntil?: number) => {
        const reply = readSyncNotServableReply(error);
        const hold = reply && this.refused(operation, reply, probeUntil);
        if (hold) {
          try { report?.(hold); } catch { /* Logging must preserve the original failure. */ }
        }
      },
    };
  }

  current(target: SyncHoldTarget): SyncPeerGraphHold | undefined {
    const hold = this.entries.get(this.key(target));
    return hold !== undefined && inForce(hold, this.now()) ? hold : undefined;
  }

  /** Holds in force, for diagnostics. */
  snapshot(): SyncPeerGraphHold[] {
    const at = this.now();
    return [...this.entries.values()].filter((hold) => inForce(hold, at));
  }

  private prune(at: number): void {
    // An ended hold is kept so the next refusal extends it; one that was not
    // followed by another attempt within a whole cap is forgotten.
    for (const [key, hold] of this.entries) {
      if (at >= hold.heldUntil + this.maxMs) this.entries.delete(key);
    }
    while (this.entries.size > SYNC_PEER_GRAPH_HOLD_MAX_ENTRIES) {
      this.entries.delete(this.entries.keys().next().value!);
    }
  }
}

const holdsByOwner = new WeakMap<object, SyncPeerGraphHolds>();

/** The holds of one agent; they live as long as the agent object. */
export function syncPeerGraphHoldsFor(owner: object): SyncPeerGraphHolds {
  let holds = holdsByOwner.get(owner);
  if (!holds) {
    holds = new SyncPeerGraphHolds();
    holdsByOwner.set(owner, holds);
  }
  return holds;
}

export function describeSyncPeerGraphHold(hold: SyncPeerGraphHold, now = Date.now()): string {
  const minutes = Math.max(1, Math.round((hold.heldUntil - now) / 60_000));
  return `Context graph "${hold.contextGraphId}" (${hold.scope}) is not syncable from peer ${hold.peerId.slice(-8)} `
    + `right now (${hold.reason}, ${hold.refusals} in a row); asking again in about ${minutes} min`;
}

/**
 * A fetch that was not sent because its hold is in force. It is this node's own
 * decision, not a failure of the peer or of the transport. Its class says so,
 * because its text names the graph and can contain any word.
 */
export class SyncPeerGraphHeldError extends SyncNotSentError {
  constructor(readonly hold: SyncPeerGraphHold, now = Date.now()) {
    super(`not sent: ${describeSyncPeerGraphHold(hold, now)}`);
    this.name = 'SyncPeerGraphHeldError';
  }
}

export function trackSyncWalk(
  holds: SyncPeerGraphHolds, peerId: string, contextGraphId: string,
  fetch: Parameters<typeof syncPeerGraphHoldScope>[0] & { readonly userStarted?: boolean },
  onHold?: (hold: SyncPeerGraphHold) => void,
) {
  const scope = syncPeerGraphHoldScope(fetch);
  const data = fetch.phase === 'data';
  const walk = scope && !data ? holds.begin({ peerId, contextGraphId, ...scope, stage: 'walk' }, onHold, fetch.userStarted) : undefined;
  return {
    heldAtStart: walk?.held,
    page: !data || !scope ? undefined : (offset: number) => {
      const page = holds.begin({ peerId, contextGraphId, ...scope, stage: offset === 0 ? 'start' : 'continuation' }, onHold, fetch.userStarted);
      if (page.held) throw page.held;
      return page;
    },
    observe: (outcome: Promise<{ completed: boolean }>) => outcome.then(
      result => { if (result.completed) walk?.served(); },
      error => { walk?.failed(error); },
    ),
  };
}
