// SPDX-License-Identifier: Apache-2.0

import { rememberBounded } from './bounded-map.js';
import { EXACT_BATCH_STREAM_BUSY_RETRY, type ExactBatchStreamSetback } from './sync/requester/exact-recovery-transport.js';

export interface VmRecoveryStreamSetbackLimits {
  /** How long a peer is left alone after a stream attempt that gave no verdict. */
  readonly holdOffMs: number;
  /** The longest hold-off of a busy peer that takes turns with others. */
  readonly maxHoldOffMs: number;
  /**
   * How long one run of such attempts may go on keeping targets' turns open.
   * Past it the peer is rotated like any other until it completes an exchange.
   */
  readonly streakWindowMs: number;
  /** Broken streams in one run that keep the turn. Busy answers are not counted. */
  readonly maxInterruptedInStreak: number;
  readonly maxEntries: number;
}

export const VM_RECOVERY_STREAM_SETBACK_LIMITS: VmRecoveryStreamSetbackLimits = Object.freeze({
  holdOffMs: 15_000,
  maxHoldOffMs: 10 * 60_000,
  streakWindowMs: 30 * 60_000,
  maxInterruptedInStreak: 2,
  maxEntries: 1_024,
});

export interface VmRecoveryStreamSetbackDecision {
  /**
   * The targets of the attempt keep their turn at this peer, and the peer is
   * asked again once `holdOffMs` has passed. False rotates them as before.
   */
  readonly keepsTurn: boolean;
  readonly holdOffMs: number;
}

/** How a peer is asked that may answer BUSY while other stream peers may have the asset too. */
export interface VmRecoveryBusyTurn {
  /** Further requests to it inside the same fetch. */
  readonly maxBusyRetries: number;
  /** How long it is left alone after a fetch of `fetchMs` that ended with BUSY. */
  readonly holdOffMs: (fetchMs: number) => number;
}

interface StreamPeerState {
  /** The peer completed a stream exchange for this graph while this entry lived. */
  served: boolean;
  /** Start of the current run of attempts without a verdict. */
  streakStartedAt: number | undefined;
  interruptedInStreak: number;
  /** The peer is not asked again before this time. */
  retryAt: number;
  /** Nor before this one, for an asset that another stream peer is left for. */
  turnRetryAt: number;
  touchedAt: number;
}

/**
 * What a stream attempt that ended without a verdict on the peer's data costs
 * that peer in one graph's recovery.
 *
 * A peer that answered BUSY is alive and said so: the assets asked for keep
 * their turn at it. A stream that broke keeps the turn only for a peer that
 * has already completed a stream exchange for this graph, and only a couple of
 * times in a row, so an asset the peer aborts on every time is rotated like
 * before. Either way the peer is left alone for a short hold-off, which is
 * what bounds how often it is asked.
 *
 * While another stream peer may have the asset, a busy one is not asked again
 * inside the same fetch, and its hold-off grows with the number of stream peers
 * and with the time that the BUSY took.
 *
 * Process-local transport history on the caller's monotonic clock. It never
 * says an asset is present or absent anywhere, and forgetting it only restores
 * the ordinary rotation.
 */
export class VmRecoveryStreamSetbackPolicy {
  private readonly entries = new Map<string, StreamPeerState>();

  constructor(private readonly limits: VmRecoveryStreamSetbackLimits = VM_RECOVERY_STREAM_SETBACK_LIMITS) {}

  /** A stream exchange with this peer delivered everything it was asked for. */
  recordServed(localCgId: string, peerId: string, now: number): void {
    const state = this.touch(localCgId, peerId, now);
    state.served = true;
    state.streakStartedAt = undefined;
    state.interruptedInStreak = 0;
    state.retryAt = 0;
    state.turnRetryAt = 0;
  }

