// SPDX-License-Identifier: Apache-2.0

// A catch-up wave that does not wait out a straggler. Once the peers that
// finished prove the graph's shared memory by the classifier's own rule, the
// rest get a short grace; any still answering after it that delivered no row
// of the graph, and whose peer has left a request of it unanswered for a whole
// grace, are left to finish in the background, and the job settles on what the
// others proved. A peer that delivered rows may hold data this node lacks, so
// the wave keeps waiting for it, as it did before; and a peer left that delivers
// rows before the job ends is waited for after all, its round counted with the
// others (`catchup-runner-worker-impl.ts`). So the wave waits for a round that
// is waiting on this node rather than on its peer: for local admission, while
// it builds a request, before a retry, or between its requests. Its peer was
// not asked, so its silence proves nothing, and the round's own outcome (a
// deferral, say) still counts.

import {
  SHARED_MEMORY_DELIVERY_LOOKBACK_MS, type SharedMemoryRequestScope,
  sharedMemoryPeerDeliveriesFor,
} from '@origintrail-official/dkg-agent';

/** How long the peers still answering get once the others proved the graph. */
export const DEFAULT_CATCHUP_STRAGGLER_GRACE_MS = 10_000;

/** The longest grace accepted: a peer's whole round is bounded at 120 s. */
const MAX_CATCHUP_STRAGGLER_GRACE_MS = 120_000;

/** How often a wave past its grace looks again at stragglers that are not quiet yet. */
export const CATCHUP_STRAGGLER_RECHECK_MS = 1_000;

/**
 * `DKG_CATCHUP_STRAGGLER_GRACE_MS`: milliseconds, `0` to settle as soon as the
 * graph is proven, or `off` to wait for every peer as before. Anything else
 * keeps the default.
 */
export function resolveCatchupStragglerGraceMs(raw: string | undefined): number | undefined {
  const value = raw?.trim().toLowerCase();
  if (value === 'off' || value === 'false' || value === 'no') return undefined;
  if (value === undefined || !/^\d+$/.test(value)) return DEFAULT_CATCHUP_STRAGGLER_GRACE_MS;
  return Math.min(Number(value), MAX_CATCHUP_STRAGGLER_GRACE_MS);
}

type Deadline = { end: number; now: () => number };

export interface SettleOnProofWave<Round> {
  readonly peers: readonly string[];
  /** The continuation owner may already have reserved this wave's first slot. */
  readonly firstSlot?: CatchupPermit;
  readonly deadline?: Deadline;
  readonly slots: CatchupSlots;
  readonly run: (peerId: string) => Promise<Round>;
  readonly policy?: EarlySettlement<Round>;
}

export interface EarlySettlement<Round> {
  /** Called once per completed round while this wave still owns it. */
  readonly completed?: (round: Round) => void;
  /**
   * Whether the graph is proven by everything the walk holds from before this
   * wave together with these finished rounds of it.
   */
  readonly settlement: (finished: readonly Round[], queued: boolean) => boolean;
  /**
   * Of these peers still answering, the quiet ones: each has left a request of
   * the graph unanswered for the grace, and delivered no row of it.
   */
  readonly quiet: (peerIds: readonly string[]) => Promise<readonly string[]>;
  /** Whether this peer, still answering, may be left to finish without the job. */
  readonly mayLeave: (peerId: string) => boolean;
  /** Told, as the wave settles, the peers it leaves answering and the rounds they still run. */
  readonly leave: (peerIds: readonly string[], rounds: ReadonlyMap<string, Promise<Round>>) => void;
  readonly graceMs: number;
}

export interface SettledWave<Round> {
  /** Rounds of the peers that finished, in walk order. */
  readonly rounds: Round[];
  /** Peers left answering in the background. */
  readonly leftRunning: string[];
}

type Membership<Round> = {
  running: Map<string, Promise<Round>>;
  rounds: Round[];
  queued: boolean;
};

/** A new publication supersedes any in-flight proof. Materialize only the
 * latest view when the serialized observer gets to run. */
