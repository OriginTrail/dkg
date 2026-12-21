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

export interface SettleOnProofWave<Round> {
  readonly peers: readonly string[];
  /** Free slots at entry. Each earlier round returns one more slot on settlement. */
  readonly concurrency: number;
  readonly occupied?: ReadonlySet<Promise<unknown>>;
  /** A retry may leave peers unasked when every slot is still occupied after the grace. */
  readonly optionalRetry?: boolean;
  readonly run: (peerId: string) => Promise<Round>;
  /**
   * Whether the graph is proven by everything the walk holds from before this
   * wave together with these finished rounds of it.
   */
  readonly provenWith: (finished: readonly Round[]) => boolean;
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
 * Dispatch only reports progress. Whether the wave settles is decided by one
 * observation at a time, in the order they were asked for: one each time a
 * round finishes, one when the last peer is asked, one when the grace ends,
 * and then one every `CATCHUP_STRAGGLER_RECHECK_MS` while a straggler is not
 * quiet yet. Only a retry can settle with peers still queued.
 */
export function runWaveSettlingOnProof<Round>(
  wave: SettleOnProofWave<Round>,
): Promise<SettledWave<Round>> {
  const { peers } = wave;
  const results: Round[] = [];
  const runs: Array<Promise<Round>> = [];
  const finished = new Set<number>();
  let asked = 0;
  let settled = false;
  /** The grace, and after it the next look at stragglers not quiet yet. */
  let timer: ReturnType<typeof setTimeout> | undefined;
  let graceElapsed = false;

  return new Promise((resolve, reject) => {
    const finishedRounds = (): Round[] => peers
      .map((_, index) => index)
      .filter((index) => finished.has(index))
      .map((index) => results[index]!);
    const running = (): string[] => peers.slice(0, asked).filter((_, index) => !finished.has(index));
    const end = (): boolean => {
      if (settled) return false;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      return true;
    };
    const settle = (leftRunning: string[]): void => {
      if (!end()) return;
      wave.leave(leftRunning, new Map(peers.slice(0, asked).flatMap((peerId, index) => (
        finished.has(index) ? [] : [[peerId, runs[index]!] as const]))));
      resolve({ rounds: finishedRounds(), leftRunning });
    };
    const fail = (error: unknown): void => {
      if (end()) reject(error);
    };

    const observeOnce = async (): Promise<void> => {
      // A peer not yet asked could hold anything; the graph is not proven
      // without it. A wave whose every peer finished settles below.
      if (settled || (!wave.optionalRetry && asked < peers.length) || finished.size === asked) return;
      if (!wave.provenWith(finishedRounds())) return;
      if (!graceElapsed) {
        timer ??= setTimeout(() => {
          timer = undefined;
          graceElapsed = true;
          observe();
        }, wave.graceMs);
        return;
      }
      const askedBeforeCheck = asked;
      const stragglers = running();
      let quiet: readonly string[] = [];
      if (stragglers.every((peerId) => wave.mayLeave(peerId))) {
        try {
          quiet = await wave.quiet(stragglers);
        } catch {
          // Without the agent's word, any of them may hold rows: keep waiting.
        }
      }
      // A round that finished meanwhile asked for an observation of its own,
      // which runs next and sees it.
      if (settled || asked !== askedBeforeCheck || finished.size + stragglers.length !== asked) return;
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
    let observing: Promise<void> = Promise.resolve();
    const observe = (): void => {
      observing = observing.then(observeOnce).catch(fail);
    };

    runWithCatchupSlots(peers, wave.concurrency, wave.occupied, async (peerId, index) => {
      asked += 1;
      const round = wave.run(peerId);
      runs[index] = round;
      // Once the last peer is asked, the finished ones may already prove the
      // graph; a wave whose last peers never finish would not ask otherwise.
      if (asked === peers.length || wave.optionalRetry) observe();
      results[index] = await round;
      finished.add(index);
      observe();
    }, () => settled).then(() => settle([]), fail);
  });
}

/** Keep dispatch ordered and bounded even as earlier waves return their slots. */
export function runWithCatchupSlots<T>(
  peers: readonly string[],
  free: number,
  occupied: ReadonlySet<Promise<unknown>> | undefined,
  run: (peerId: string, index: number) => Promise<T>,
  stopped: () => boolean = () => false,
): Promise<T[]> {
  return new Promise((resolve, reject) => {
    const results: T[] = [];
    let next = 0;
    let active = 0;
    let done = false;
    const drain = () => {
      if (done) return;
      while (!stopped() && free > 0 && next < peers.length) {
        const index = next++;
        free--;
        active++;
        void run(peers[index]!, index).then((result) => {
          results[index] = result;
          active--;
          free++;
          drain();
        }, (error: unknown) => {
          done = true;
          reject(error);
        });
      }
      if (!active && (next === peers.length || stopped())) {
        done = true;
        resolve(results);
      }
    };
    const release = () => { free++; drain(); };
    occupied?.forEach((round) => { void round.then(release, release); });
    drain();
  });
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
