// SPDX-License-Identifier: Apache-2.0

/**
 * Root writes into a private context graph that a peer declined for now,
 * kept and offered to that peer again for a bounded time.
 *
 * A node can decline a member's root write only because it cannot settle its
 * own authority over the graph yet, for instance while its member roster
 * cannot be read from the chain (`resolvePrivateRootLegacyApply` in
 * `swm-read-admission.ts`). It answers such a write as retryable. The share's
 * delivery tracking (`ack-quorum.ts`) sends it again, but only for five
 * minutes, and only with the original envelope, which receivers refuse once
 * it is five minutes old. A refresh that waits for the chain can take longer.
 * The write then never reached that node: a node does not pull root writes
 * from members, and its catalog cannot take a write from a member it cannot
 * confirm.
 *
 * So once a share's tracking has ended, the peers that answered it with
 * "retryable" and never took it are kept here, with the share's message, for
 * {@link PENDING_ROOT_SHARE_TTL_MS}. Every {@link PENDING_ROOT_SHARE_RETRY_MS}
 * one pass sends at most {@link PENDING_ROOT_SHARES_PER_PASS} shares, the one
 * tried longest ago first, each to every peer it still waits for. A share is
 * signed again before it is sent once its envelope is older than
 * {@link PENDING_ROOT_SHARE_RESIGN_AFTER_MS}. A peer is done with a share once
 * it takes it, or declines it for good: by then its authority has settled,
 * and when the graph's catalog owns the root scope, the catalog carries the
 * write. A peer that cannot be reached is tried again, as it may be
 * restarting. A record ends when no peer waits for it, after
 * {@link PENDING_ROOT_SHARE_RESIGN_FAILURES_MAX} failed signings, or after its
 * time. At most {@link PENDING_ROOT_SHARES_MAX} records, of at most
 * {@link PENDING_ROOT_SHARES_MAX_BYTES} together, are kept; the oldest makes
 * room. Nothing here is written to disk: a restarted node keeps none.
 */

import { GOSSIP_ENVELOPE_FRESHNESS_MS } from '@origintrail-official/dkg-core';
import { envelopeSignedAtMs, type OwedShareSendOutcome } from './owed-public-shares.js';

/** How long a share is kept after its tracking ended before it is given up, with a warning. */
export const PENDING_ROOT_SHARE_TTL_MS = 30 * 60_000;
/** Spacing of the passes that offer kept shares again. */
export const PENDING_ROOT_SHARE_RETRY_MS = 30_000;
/** Shares kept at once. */
export const PENDING_ROOT_SHARES_MAX = 64;
/** Bytes the kept shares may hold together, each counted with its envelope. */
export const PENDING_ROOT_SHARES_MAX_BYTES = 32 * 1024 * 1024;
/** Shares one pass offers again. */
export const PENDING_ROOT_SHARES_PER_PASS = 8;
/**
 * A share whose envelope is older than this is signed again before it is
 * sent: receivers refuse an envelope older than `GOSSIP_ENVELOPE_FRESHNESS_MS`,
 * and a send can take up to a minute.
 */
export const PENDING_ROOT_SHARE_RESIGN_AFTER_MS = GOSSIP_ENVELOPE_FRESHNESS_MS - 60_000;
/** Failed signings after which a share is given up. */
export const PENDING_ROOT_SHARE_RESIGN_FAILURES_MAX = 3;
/** Shares one warning names; the others are counted. */
const NAMED_MAX = 3;

export interface PendingRootShareInput<S> {
  readonly shareOperationId: string;
  readonly contextGraphId: string;
  /** The share's payload, signed again into a fresh envelope when `wire` grows old. */
  readonly message: Uint8Array;
  /** What goes on the wire: the share's signed envelope. */
  readonly wire: Uint8Array;
  readonly signedAt: number;
  /** What signs `message` again; opaque here. */
  readonly signer: S;
  /** The peers that answered the share with "retryable" and never took it. */
  readonly peers: readonly string[];
}

/** One kept share, as the ports see it. */
export interface PendingRootShare<S> extends PendingRootShareInput<S> {
  readonly createdAt: number;
  /** Passes that offered the share again; part of each send's message id. */
  readonly attempts: number;
}

interface PendingRecord<S> extends PendingRootShare<S> {
  wire: Uint8Array;
  signedAt: number;
  attempts: number;
  resignFailures: number;
  /** The store's count of shares tried, taken when this one was last tried; 0 while it never was. */
  lastTry: number;
  /** The peers the share still waits for. */
  readonly waiting: Set<string>;
}