function quietObserver<Round>(
  policy: EarlySettlement<Round>,
  settle: (peers: string[], remaining: Map<string, Promise<Round>>) => void,
  fail: (error: unknown) => void,
) {
  let latest: (() => Membership<Round>) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let graceElapsed = policy.graceMs === 0;
  let observing = false;
  let changed = false;
  const schedule = () => {
    changed = true;
    if (observing) return;
    observing = true;
    queueMicrotask(() => { void drain(); });
  };
  const observe = async (capture: () => Membership<Round>) => {
    const { running, rounds, queued } = capture();
    if (!running.size || !policy.settlement(rounds, queued)) return;
    if (!graceElapsed) {
      timer ??= setTimeout(() => {
        timer = undefined;
        graceElapsed = true;
        schedule();
      }, policy.graceMs);
      return;
    }
    const peers = [...running.keys()];
    let quiet: readonly string[] = [];
    if (peers.every(peer => policy.mayLeave(peer))) {
      try { quiet = await policy.quiet(peers); }
      catch { /* An unavailable proof cannot justify detaching a peer. */ }
    }
    if (capture !== latest) return;
    if (peers.every(peer => quiet.includes(peer))) return settle(peers, running);
    timer ??= setTimeout(() => {
      timer = undefined;
      schedule();
    }, CATCHUP_STRAGGLER_RECHECK_MS);
  };
  async function drain() {
    try {
      while (changed && latest) {
        changed = false;
        await observe(latest);
      }
    } catch (error) { fail(error); }
    finally { observing = false; }
  }
  return {
    publish(capture: () => Membership<Round>) { latest = capture; schedule(); },
    close() {
      latest = undefined;
      if (timer !== undefined) clearTimeout(timer);
    },
  };
}

/**
 * Run one wave within the job's slot limit, and settle it early as described above. Nothing is
 * cancelled: a peer left running finishes in the agent, its answer unused.
 * The grace starts when every peer of the wave has been asked and the
 * finished ones prove the graph. A failing `run` rejects the wave, unless it
 * has settled.
 *
 * The optional policy observes the latest membership, serializing quiet
 * checks. Only a retry can settle with peers still queued.
 */
export function runWaveSettlingOnProof<Round>(
  wave: SettleOnProofWave<Round>,
): Promise<SettledWave<Round>> {
  const { peers, policy } = wave;
  let next = 0;
  const active = new Map<number, Promise<Round>>();
  const results: Round[] = [];
  const queued = () => next < peers.length;
  let settled = false;

  return new Promise((resolve, reject) => {
    // Array.filter skips holes left by active rounds and preserves walk order.
    const finishedRounds = (): Round[] => results.filter(() => true);
    const running = () => new Map([...active].map(([index, round]) => [peers[index]!, round] as const));
    const end = (): boolean => {
      if (settled) return false;
      settled = true;
      cancelWait();
      observer?.close();
      return true;
    };
    const settle = (leftRunning: string[], remaining = running()): void => {
      if (!end()) return;
      policy?.leave(leftRunning, remaining);
      resolve({ rounds: finishedRounds(), leftRunning });
    };
    const fail = (error: unknown): void => {
      if (end()) reject(error);
    };

    const observer = policy && quietObserver(policy, settle, fail);

    let cancelWait = () => {};
    const changedMembership = () => {
      if (settled) return;
      if (!queued() && !active.size) settle([]);
      else observer?.publish(() => ({ running: running(), rounds: finishedRounds(), queued: queued() }));
    };
    const expire = () => {
      next = peers.length;
      changedMembership();
    };
    const dispatch = (): void => {
      while (!settled && queued()) {
        const reserved = next === 0 ? wave.firstSlot : undefined;
        if (!reserved && wave.deadline && wave.deadline.now() >= wave.deadline.end) return expire();
        const permit = reserved ?? wave.slots.claim();
        if (!permit) {
          cancelWait = waitForCapacity(wave.slots, dispatch, expire, wave.deadline);
          return;
        }
        const index = next++;
        const launch = () => {
          const round = wave.run(peers[index]!);
          active.set(index, round);
          changedMembership();
          return round;
        };
        const complete = (round: Round) => {
          active.delete(index);
          results[index] = round;
          if (!settled) {
            try { policy?.completed?.(round); }
            catch (error) { fail(error); return; }
          }
          changedMembership();
        };
        void permit.run(launch, complete, fail);
      }
    };
    if (queued()) dispatch();
    else settle([]);
  });
}

