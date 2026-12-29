// SPDX-License-Identifier: Apache-2.0

/**
 * Refresh of confirmed Verifiable Memory copies after a Knowledge Asset update.
 *
 * An update keeps the KA id and moves its latest on-chain root. The ordinal
 * sweep never revisits a settled ordinal, so a node whose only copy is a
 * confirmed VM copy (a member of a catalog graph, a core outside the update's
 * ACK set) has no other lane that brings the new version. The live
 * `KnowledgeAssetUpdated` nudge records one target per holding graph, and so
 * does the walk when it settles a copy after the chain has named another root
 * ({@link VmRefreshQueue.offerLearned}); a
 * refresh worker the graph's reconcile pass starts works the targets off,
 * reading the chain before it fetches anything.
 *
 * This module owns only the bounded, process-local target set and its retry
 * schedule. A target is a hint: every attempt re-derives the decision from the
 * local copy and the chain, so a stale target costs at most a chain read,
 * never a wrong version.
 *
 * One timer follows that schedule ({@link VmRefreshQueueOptions.onDue}). A
 * failed or delayed target falls due between two passes of its graph, and the
 * periodic sweep takes minutes to come back to a graph on a node that holds
 * many, so the owner is told when to ask for the pass that retries it.
 *
 * The update event is the durable record. The event lane never persists its
 * cursor past the oldest held target's block ({@link VmRefreshQueue.oldestBlockNumber}),
 * so after a restart it replays every event whose target was not settled, and
 * the nudge records the target again. A full set refuses a new target, which
 * fails the event's dispatch, so the lane holds and dispatches it again later.
 * A target held past its maximum age is given up
 * ({@link VmRefreshQueue.expire}): it releases its slot and the lane's cursor,
 * and the copy waits for the KA's next update or an explicit asset fetch.
 */

import { createHash } from 'node:crypto';
import type { KnowledgeAssetUpdateIdentity, KnowledgeAssetVersionSnapshotUnavailable } from '@origintrail-official/dkg-chain';
import { rememberBounded } from './bounded-map.js';

export type VmRefreshTarget = KnowledgeAssetUpdateIdentity & {
  readonly localCgId: string;
  readonly ual: string;
  readonly kaId: bigint;
  /** Root the update event announced, 0x-prefixed lowercase hex. */
  readonly merkleRoot: string;
  /** Required chain-view height when an unseen event arrives behind a held one. */
  readonly proofBlockNumber?: number;
  /**
   * The copy already holds the announced root. Roots name content, not
   * versions, so an update that repeats content (or an A -> B -> A history)
   * can leave the copy at an older version with the same root; the attempt
   * then compares versions with the chain instead of settling on the root.
   */
  readonly checkVersion?: boolean;
}

/** A due target with the failed attempts before it. */
export type VmRefreshDue = VmRefreshTarget & { readonly failures: number };

/**
 * What one attempt concluded.
 *  - `current`: the local copy already holds the chain's current version.
 *  - `refreshed`: the current version was fetched and materialized.
 *  - `not-applicable`: nothing for this lane to do (no confirmed copy any
 *    more, or a chain adapter that cannot read or prove the current version).
 *  - `retry`: the chain or the network could not settle it; try again later.
 */
export type VmRefreshOutcome = 'current' | 'refreshed' | 'not-applicable' | 'retry';

type RetryReason = 'timeout' | 'failed' | 'chain-behind' | 'version-unavailable' | 'no-current-copy' | 'own-update';

interface GraphPressure {
  graphHash: string;
  held: number;
  retrying: number;
  oldestAgeMs: number;
  nextRetry: { at: number; failures: number; reason: RetryReason } | null;
}

/** One attempt's outcome and what decided it, for the lane's log line. */
type VmRefreshDecision =
  | { readonly outcome: 'retry'; readonly retryReason: RetryReason }
  | { readonly outcome: Exclude<VmRefreshOutcome, 'retry'>; readonly retryReason?: never };