/** What the store uses of the agent. */
export interface PendingRootSharePorts<S> {
  /** A fresh envelope for the share's message. */
  resign(share: PendingRootShare<S>): Promise<Uint8Array>;
  send(peerId: string, share: PendingRootShare<S>): Promise<OwedShareSendOutcome>;
  /** False while the agent is not running: a pass then sends nothing. */
  isOpen(): boolean;
  logInfo(message: string): void;
  logWarn(message: string): void;
}

export interface PendingRootSharesOptions {
  /** Defaults to `Date.now`; tests pass their own clock. */
  readonly now?: () => number;
  /** Runs `run` after `ms`; defaults to an unref'd `setTimeout`. */
  readonly schedule?: (run: () => void, ms: number) => { cancel(): void };
  /** Defaults to {@link PENDING_ROOT_SHARES_MAX_BYTES}. */
  readonly maxBytes?: number;
}

function scheduleUnref(run: () => void, ms: number): { cancel(): void } {
  const timer = setTimeout(run, ms);
  (timer as { unref?: () => void }).unref?.();
  return { cancel: () => clearTimeout(timer) };
}

function describeShare(share: { contextGraphId: string; shareOperationId: string }): string {
  return `SWM root share into "${share.contextGraphId}" op=${share.shareOperationId}`;
}

function bytesOf(share: { message: Uint8Array; wire: Uint8Array }): number {
  return share.message.byteLength + share.wire.byteLength;
}

/**
 * Shares given up for one reason, for one warning: every one counted, a few
 * described. It holds no share, so a share given up is let go at once.
 */
class GivenUp {
  #count = 0;
  readonly #named: string[] = [];

  add(share: PendingRecord<unknown>): void {
    this.#count += 1;
    if (this.#named.length < NAMED_MAX) {
      this.#named.push(`${describeShare(share)} (waiting for ${share.waiting.size} peer${share.waiting.size === 1 ? '' : 's'})`);
    }
  }

