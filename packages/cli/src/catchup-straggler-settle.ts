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

import type { WavePlan } from './catchup-walk-waves.js';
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

export interface SettleOnProofWave<Round> extends WavePlan {
  readonly deadline?: Deadline;
  readonly slots: CatchupSlots;
  readonly run: (peerId: string) => Promise<Round>;
  readonly policy?: EarlySettlement<Round>;
}

export interface EarlySettlement<Round> {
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
  type State = { kind: 'queued' } | { kind: 'running'; round: Promise<Round> } | { kind: 'finished'; result: Round };
  const states = peers.map((): State => ({ kind: 'queued' }));
  let revision = 0;
  let settled = false;
  /** The grace, and after it the next look at stragglers not quiet yet. */
  let timer: ReturnType<typeof setTimeout> | undefined;
  let graceElapsed = policy?.graceMs === 0;

  return new Promise((resolve, reject) => {
    const finishedRounds = (): Round[] => states.flatMap(state => state.kind === 'finished' ? [state.result] : []);
    const running = () => new Map(states.flatMap((state, i) =>
      state.kind === 'running' ? [[peers[i]!, state.round] as const] : []));
    const end = (): boolean => {
      if (settled) return false;
      settled = true;
      cancelWait();
      if (timer !== undefined) clearTimeout(timer);
      return true;
    };
    const settle = (leftRunning: string[]): void => {
      if (!end()) return;
      policy?.leave(leftRunning, running());
      resolve({ rounds: finishedRounds(), leftRunning });
    };
    const fail = (error: unknown): void => {
      if (end()) reject(error);
    };

    const observeOnce = async (): Promise<void> => {
      if (!policy || settled || !states.some(state => state.kind === 'running')) return;
      // Only optional retries can settle with unasked peers. Initial coverage needs proof.
      const queued = states.some(state => state.kind === 'queued');
      if ((queued && wave.admission !== 'refill') || !policy.settlement(finishedRounds(), queued)) return;
      if (!graceElapsed) {
        timer ??= setTimeout(() => {
          timer = undefined;
          graceElapsed = true;
          observe();
        }, policy.graceMs);
        return;
      }
      const observedRevision = revision;
      const stragglers = [...running().keys()];
      let quiet: readonly string[] = [];
      if (stragglers.every((peerId) => policy.mayLeave(peerId))) {
        try {
          quiet = await policy.quiet(stragglers);
        } catch {
          // Without the agent's word, any of them may hold rows: keep waiting.
        }
      }
      // A round that finished meanwhile asked for an observation of its own,
      // which runs next and sees it.
      if (settled || revision !== observedRevision) return;
      if (stragglers.every((peerId) => quiet.includes(peerId))) {
        settle(stragglers);
        return;
      }
      // A round waiting on this node may yet ask its peer, and a peer asked
      // may yet leave its request unanswered for the whole grace.
      timer ??= setTimeout(() => {
        timer = undefined;
        observe();
      }, CATCHUP_STRAGGLER_RECHECK_MS);
    };
    // Coalesce membership changes while a quiet-check RPC is outstanding.
    let observing = false;
    let changed = false;
    const drain = async (): Promise<void> => {
      try {
        while (changed && !settled) {
          changed = false;
          await observeOnce();
        }
      } catch (error) {
        fail(error);
      } finally {
        observing = false;
      }
    };
    const observe = (): void => {
      if (!policy || settled) return;
      changed = true;
      if (!observing) {
        observing = true;
        queueMicrotask(() => { void drain(); });
      }
    };

    let next = 0;
    let remaining = peers.length;
    const transition = (index: number, state: State): void => {
      states[index] = state;
      revision++;
      if (state.kind === 'finished' && --remaining === 0) settle([]);
      else if (!settled) observe();
    };
    let cancelWait = () => {};
    const expire = () => {
      remaining -= peers.length - next;
      next = peers.length;
      if (!remaining) settle([]);
    };
    const dispatch = (): void => {
      while (!settled && next < peers.length) {
        if (wave.deadline && wave.deadline.now() >= wave.deadline.end) return expire();
        if (!wave.slots.available) {
          cancelWait = wave.slots.wait(dispatch, expire, wave.deadline);
          return;
        }
        const index = next++;
        void wave.slots.run(() => {
          const round = wave.run(peers[index]!);
          transition(index, { kind: 'running', round });
          return round;
        }, result => transition(index, { kind: 'finished', result }), fail);
      }
    };
    if (remaining === 0) settle([]);
    else dispatch();
  });
}

/** One job executes one wave at a time. Detached rounds retain their physical slots. */
export class CatchupSlots {
  private active = 0;
  private wake?: () => void;

  constructor(private readonly limit: number) {}

  get available(): number { return this.limit - this.active; }

  async run<T>(call: () => Promise<T>, complete: (result: T) => void, fail: (error: unknown) => void): Promise<void> {
    if (!this.available) throw new Error('No catch-up capacity');
    this.active++;
    try {
      let result: T;
      try { result = await call(); }
      finally { this.active--; }
      // Proof checks on the next wave must see the capacity returned by this one.
      complete(result);
    } catch (error) {
      fail(error);
    } finally {
      this.wake?.();
    }
  }

  admitted(deadline: Deadline): Promise<boolean> {
    if (this.available) return Promise.resolve(deadline.now() < deadline.end);
    return new Promise(resolve => this.wait(() => resolve(true), () => resolve(false), deadline));
  }

  wait(ready: () => void, expire: () => void, deadline?: Deadline): () => void {
    if (this.wake) throw new Error('Concurrent catch-up waves');
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cancel = () => {
      if (timer !== undefined) clearTimeout(timer);
      if (this.wake === check) this.wake = undefined;
    };
    const check = () => {
      cancel();
      const left = deadline && deadline.end - deadline.now();
      if (left !== undefined && left <= 0) return expire();
      if (this.available) return ready();
      this.wake = check;
      if (left !== undefined) timer = setTimeout(check, Math.min(Math.ceil(left), 2_147_483_647));
    };
    check();
    return cancel;
  }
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