/** One job executes one wave at a time. Detached rounds retain their physical slots. */
export class CatchupSlots {
  private active = 0;
  private wake?: () => void;

  constructor(private readonly limit: number) {}

  get available(): number { return this.limit - this.active; }

  claim(): CatchupPermit | undefined {
    if (!this.available) return;
    this.active++;
    return new CatchupPermit(() => { this.active--; }, () => this.wake?.());
  }

  onAvailable(wake: () => void): () => void {
    if (this.wake) throw new Error('Concurrent catch-up waves');
    this.wake = wake;
    return () => { if (this.wake === wake) this.wake = undefined; };
  }
}

export class CatchupPermit {
  private taken = false;
  constructor(private readonly release: () => void, private readonly notify: () => void) {}

  releaseUnused(): void {
    if (this.taken) return;
    this.taken = true;
    this.release();
    this.notify();
  }

  async run<T>(call: () => Promise<T>, complete: (result: T) => void, fail: (error: unknown) => void): Promise<void> {
    if (this.taken) throw new Error('Catch-up slot already used');
    this.taken = true;
    try {
      let result: T;
      try { result = await call(); }
      finally { this.release(); }
      complete(result);
    } catch (error) {
      fail(error);
    } finally {
      this.notify();
    }
  }
}

function waitForCapacity(slots: CatchupSlots, ready: () => void, expire: () => void, deadline?: Deadline): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancel = () => {
    unsubscribe();
    if (timer !== undefined) clearTimeout(timer);
  };
  const check = () => {
    const left = deadline && deadline.end - deadline.now();
    if (left !== undefined && left <= 0) { cancel(); expire(); }
    else if (slots.available) { cancel(); ready(); }
    else if (left !== undefined) timer = setTimeout(check, Math.min(Math.ceil(left), 2_147_483_647));
  };
  const unsubscribe = slots.onAvailable(check);
  check();
  return cancel;
}

/** Count a continuation only after capacity exists. The caller starts the pass
 * synchronously with its first physical launch, or releases an unused slot. */
export async function withCatchupSlot<T>(
  slots: CatchupSlots, deadline: Deadline, start: (permit: CatchupPermit) => Promise<T>,
): Promise<T | undefined> {
  const permit = slots.claim() ?? await new Promise<CatchupPermit | undefined>(resolve => {
    waitForCapacity(slots, () => resolve(slots.claim()), () => resolve(undefined), deadline);
  });
  if (!permit) return;
  try { return await start(permit); }
  finally { permit.releaseUnused(); }
}

/**
 * Host side: the peers among `peerIds` the agent accepted any row of the
 * graph from since `jobStartedAtMs`, or in the lookback before it, while a
 * retained metadata prefix may still hold rows never verified.
 */
export function catchupPeersThatDeliveredRows(
  agent: object,
  contextGraphId: string,
  peerIds: readonly string[],
  jobStartedAtMs: number,
): string[] {
  const deliveries = sharedMemoryPeerDeliveriesFor(agent);
  const sinceMs = jobStartedAtMs - SHARED_MEMORY_DELIVERY_LOOKBACK_MS;
  return peerIds.filter((peerId) => deliveries.deliveredSince(peerId, contextGraphId, sinceMs));
}

/**
 * Host side: the quiet peers among `peerIds`. Each has left a request of the
 * graph from this node unanswered for at least `graceMs`, so the round is
 * waiting on that peer and not on this node; and none delivered a row of it
 * (`catchupPeersThatDeliveredRows`). Both are read in one turn of the host.
 */
export function catchupPeersQuietForGrace(
  agent: object,
  contextGraphId: string,
  peerIds: readonly string[],
  jobStartedAtMs: number,
  graceMs: number,
  scopes?: ReadonlyMap<string, SharedMemoryRequestScope>,
): string[] {
  const deliveries = sharedMemoryPeerDeliveriesFor(agent);
  const delivered = new Set(catchupPeersThatDeliveredRows(agent, contextGraphId, peerIds, jobStartedAtMs));
  return peerIds.filter((peerId) => {
    const scope = scopes?.get(peerId);
    if (scopes && !scope) return false;
    const unansweredForMs = deliveries.unansweredForMs(peerId, contextGraphId, scope);
    return unansweredForMs !== undefined && unansweredForMs >= graceMs && !delivered.has(peerId);
  });
}