  /** `turnHoldOffMs` is the hold-off of a `busyTurn`; it counts whether or not the turn is kept. */
  recordSetback(
    localCgId: string,
    peerId: string,
    kind: ExactBatchStreamSetback,
    now: number,
    turnHoldOffMs?: number,
  ): VmRecoveryStreamSetbackDecision {
    const state = this.touch(localCgId, peerId, now);
    state.streakStartedAt ??= now;
    if (kind === 'stream-interrupted') state.interruptedInStreak += 1;
    const keepsTurn = now - state.streakStartedAt <= this.limits.streakWindowMs
      && (kind === 'responder-busy'
        || (state.served && state.interruptedInStreak <= this.limits.maxInterruptedInStreak));
    state.retryAt = keepsTurn || turnHoldOffMs !== undefined ? now + this.limits.holdOffMs : 0;
    if (turnHoldOffMs !== undefined) state.turnRetryAt = now + turnHoldOffMs;
    return { keepsTurn, holdOffMs: turnHoldOffMs ?? (keepsTurn ? this.limits.holdOffMs : 0) };
  }

  /**
   * The turn of one stream peer for an asset that `candidatePeerIds` can still be
   * asked for. Undefined when no other of them is a stream peer: it is then asked
   * again after each pause, and left alone for the ordinary hold-off.
   *
   * While another one is free, a BUSY sends the asset there at once. Only the last
   * free one is asked again after each pause. The hold-off is as long as one peer,
   * asked again after each pause, would take for the requests of a whole round, or
   * for this peer's further requests from each of the others. So busy peers together
   * get no more requests over time than they did when each was asked after each pause.
   */
  busyTurn(
    localCgId: string, peerId: string,
    candidatePeerIds: readonly string[], streamPeerIds: ReadonlySet<string>, now: number,
  ): VmRecoveryBusyTurn | undefined {
    const others = candidatePeerIds.filter((candidate) => candidate !== peerId && streamPeerIds.has(candidate));
    if (others.length === 0 || !streamPeerIds.has(peerId)) return undefined;
    const pauses = EXACT_BATCH_STREAM_BUSY_RETRY.backoffMs;
    const pausesMs = pauses.reduce((sum, ms) => sum + ms, 0);
    const last = others.every((other) => this.heldOff(localCgId, other, now));
    return {
      maxBusyRetries: last ? pauses.length : 0,
      holdOffMs: (fetchMs) => {
        const series = pauses.length + 1, round = streamPeerIds.size + pauses.length;
        const holdOffMs = last
          ? Math.max(round, (streamPeerIds.size - 1) * series) * fetchMs / series
          : round * (fetchMs + pausesMs / series);
        return Math.min(this.limits.maxHoldOffMs, Math.max(this.limits.holdOffMs, Math.round(holdOffMs)));
      },
    };
  }

  /**
   * Whether the peer is still inside the hold-off of its last setback. For an
   * asset that no other stream peer is left for, that is the ordinary one.
   */
  heldOff(localCgId: string, peerId: string, now: number, lastCandidate = false): boolean {
    const state = this.entries.get(this.key(localCgId, peerId));
    return state !== undefined && now < (lastCandidate ? state.retryAt : Math.max(state.retryAt, state.turnRetryAt));
  }

  /** Whether the peer's last stream attempt for this graph was a setback, with no complete exchange since. */
  inSetbackStreak(localCgId: string, peerId: string, now: number): boolean {
    const state = this.entries.get(this.key(localCgId, peerId));
    return state !== undefined && state.streakStartedAt !== undefined
      && now - state.touchedAt <= this.limits.streakWindowMs;
  }

  forgetContextGraph(localCgId: string): void {
    const prefix = `${localCgId}\0`;
    for (const key of this.entries.keys()) {
      if (key.startsWith(prefix)) this.entries.delete(key);
    }
  }

  clear(): void {
    this.entries.clear();
  }

  private touch(localCgId: string, peerId: string, now: number): StreamPeerState {
    const key = this.key(localCgId, peerId);
    let state = this.entries.get(key);
    // History older than one streak window is not "the current recovery".
    if (state !== undefined && now - state.touchedAt > this.limits.streakWindowMs) state = undefined;
    state ??= { served: false, streakStartedAt: undefined, interruptedInStreak: 0, retryAt: 0, turnRetryAt: 0, touchedAt: now };
    state.touchedAt = now;
    rememberBounded(this.entries, key, state, this.limits.maxEntries);
    return state;
  }

  private key(localCgId: string, peerId: string): string {
    return `${localCgId}\0${peerId}`;
  }
}