export type VmRefreshAttempt = VmRefreshDecision & {
  readonly detail: string;
  /**
   * The chain adapter's report of why it had no version view, when that is why
   * the attempt retries and the adapter said. `detail` has its words.
   */
  readonly versionViewUnavailable?: KnowledgeAssetVersionSnapshotUnavailable;
}

/**
 * What an offer did: recorded a new update, kept the already held event (and
 * its retry schedule), or refused it because the set is full.
 */
export type VmRefreshOfferResult = 'recorded' | 'held' | 'full';

/** A target given up at its maximum age, with the failed attempts behind it. */
export type VmRefreshGivenUp = VmRefreshTarget & { readonly failures: number; readonly heldMs: number };

const isOnItsWay = (reason: RetryReason | undefined): boolean => reason === 'no-current-copy' || reason === 'chain-behind';

/** The times of a node's queue, see {@link VmRefreshQueueOptions}. */
export const VM_REFRESH_TIMES = { onItsWayDelaysMs: [20_000, 30_000, 60_000], updateSpacingMs: 60_000 } as const;

/** The longest delay a timer can hold. */
const MAX_WAKE_DELAY_MS = 2_147_483_647;

export interface VmRefreshQueueOptions {
  /** Upper bound on targets held across all graphs; a full set refuses new ones. */
  readonly maxEntries: number;
  /** Delay before the first retry; doubles per failure. */
  readonly baseBackoffMs: number;
  /** Ceiling of the retry delay. */
  readonly maxBackoffMs: number;
  /** Age, from its first offer, at which a target that never settled is given up. */
  readonly maxAgeMs: number;
  /**
   * The first retry delays while the new version is still on its way: no peer serves it yet, or the chain view is
   * behind. The event of an update is often seen before its holders have the version, so the usual first delay would
   * come too late. The delays after these double from twice the base, and none is longer than the usual one. None by
   * default.
   */
  readonly onItsWayDelaysMs?: readonly number[];
  /**
   * An asset that is updated all the time is refreshed once in this time. Up to three updates in a row are still due
   * at once; only the ones after them wait. None by default.
   */
  readonly updateSpacingMs?: number;
  /**
   * Called from a timer when a target that was failed or offered with a delay
   * falls due. Must not throw. A target due as soon as it is offered makes no
   * call: whoever offers it starts it.
   */
  readonly onDue?: () => void;
  readonly now?: () => number;
}

interface VmRefreshRecord {
  readonly target: VmRefreshTarget;
  readonly firstOfferedAt: number;
  /** Event identities superseded while this target is held. */
  readonly seenUpdateKeys: Set<string>;
  retryReason?: RetryReason;
  lastAttemptAt?: number;
  /** How often the peers were asked in vain for the versions before this one, and when last. */
  readonly missedBefore?: { readonly times: number; readonly lastAt: number };
  failures: number;
  nextAttemptAt: number;
}

function recordKey(localCgId: string, ual: string): string {
  return `${localCgId}\0${ual}`;
}

function updateKey(identity: VmRefreshTarget): string {
  const merkleRoot = identity.merkleRoot;
  // Refresh coalescing keeps historical root/block equivalence for legacy
  // hints. Positioned events remain distinct, including across forks.
  switch (identity.eventKind) {
    case 'legacy-unpositioned': return JSON.stringify(['legacy', merkleRoot]);
    case 'legacy-block': return JSON.stringify(['legacy-block', identity.blockNumber, merkleRoot]);
    case 'transaction': return JSON.stringify(['transaction', identity.blockNumber, identity.blockHash, identity.txHash, merkleRoot]);
    case 'log': return JSON.stringify(['log', identity.blockNumber, identity.logIndex, identity.blockHash, identity.txHash, merkleRoot]);
    default: throw new TypeError('Knowledge Asset update identity is invalid');
  }
}

