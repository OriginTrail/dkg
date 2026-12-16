// SPDX-License-Identifier: Apache-2.0

// A catch-up wave that does not wait out a straggler. Once the peers that
// finished prove the graph's shared memory by the classifier's own rule, the
// rest get a short grace; any still answering after it that delivered no row
// of the graph are left to finish in the background, and the job settles on
// what the others proved. A peer that delivered rows may hold data this node
// lacks, so the wave keeps waiting for it, as it did before.

import {
  SHARED_MEMORY_DELIVERY_LOOKBACK_MS,
  mapWithConcurrency,
  mergeFleetSharedMemoryDiagnostics,
  sharedMemoryPeerDeliveriesFor,
  type SharedMemorySyncResult,
} from '@origintrail-official/dkg-agent';
import {
  addCatchupPlaneEvidence,
  catchupPlaneReady,
  type CatchupPlaneCompletionEvidence,
} from './catchup-proof.js';

/** How long the peers still answering get once the others proved the graph. */
export const DEFAULT_CATCHUP_STRAGGLER_GRACE_MS = 10_000;

/** The longest grace accepted: a peer's whole round is bounded at 120 s. */
const MAX_CATCHUP_STRAGGLER_GRACE_MS = 120_000;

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
  readonly concurrency: number;
  readonly run: (peerId: string) => Promise<Round>;
  /**
   * Whether the graph is proven by everything the walk holds from before this
   * wave together with these finished rounds of it.
   */
  readonly provenWith: (finished: readonly Round[]) => boolean;
  /** Of these peers still answering, the ones that delivered a row of the graph. */
  readonly delivered: (peerIds: readonly string[]) => Promise<readonly string[]>;
  /** Whether this peer, still answering, may be left to finish without the job. */
  readonly mayLeave: (peerId: string) => boolean;
  /** Told, as the wave settles, the peers it leaves answering. */
  readonly leave: (peerIds: readonly string[]) => void;
  readonly graceMs: number;
}

export interface SettledWave<Round> {
  /** Rounds of the peers that finished, in walk order. */
  readonly rounds: Round[];
  /** Peers left answering in the background. */
  readonly leftRunning: string[];
}

/**
 * Run one wave with at most `concurrency` peers in flight, through
 * `mapWithConcurrency`, and settle it early as described above. Nothing is
 * cancelled: a peer left running finishes in the agent, its answer unused.
 * The grace starts when every peer of the wave has been asked and the
 * finished ones prove the graph. A failing `run` rejects the wave, unless it
 * has settled.
 *
 * Dispatch only reports progress. Whether the wave settles is decided by one
 * observation at a time, in the order they were asked for: one each time a
 * round finishes, one when the last peer is asked, and one when the grace
 * ends. Early settlement needs every peer asked, so nothing is left to
 * dispatch once it settles.
 */
export function runWaveSettlingOnProof<Round>(
  wave: SettleOnProofWave<Round>,
): Promise<SettledWave<Round>> {
  const { peers } = wave;
  const results: Round[] = [];
  const finished = new Set<number>();
  let asked = 0;
  let settled = false;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  let graceElapsed = false;

  return new Promise((resolve, reject) => {
    const finishedRounds = (): Round[] => peers
      .map((_, index) => index)
      .filter((index) => finished.has(index))
      .map((index) => results[index]!);
    const running = (): string[] => peers.filter((_, index) => !finished.has(index));
    const end = (): boolean => {
      if (settled) return false;
      settled = true;
      if (graceTimer !== undefined) clearTimeout(graceTimer);
      return true;
    };
    const settle = (leftRunning: string[]): void => {
      if (!end()) return;
      wave.leave(leftRunning);
      resolve({ rounds: finishedRounds(), leftRunning });
    };
    const fail = (error: unknown): void => {
      if (end()) reject(error);
    };

    const observeOnce = async (): Promise<void> => {
      // A peer not yet asked could hold anything; the graph is not proven
      // without it. A wave whose every peer finished settles below.
      if (settled || asked < peers.length || finished.size === peers.length) return;
      if (!wave.provenWith(finishedRounds())) return;
      if (!graceElapsed) {
        graceTimer ??= setTimeout(() => {
          graceElapsed = true;
          observe();
        }, wave.graceMs);
        return;
      }
      const stragglers = running();
      if (!stragglers.every((peerId) => wave.mayLeave(peerId))) return;
      let delivered: readonly string[];
      try {
        delivered = await wave.delivered(stragglers);
      } catch {
        // Without the agent's word, any of them may hold rows: keep waiting.
        delivered = stragglers;
      }
      // A round that finished meanwhile asked for an observation of its own,
      // which runs next and sees it.
      if (settled || finished.size + stragglers.length !== peers.length) return;
      if (delivered.some((peerId) => stragglers.includes(peerId))) return;
      settle(stragglers);
    };
    let observing: Promise<void> = Promise.resolve();
    const observe = (): void => {
      observing = observing.then(observeOnce).catch(fail);
    };

    mapWithConcurrency(peers, wave.concurrency, async (peerId, index) => {
      asked += 1;
      const round = wave.run(peerId);
      // Once the last peer is asked, the finished ones may already prove the
      // graph; a wave whose last peers never finish would not ask otherwise.
      if (asked === peers.length) observe();
      results[index] = await round;
      finished.add(index);
      observe();
    }).then(() => settle([]), fail);
  });
}

/** One finished round's shared memory, normalized once, as the walk tallies it. */
export interface SharedMemoryRoundProof {
  readonly evidence: CatchupPlaneCompletionEvidence;
  /** Its coverage attributed to whether a plane authority produced it. */
  readonly payload: SharedMemorySyncResult;
  /** A plane authority produced the round and completed it cleanly. */
  readonly authorityAnswered: boolean;
}

/**
 * Whether what the walk holds of the shared-memory plane, together with these
 * finished rounds, proves it by the readiness classifier's own rule
 * (`catchupPlaneReady`). A plane authority not yet heard voids an empty
 * verdict, as it does at the end of the walk.
 */
export function sharedMemoryProvenWith(
  before: {
    readonly evidence: CatchupPlaneCompletionEvidence;
    readonly diagnostics: Parameters<typeof mergeFleetSharedMemoryDiagnostics>[0];
    readonly authorityAnswered: boolean;
    readonly hasAuthority: boolean;
  },
  finished: readonly (SharedMemoryRoundProof | null)[],
): boolean {
  const evidence = { ...before.evidence };
  let diagnostics = before.diagnostics;
  let authorityAnswered = before.authorityAnswered;
  for (const round of finished) {
    if (!round) continue;
    addCatchupPlaneEvidence(evidence, round.evidence);
    diagnostics = mergeFleetSharedMemoryDiagnostics(diagnostics, round.payload);
    authorityAnswered ||= round.authorityAnswered;
  }
  return catchupPlaneReady(evidence, {
    ...diagnostics,
    ...(before.hasAuthority ? { authorityUnanswered: !authorityAnswered } : {}),
  }, { isPrivate: false });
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