  warn(warn: (message: string) => void, why: string): void {
    if (this.#count === 0) return;
    const more = this.#count - this.#named.length;
    warn(`${this.#count} SWM root share${this.#count === 1 ? '' : 's'} declined for now ${why}: `
      + this.#named.join('; ') + (more > 0 ? `; and ${more} more` : ''));
  }
}

/** One agent's kept root shares; see the module comment. */
export class PendingRootShares<S> {
  readonly #ports: PendingRootSharePorts<S>;
  readonly #now: () => number;
  readonly #schedule: (run: () => void, ms: number) => { cancel(): void };
  readonly #maxBytes: number;
  /** By operation id, in insertion order: the first record is the oldest. */
  readonly #shares = new Map<string, PendingRecord<S>>();
  /** Shares that made room for newer ones since the last pass. */
  #droppedForRoom = new GivenUp();
  /** Shares tried so far, over all passes: a share's {@link PendingRecord.lastTry} orders the next pass. */
  #tries = 0;
  #timer: { cancel(): void } | undefined;
  #running: Promise<void> | undefined;
  #closed = false;
  /** Bumped by {@link close}: a pass started before it sends nothing more, even after {@link reopen}. */
  #generation = 0;

  constructor(ports: PendingRootSharePorts<S>, options: PendingRootSharesOptions = {}) {
    this.#ports = ports;
    this.#now = options.now ?? (() => Date.now());
    this.#schedule = options.schedule ?? scheduleUnref;
    this.#maxBytes = options.maxBytes ?? PENDING_ROOT_SHARES_MAX_BYTES;
  }

  get size(): number {
    return this.#shares.size;
  }

  get closed(): boolean {
    return this.#closed;
  }

  /** The records, oldest first, with the peers each still waits for; for tests and diagnostics. */
  snapshot(): ReadonlyArray<PendingRootShare<S>> {
    return [...this.#shares.values()].map(({ waiting, ...share }) => ({ ...share, peers: [...waiting] }));
  }

  /** Keep `input` for its peers. A share already kept waits for the peers of both. */
  keep(input: PendingRootShareInput<S>): void {
    const peers = [...new Set(input.peers)];
    if (this.#closed || peers.length === 0) return;
    const kept = this.#shares.get(input.shareOperationId);
    if (kept !== undefined) {
      for (const peerId of peers) kept.waiting.add(peerId);
      return;
    }
    const bytes = bytesOf(input);
    if (bytes > this.#maxBytes) {
      this.#ports.logWarn(`${describeShare(input)} not kept to be offered again: ${bytes} bytes is more than the ${this.#maxBytes} kept for such shares`);
      return;
    }
    let keptBytes = [...this.#shares.values()].reduce((sum, share) => sum + bytesOf(share), 0);
    for (const oldest of this.#shares.values()) {
      if (this.#shares.size < PENDING_ROOT_SHARES_MAX && keptBytes + bytes <= this.#maxBytes) break;
      this.#shares.delete(oldest.shareOperationId);
      keptBytes -= bytesOf(oldest);
      this.#droppedForRoom.add(oldest);
    }
    this.#shares.set(input.shareOperationId, {
      ...input,
      peers,
      createdAt: this.#now(),
      attempts: 0,
      resignFailures: 0,
      lastTry: 0,
      waiting: new Set(peers),
    });
    this.#ports.logInfo(`${describeShare(input)} declined for now by ${peers.length} peer${peers.length === 1 ? '' : 's'} `
      + `(${peers.map((peerId) => peerId.slice(-8)).join(', ')}); offering it again for up to ${PENDING_ROOT_SHARE_TTL_MS / 60_000} min`);
    this.#arm();
  }

  /**
   * {@link keep}, for a share found worth keeping only after an await: it keeps
   * nothing once the store has closed since, even if it reopened.
   */
  keeper(): (input: PendingRootShareInput<S>) => void {
    const generation = this.#generation;
    return (input) => {
      if (generation === this.#generation) this.keep(input);
    };
  }

  /** One pass now; a pass that is running is joined, never doubled. */
  tick(): Promise<void> {
    if (this.#running !== undefined) return this.#running;
    if (this.#closed) return Promise.resolve();
    this.#timer?.cancel();
    this.#timer = undefined;
    const running: Promise<void> = this.#pass(this.#generation).finally(() => {
      if (this.#running === running) this.#running = undefined;
      this.#arm();
    });
    this.#running = running;
    return running;
  }

  /** Resolves once no pass runs. */
  async whenIdle(): Promise<void> {
    while (this.#running !== undefined) await this.#running;
  }

  /**
   * Stop: no pass is scheduled any more, a running pass sends and logs
   * nothing more, and no share is kept until {@link reopen}.
   */
  close(): void {
    this.#closed = true;
    this.#generation += 1;
    this.#timer?.cancel();
    this.#timer = undefined;
    this.#running = undefined;
    this.#shares.clear();
    this.#droppedForRoom = new GivenUp();
  }

  /** Keep shares again after a restart; the store starts with none. */
  reopen(): void {
    this.#closed = false;
  }

  #arm(): void {
    if (this.#closed || this.#timer !== undefined || this.#running !== undefined || this.#shares.size === 0) return;
    this.#timer = this.#schedule(() => {
      this.#timer = undefined;
      void this.tick();
    }, PENDING_ROOT_SHARE_RETRY_MS);
  }

  #open(generation: number): boolean {
    return generation === this.#generation && !this.#closed && this.#ports.isOpen();
  }

  async #pass(generation: number): Promise<void> {
    let sent = 0;
    for (const shareOperationId of this.#sweep()) {
      if (sent >= PENDING_ROOT_SHARES_PER_PASS || !this.#open(generation)) return;
      const share = this.#shares.get(shareOperationId);
      if (share === undefined) continue;
      await this.#offer(share, generation);
      sent += 1;
    }
  }

  /**
   * A pass's start: the shares past their time are given up, and those and
   * the shares dropped to make room since the last pass are warned of. Returns
   * the ids of the shares left, the one tried longest ago first, so that
   * shares that keep waiting take turns with the others (the sort keeps equals
   * oldest first). Ids only, and from a function that has returned: while a
   * pass waits on a send it holds no share but the one being sent, and a share
   * dropped meanwhile to make room is let go.
   */
  #sweep(): string[] {
    const now = this.#now();
    const expired = new GivenUp();
    for (const share of this.#shares.values()) {
      if (now - share.createdAt < PENDING_ROOT_SHARE_TTL_MS) continue;
      this.#shares.delete(share.shareOperationId);
      expired.add(share);
    }
    const warn = (message: string) => this.#ports.logWarn(message);
    expired.warn(warn, `given up after ${PENDING_ROOT_SHARE_TTL_MS / 60_000} min`);
    this.#droppedForRoom.warn(warn, 'dropped to make room for newer ones');
    this.#droppedForRoom = new GivenUp();
    return [...this.#shares.values()].sort((left, right) => left.lastTry - right.lastTry)
      .map((share) => share.shareOperationId);
  }

  async #offer(share: PendingRecord<S>, generation: number): Promise<void> {
    share.attempts += 1;
    this.#tries += 1;
    share.lastTry = this.#tries;
    // While the share was signed again, the store may have closed, or let go of it.
    if (this.#now() - share.signedAt >= PENDING_ROOT_SHARE_RESIGN_AFTER_MS
      && !(await this.#resign(share, generation) && this.#holds(share, generation))) return;
    const peers = [...share.waiting];
    const outcomes = await Promise.all(peers.map((peerId) => settled(() => this.#ports.send(peerId, share), 'failed')));
    if (!this.#open(generation)) return;
    peers.forEach((peerId, index) => {
      const outcome = outcomes[index];
      if (outcome === 'delivered') {
        share.waiting.delete(peerId);
        this.#ports.logInfo(`${describeShare(share)} reached peer ${peerId.slice(-8)} on attempt ${share.attempts}`);
      } else if (outcome === 'rejected') {
        // Declined for good: the peer's authority over the graph has settled.
        // When its catalog owns the root scope, the catalog carries the write.
        share.waiting.delete(peerId);
        this.#ports.logInfo(`${describeShare(share)} declined for good by peer ${peerId.slice(-8)} on attempt ${share.attempts}`);
      }
    });
    if (share.waiting.size === 0) this.#forget(share);
  }

  /** Whether the store is open in `generation` and still holds `share` itself, not a newer record of its operation. */
  #holds(share: PendingRecord<S>, generation: number): boolean {
    return this.#open(generation) && this.#shares.get(share.shareOperationId) === share;
  }

  /**
   * Let go of `share`, if the store still holds it: while a pass waited on its
   * send or signing, it may have made room for newer shares, and its operation
   * may have been kept again since, for peers whose answer came later. That
   * newer record is not `share`'s to drop. True if `share` was let go.
   */
  #forget(share: PendingRecord<S>): boolean {
    if (this.#shares.get(share.shareOperationId) !== share) return false;
    return this.#shares.delete(share.shareOperationId);
  }

  /** Sign the share again; false when that failed, the share then kept for a later pass or given up. */
  async #resign(share: PendingRecord<S>, generation: number): Promise<boolean> {
    try {
      const startedAt = this.#now();
      const wire = await this.#ports.resign(share);
      if (!this.#open(generation)) return false;
      share.wire = wire;
      // Receivers judge freshness by the timestamp inside the envelope: a slow signer must not make it look newer.
      share.signedAt = envelopeSignedAtMs(wire, startedAt);
      share.resignFailures = 0;
      return true;
    } catch (error) {
      if (!this.#open(generation)) return false;
      share.resignFailures += 1;
      const reason = error instanceof Error ? error.message : String(error);
      if (share.resignFailures < PENDING_ROOT_SHARE_RESIGN_FAILURES_MAX) {
        this.#ports.logInfo(`${describeShare(share)} not signed again, kept for the next pass: ${reason}`);
      } else if (this.#forget(share)) {
        this.#ports.logWarn(`${describeShare(share)} given up: not signed again after ${share.resignFailures} tries: ${reason}`);
      }
      return false;
    }
  }
}

/** What `run` resolves with, or `fallback` when it throws or rejects. */
async function settled<T>(run: () => Promise<T>, fallback: T): Promise<T> {
  try {
    return await run();
  } catch {
    return fallback;
  }
}

const pendingRootSharesByAgent = new WeakMap<object, PendingRootShares<unknown>>();

/**
 * The agent's kept root shares, created with `ports()` on first use. `stop()`
 * closes them, so that a share made while the agent stops is not kept, and
 * `start()` reopens them.
 */
export function pendingRootSharesOf<S>(
  agent: object,
  ports: () => PendingRootSharePorts<S>,
  options?: PendingRootSharesOptions,
): PendingRootShares<S> {
  let shares = pendingRootSharesByAgent.get(agent) as PendingRootShares<S> | undefined;
  if (shares === undefined) {
    shares = new PendingRootShares(ports(), options);
    pendingRootSharesByAgent.set(agent, shares as PendingRootShares<unknown>);
  }
  return shares;
}

/** The agent's kept root shares, if it has any store; never creates one. */
export function peekPendingRootShares(agent: object): PendingRootShares<unknown> | undefined {
  return pendingRootSharesByAgent.get(agent);
}