export class VmRefreshQueue {
  readonly #records = new Map<string, VmRefreshRecord>();
  readonly #maxEntries: number;
  readonly #baseBackoffMs: number;
  readonly #maxBackoffMs: number;
  readonly #maxAgeMs: number;
  readonly #onItsWayDelaysMs: readonly number[];
  readonly #updateSpacingMs: number;
  /** By asset: the end of the spacings that its refreshes have used up, one each. */
  readonly #spacedUntil = new Map<string, number>();
  readonly #onDue: (() => void) | undefined;
  readonly #now: () => number;
  /** The one armed wake-up, at the earliest attempt not reported yet. */
  #wake: { readonly at: number; readonly timer: ReturnType<typeof setTimeout> } | undefined;
  /** Attempts due by this time have been reported to `onDue`. */
  #reportedUpTo = 0;
  #refusedTotal = 0;
  #givenUpTotal = 0;

  constructor(options: VmRefreshQueueOptions) {
    this.#maxEntries = Math.max(1, Math.floor(options.maxEntries));
    this.#baseBackoffMs = Math.max(0, options.baseBackoffMs);
    this.#maxBackoffMs = Math.max(this.#baseBackoffMs, options.maxBackoffMs);
    this.#maxAgeMs = Math.max(0, options.maxAgeMs);
    this.#onItsWayDelaysMs = options.onItsWayDelaysMs ?? [];
    this.#updateSpacingMs = Math.max(0, options.updateSpacingMs ?? 0);
    this.#onDue = options.onDue;
    this.#now = options.now ?? (() => Date.now());
  }

  get size(): number {
    return this.#records.size;
  }

  /** Offers refused because the set was full, since this queue was made. */
  get refusedTotal(): number {
    return this.#refusedTotal;
  }

  /** Targets given up at their maximum age, since this queue was made. */
  get givenUpTotal(): number {
    return this.#givenUpTotal;
  }

  /**
   * Record a target, due after `delayMs`. A replay of a held or superseded
   * update keeps the current retry schedule. An unseen update replaces it,
   * even at a lower position: that event could be from a replacement fork.
   * A same-root or lower-position replacement must check the chain version.
   * Soon after three refreshes of the asset it is due later, see `updateSpacingMs`.
   */
  offer(target: VmRefreshTarget, delayMs = 0): VmRefreshOfferResult {
    const key = recordKey(target.localCgId, target.ual);
    const held = this.#records.get(key);
    // Reject malformed JavaScript callers before admitting an untyped record.
    const incomingKey = updateKey(target);
    if (held !== undefined && (incomingKey === updateKey(held.target) || held.seenUpdateKeys.has(incomingKey))) {
      return 'held';
    }
    const olderPosition = held !== undefined && target.blockNumber !== undefined && held.target.blockNumber !== undefined
      && (target.blockNumber < held.target.blockNumber
        || (target.blockNumber === held.target.blockNumber && target.logIndex !== undefined
          && held.target.logIndex !== undefined && target.logIndex < held.target.logIndex));
    const checkVersion = held !== undefined && (target.merkleRoot === held.target.merkleRoot || olderPosition);
    if (held === undefined && this.#records.size >= this.#maxEntries) {
      this.#refusedTotal += 1;
      return 'full';
    }
    const seenUpdateKeys = new Set(held?.seenUpdateKeys);
    if (held !== undefined) seenUpdateKeys.add(updateKey(held.target));
    // The queue is bounded, and so is the replay memory for a busy KA.
    if (seenUpdateKeys.size > 128) seenUpdateKeys.delete(seenUpdateKeys.values().next().value!);

    const previousProof = held?.target.proofBlockNumber ?? held?.target.blockNumber;
    const incomingProof = target.proofBlockNumber ?? target.blockNumber;
    const proofBlockNumber = previousProof === undefined ? incomingProof
      : incomingProof === undefined ? previousProof
        : Math.max(previousProof, incomingProof);
    this.#records.delete(key);
    const now = this.#now();
    let nextAttemptAt = delayMs > 0 ? now + delayMs : 0;
    // The event of an update whose root this node had read from the chain before never puts the refresh off.
    if (held?.target.eventKind === 'legacy-unpositioned' && held.target.merkleRoot === target.merkleRoot) {
      nextAttemptAt = Math.min(nextAttemptAt, held.nextAttemptAt);
    }
    nextAttemptAt = this.#spaced(key, nextAttemptAt);
    // No peer had the version before this one when they were last asked, however long ago. All but the last of the short
    // delays can then be used up, or an asset that is updated all the time would begin with them at each update. The
    // first attempt waits only within the spacing.
    const missedBefore = held !== undefined && held.target.merkleRoot !== target.merkleRoot ? this.#missedSoFar(held) : undefined;
    if (missedBefore !== undefined) {
      nextAttemptAt = Math.max(nextAttemptAt, Math.min(held!.nextAttemptAt, missedBefore.lastAt + this.#updateSpacingMs));
    }
    this.#records.set(key, {
      target: Object.freeze({
        ...target,
        ...(checkVersion ? { checkVersion: true } : {}),
        ...(proofBlockNumber !== undefined && proofBlockNumber !== target.blockNumber
          ? { proofBlockNumber } : {}),
      }),
      firstOfferedAt: now,
      seenUpdateKeys,
      ...(missedBefore !== undefined ? { missedBefore } : {}),
      failures: 0,
      nextAttemptAt,
    });
    this.#attemptMoved(held?.nextAttemptAt, nextAttemptAt);
    return 'recorded';
  }

