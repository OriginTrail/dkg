// SPDX-License-Identifier: Apache-2.0

// A catch-up wave that does not wait out a straggler. Once the peers that
// finished prove the graph's shared memory by the classifier's own rule, the
// rest get a short grace; any still answering after it that delivered no row
// of the graph are left to finish in the background, and the job settles on
// what the others proved. A peer that delivered rows may hold data this node
// lacks, so the wave keeps waiting for it, as it did before.

import {
  SHARED_MEMORY_DELIVERY_LOOKBACK_MS,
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
 * Run one wave with at most `concurrency` peers in flight, like
 * `mapWithConcurrency`, and settle it early as described above. Nothing is
 * cancelled: a peer left running finishes in the agent, its answer unused.
 * The grace starts when every peer of the wave has been asked and the
 * finished ones prove the graph. A failing `run` rejects the wave, unless it
 * has settled.
 */
export function runWaveSettlingOnProof<Round>(
  wave: SettleOnProofWave<Round>,
): Promise<SettledWave<Round>> {
  const { peers } = wave;
  const results: Round[] = [];
  const finished = new Set<number>();
  let next = 0;
  let settled = false;
  let graceTimer: ReturnType<typeof setTimeout> | undefined;
  let graceElapsed = false;
  let asking = false;
  let askAgain = false;

  return new Promise((resolve, reject) => {
    const finishedRounds = (): Round[] => peers
      .map((_, index) => index)
      .filter((index) => finished.has(index))
      .map((index) => results[index]!);
    const running = (): string[] => peers.filter((_, index) => !finished.has(index));
    const settle = (leftRunning: string[]): void => {
      if (settled) return;
      settled = true;
      if (graceTimer !== undefined) clearTimeout(graceTimer);
      wave.leave(leftRunning);
      resolve({ rounds: finishedRounds(), leftRunning });
    };
    const fail = (error: unknown): void => {
      if (settled) return;
      settled = true;
      if (graceTimer !== undefined) clearTimeout(graceTimer);
      reject(error);
    };

    const consider = async (): Promise<void> => {
      if (settled) return;
      if (finished.size === peers.length) {
        settle([]);
        return;
      }
      if (asking) {
        askAgain = true;
        return;
      }
      // A peer not yet asked could hold anything; the graph is not proven
      // without it.
      if (next < peers.length || !wave.provenWith(finishedRounds())) return;
      if (!graceElapsed) {
        graceTimer ??= setTimeout(() => {
          graceElapsed = true;
          consider().catch(fail);
        }, wave.graceMs);
        return;
      }
      const stragglers = running();
      if (!stragglers.every((peerId) => wave.mayLeave(peerId))) return;
      asking = true;
      let delivered: readonly string[];
      try {
        delivered = await wave.delivered(stragglers);
      } catch {
        // Without the agent's word, any of them may hold rows: keep waiting.
        delivered = stragglers;
      } finally {
        asking = false;
      }
      if (askAgain) {
        askAgain = false;
        await consider();
        return;
      }
      if (settled || delivered.some((peerId) => stragglers.includes(peerId))) return;
      settle(stragglers);
    };

    const worker = async (): Promise<void> => {
      for (;;) {
        if (settled) return;
        const index = next++;
        if (index >= peers.length) return;
        const round = wave.run(peers[index]!);
        // Once the last peer is asked, the finished ones may already prove the
        // graph; a wave whose last peers never finish would not ask otherwise.
        if (next === peers.length) consider().catch(fail);
        results[index] = await round;
        finished.add(index);
        consider().catch(fail);
      }
    };

    if (peers.length === 0) {
      settle([]);
      return;
    }
    const width = Math.max(1, Math.min(wave.concurrency, peers.length));
    for (let i = 0; i < width; i += 1) worker().catch(fail);
  });
}

/** One finished round's shared memory, as the walk reduces it. */
export interface SharedMemoryRoundProof {
  readonly evidence: CatchupPlaneCompletionEvidence;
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