  /**
   * Record the latest root of an asset that this node read from the chain itself, due at once. The event of the
   * same update names its block, so a target that is held already stays as it is, whichever update it names: each
   * attempt reads the chain's latest version. One that still waits for its first attempt is due now. One that
   * failed keeps its retry schedule.
   */
  offerLearned(target: Pick<VmRefreshTarget, 'localCgId' | 'ual' | 'kaId' | 'merkleRoot'>): VmRefreshOfferResult {
    const key = recordKey(target.localCgId, target.ual);
    const held = this.#records.get(key);
    if (held === undefined) return this.offer({ ...target, eventKind: 'legacy-unpositioned' });
    if (held.failures === 0 && held.nextAttemptAt > 0 && held.missedBefore === undefined) {
      const before = held.nextAttemptAt;
      held.nextAttemptAt = this.#spaced(key, 0);
      this.#attemptMoved(before, held.nextAttemptAt);
    }
    return 'held';
  }

  /** How long the held target of an asset still waits for its attempt; 0 when it is due, or none is held. */
  waitMs(localCgId: string, ual: string): number {
    const held = this.#records.get(recordKey(localCgId, ual));
    return held === undefined ? 0 : Math.max(0, held.nextAttemptAt - this.#now());
  }

  /** `attemptAt`, or later when the asset has just been refreshed three times in a row. */
  #spaced(key: string, attemptAt: number): number {
    const until = (this.#spacedUntil.get(key) ?? 0) - 2 * this.#updateSpacingMs;
    return until > this.#now() ? Math.max(attemptAt, until) : attemptAt;
  }

  /** Due targets of one graph, oldest first, at most `limit`. */
  due(localCgId: string, limit: number): VmRefreshDue[] {
    const now = this.#now();
    const out: VmRefreshDue[] = [];
    for (const record of this.#records.values()) {
      if (out.length >= limit) break;
      if (record.target.localCgId !== localCgId || record.nextAttemptAt > now) continue;
      out.push(Object.freeze({ ...record.target, failures: record.failures }));
    }
    return out;
  }

  hasDue(localCgId: string): boolean {
    return this.due(localCgId, 1).length > 0;
  }

  /** Graphs with at least one due target, in the order of their oldest one. */
  dueContextGraphIds(): string[] {
    const now = this.#now();
    const out = new Set<string>();
    for (const record of this.#records.values()) {
      if (record.nextAttemptAt <= now) out.add(record.target.localCgId);
    }
    return [...out];
  }

  /**
   * Lowest event block of the held targets that carry one: the event lane
   * must replay from it after a restart. Undefined when none is held.
   */
  oldestBlockNumber(): number | undefined {
    let oldest: number | undefined;
    for (const record of this.#records.values()) {
      const block = record.target.blockNumber;
      if (block === undefined) continue;
      if (oldest === undefined || block < oldest) oldest = block;
    }
    return oldest;
  }

  /**
   * Settle one attempt. Only the exact target that was attempted is settled:
   * a newer event recorded while the attempt ran stays queued and due.
   * Returns when a retried target is due again.
   */
  settle(target: VmRefreshTarget, decision: VmRefreshDecision): number | undefined {
    const key = recordKey(target.localCgId, target.ual);
    const held = this.#records.get(key);
    if (decision.outcome === 'refreshed') {
      const from = Math.max(this.#now(), this.#spacedUntil.get(key) ?? 0);
      rememberBounded(this.#spacedUntil, key, from + this.#updateSpacingMs, this.#maxEntries);
    }
    if (held === undefined) return undefined;
    if (updateKey(held.target) !== updateKey(target)) {
      // An update that was seen during the refresh waits like one that is seen after it.
      const before = held.nextAttemptAt;
      held.nextAttemptAt = this.#spaced(key, before);
      this.#attemptMoved(before, held.nextAttemptAt);
      return undefined;
    }
    if (decision.outcome !== 'retry') {
      this.#records.delete(key);
      this.#attemptMoved(held.nextAttemptAt, undefined);
      return undefined;
    }
    const settledAttemptAt = held.nextAttemptAt;
    held.retryReason = decision.retryReason;
    held.lastAttemptAt = this.#now();
    held.failures += 1;
    held.nextAttemptAt = held.lastAttemptAt + this.#retryDelayMs(held, decision.retryReason);
    this.#attemptMoved(settledAttemptAt, held.nextAttemptAt);
    return held.nextAttemptAt;
  }

  /** What an update that replaces `held` takes over of its attempts. */
  #missedSoFar(held: VmRefreshRecord): VmRefreshRecord['missedBefore'] {
    if (this.#updateSpacingMs === 0) return undefined;
    if (held.failures === 0) return held.missedBefore;
    if (held.retryReason !== 'no-current-copy') return undefined;
    const times = Math.min(held.failures + (held.missedBefore?.times ?? 0), Math.max(0, this.#onItsWayDelaysMs.length - 1));
    return { times, lastAt: held.lastAttemptAt! };
  }

  #retryDelayMs({ failures, missedBefore }: VmRefreshRecord, reason: RetryReason): number {
    const doubled = (exponent: number) => Math.min(this.#maxBackoffMs, this.#baseBackoffMs * 2 ** Math.min(exponent, 16));
    const usual = doubled(failures - 1);
    const early = this.#onItsWayDelaysMs;
    if (early.length === 0 || !isOnItsWay(reason)) return usual;
    const misses = failures + (missedBefore?.times ?? 0);
    return Math.min(usual, early[misses - 1] ?? doubled(misses - early.length));
  }

  /**
   * Give up every target held for `maxAgeMs` or longer since its first offer,
   * whether it kept failing or was never attempted (a graph whose pass no
   * longer runs). Returns the targets given up.
   */
  expire(): VmRefreshGivenUp[] {
    const now = this.#now();
    const out: VmRefreshGivenUp[] = [];
    for (const [key, record] of this.#records) {
      const heldMs = now - record.firstOfferedAt;
      if (heldMs < this.#maxAgeMs) continue;
      this.#records.delete(key);
      this.#givenUpTotal += 1;
      out.push(Object.freeze({ ...record.target, failures: record.failures, heldMs }));
    }
    if (out.length > 0) this.#scheduleWake();
    return out;
  }

  clearContextGraph(localCgId: string): void {
    for (const [key, record] of this.#records) {
      if (record.target.localCgId === localCgId) this.#records.delete(key);
    }
    this.#scheduleWake();
  }

  clear(): void {
    this.#records.clear();
    this.#spacedUntil.clear();
    this.#scheduleWake();
  }

  /**
   * One attempt time changed from `before` to `after`; undefined is none, and 0
   * is due at once, which has no wake-up. The armed one only moves when it was
   * set for the old time or the new time comes first.
   */
  #attemptMoved(before: number | undefined, after: number | undefined): void {
    const armed = this.#wake?.at;
    const wasArmed = before !== undefined && before === armed;
    const comesFirst = after !== undefined && after > 0 && after < (armed ?? Infinity);
    if (wasArmed || comesFirst) this.#scheduleWake();
  }

  /**
   * Keep the one wake-up at the earliest attempt not reported yet, and none
   * when there is no such attempt. One that has just fallen due counts too:
   * its timer may still be waiting for its turn, or its time came while an
   * earlier attempt was being reported. Reported ones are not waited for:
   * their passes were asked for then.
   */
  #scheduleWake(): void {
    if (this.#onDue === undefined) return;
    const now = this.#now();
    // When the clock steps back, later attempts are ahead again.
    this.#reportedUpTo = Math.min(this.#reportedUpTo, now);
    let next: number | undefined;
    for (const { nextAttemptAt } of this.#records.values()) {
      if (nextAttemptAt > this.#reportedUpTo && (next === undefined || nextAttemptAt < next)) next = nextAttemptAt;
    }
    if (next === this.#wake?.at) return;
    clearTimeout(this.#wake?.timer);
    this.#wake = undefined;
    if (next === undefined) return;
    const at = next;
    const timer = setTimeout(() => {
      this.#wake = undefined;
      const firedAt = this.#now();
      // A timer that ends early (the limit above, clock drift) is set again.
      if (at <= firedAt) {
        this.#reportedUpTo = firedAt;
        this.#onDue?.();
      }
      this.#scheduleWake();
    }, Math.min(Math.max(at - now, 0), MAX_WAKE_DELAY_MS));
    timer.unref?.();
    this.#wake = { at, timer };
  }

  /** Operator snapshot. Only the oldest 32 graphs leave the queue.
   * Keep the failure and reason paired with the earliest retry in each.
   * No graph labels are kept after the underlying records are released. */
  pressure(): { graphs: GraphPressure[]; omittedGraphs: number } {
    const now = this.#now();
    const seen = new Set<string>();
    const byGraph = new Map<string, GraphPressure>();
    for (const record of this.#records.values()) {
      const id = record.target.localCgId;
      seen.add(id);
      let row = byGraph.get(id);
      if (!row) {
        if (byGraph.size >= 32) continue;
        row = {
          graphHash: createHash('sha256').update(id).digest('hex').slice(0, 16),
          held: 0, retrying: 0, oldestAgeMs: 0, nextRetry: null,
        };
        byGraph.set(id, row);
      }
      row.held++;
      row.oldestAgeMs = Math.max(row.oldestAgeMs, now - record.firstOfferedAt);
      if (!record.retryReason) continue;
      row.retrying++;
      if (!row.nextRetry || record.nextAttemptAt < row.nextRetry.at) {
        row.nextRetry = { at: record.nextAttemptAt, failures: record.failures, reason: record.retryReason };
      }
    }
    return { graphs: [...byGraph.values()], omittedGraphs: seen.size - byGraph.size };
  }

  /** Every held target with its retry state, oldest first. */
  snapshot(): ReadonlyArray<VmRefreshTarget & { failures: number; nextAttemptAt: number }> {
    return [...this.#records.values()].map((record) => Object.freeze({
      ...record.target,
      failures: record.failures,
      nextAttemptAt: record.nextAttemptAt,
    }));
  }
}
