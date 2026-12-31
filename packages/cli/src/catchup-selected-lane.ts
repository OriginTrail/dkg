// SPDX-License-Identifier: Apache-2.0

// The selected SWM lane of a catch-up job: whether it may run for a graph, and
// the bounded wait of a job whose graph is about to get its RFC-64 authority.

import type { CatchupLegacySharedMemoryFallback } from './catchup-runner.js';
import type { DKGAgent, SyncAdmissionSource, SelectedSharedMemorySyncResult } from '@origintrail-official/dkg-agent';
import { tryDispatchLegacyCatchup, selectedCatchupState, type SharedMemoryCatchupAuthority } from './shared-memory-catchup-admission.js';

/**
 * How long the shared-memory calls of one catch-up job wait, together, for the
 * selected lane of their graph to become active.
 *
 * A first subscribe to a public graph accepts the graph's policy and then
 * commits the selection that activates the lane in the background, a moment
 * later. A job that walks its peers in between has asked none of them, and
 * nothing runs the job again.
 */
export const SELECTED_LANE_ACTIVATION_WAIT_MS = 10_000;

/** How often a waiting job looks again. */
const SELECTED_LANE_ACTIVATION_POLL_MS = 50;

/**
 * The wait of catch-up jobs for the selected lane of their graph.
 *
 * `begin` opens a window when a job is prepared. Every shared-memory call of
 * that job that finds the lane accepted but not active yet waits inside the
 * same window, on one shared check, so a job waits once however many peers it
 * walks. A call outside a window, and a call for a graph without an accepted
 * public policy, does not wait.
 */
export class SelectedLaneActivationWait {
  readonly #deadlines = new Map<string, number>();

  readonly #waits = new Map<string, { result: Promise<boolean>; stop: () => void }>();

  constructor(
    private readonly signal: AbortSignal,
    private readonly waitMs: number = SELECTED_LANE_ACTIVATION_WAIT_MS,
    private readonly pollMs: number = SELECTED_LANE_ACTIVATION_POLL_MS,
    private readonly logActivation?: (message: string) => void,
  ) {
    signal.addEventListener('abort', () => {
      for (const wait of this.#waits.values()) wait.stop();
      this.#deadlines.clear();
    }, { once: true });
  }

  /** A job for this graph starts: its calls may wait from now for `waitMs`. */
  begin(contextGraphId: string): void {
    if (this.signal.aborted) return;
    const now = Date.now();
    for (const [known, deadline] of this.#deadlines) {
      if (deadline <= now) this.#deadlines.delete(known);
    }
    this.#deadlines.set(contextGraphId, now + this.waitMs);
  }

  /** Share an activation observation. Each caller must recheck its own lease before dispatch. */
  async waitForActivation(agent: SharedMemoryCatchupAuthority, contextGraphId: string): Promise<boolean> {
    if (this.signal.aborted) return false;
    const state = selectedCatchupState(agent, contextGraphId);
    if (state === 'selected') return true;
    if (state !== 'pending' || (this.#deadlines.get(contextGraphId) ?? 0) <= Date.now()) return false;
    let wait = this.#waits.get(contextGraphId);
    if (wait === undefined) {
      wait = this.#poll(agent, contextGraphId);
      this.#waits.set(contextGraphId, wait);
      const release = () => { this.#waits.delete(contextGraphId); };
      void wait.result.then(release, release);
    }
    return await wait.result && !this.signal.aborted;
  }

  #poll(agent: SharedMemoryCatchupAuthority, contextGraphId: string) {
    const startedAt = Date.now();
    let timer: ReturnType<typeof setTimeout>;
    let stop!: () => void;
    let settled = false;
    const result = new Promise<boolean>((resolve, reject) => {
      const finish = (active: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          this.logActivation?.(
            `Catch-up for "${contextGraphId}": the selected SWM lane `
            + `${active ? 'became active' : 'is still not active'} after `
            + `${Date.now() - startedAt} ms`,
          );
          resolve(active);
        } catch (error) { reject(error); }
      };
      stop = () => finish(false);
      const schedule = () => {
        const remaining = (this.#deadlines.get(contextGraphId) ?? 0) - Date.now();
        timer = setTimeout(() => {
          try {
            const state = selectedCatchupState(agent, contextGraphId);
            if (state === 'pending' && !this.signal.aborted && Date.now() < (this.#deadlines.get(contextGraphId) ?? 0)) {
              schedule();
            } else finish(state === 'selected');
          } catch (error) {
            settled = true;
            reject(error);
          }
        }, Math.min(this.pollMs, Math.max(0, remaining)));
        timer.unref?.();
      };
      schedule();
    });
    return { result, stop };
  }
}

/** `Rfc64SwmRecoveryTargetRevokedErrorV1`, thrown by a selected lane whose lease is not current. */
function isRfc64SwmRecoveryLeaseRefusal(error: unknown): boolean {
  return typeof error === 'object'
    && error !== null
    && (error as { code?: unknown }).code === 'RFC64_SWM_RECOVERY_TARGET_REVOKED';
}

interface SelectedCatchupDispatch {
  agent: DKGAgent;
  peerId: string;
  graph: string;
  admission: { priority?: number; source: SyncAdmissionSource };
  signal: AbortSignal;
  activation: SelectedLaneActivationWait;
  coverage: SelectedLaneCoverage;
}

type DispatchResult = SelectedSharedMemorySyncResult | CatchupLegacySharedMemoryFallback
  | { kind: 'lease-refused' } | { kind: 'inactive' };

export async function dispatchSelectedCatchup(
  { agent, peerId, graph, admission, activation, coverage, signal }: SelectedCatchupDispatch,
): Promise<DispatchResult> {
  const inactive = { kind: 'inactive' } as const;
  const refused = { kind: 'lease-refused' } as const;
  let selectedRefused = false;
  let next: 'check-permission' | 'await-activation' = 'check-permission';
  let checksLeft = 2;
  let waited = false;
  // One selected attempt, two permission checks and a single activation
  // window. A preempted grant is never reused after authority withdraws.
  while (!signal.aborted) {
    if (selectedCatchupState(agent, graph) === 'selected') {
      if (signal.aborted) return inactive;
      if (selectedRefused) return refused;
      // Starting selected work consumes any outstanding activation request.
      // A revoked lease can only fall back through a new permission check.
      next = 'check-permission';
      try {
        const result = await agent.syncSelectedSharedMemoryFromPeerDetailed(peerId, [graph], {
          ...admission, selectedSwmPriority: true,
          requestedScope: { kind: 'selected-public', targets: [{ contextGraphId: graph, lane: 'selected-public' }] },
          coveredElsewhere: id => coverage.covered(id),
        });
        coverage.note(graph, result);
        return result;
      } catch (error) {
        if (!isRfc64SwmRecoveryLeaseRefusal(error)) throw error;
        selectedRefused = true;
        continue;
      }
    }
    if (next === 'await-activation') {
      if (waited || !await activation.waitForActivation(agent, graph)) return inactive;
      waited = true;
      next = 'check-permission';
      continue;
    }
    if (!checksLeft) return selectedRefused ? refused : inactive;
    checksLeft--;
    const check = await tryDispatchLegacyCatchup(agent, graph,
      () => agent.syncSharedMemoryFromPeerDetailed(peerId, [graph], admission), () => signal.aborted);
    if (check.kind === 'dispatched') return { kind: 'legacy-shared-memory-fallback', shared: check.value };
    if (signal.aborted) return inactive;
    if (check.kind === 'preempted' && checksLeft > 0) continue;
    if (selectedRefused) return refused;
    next = 'await-activation';
  }
  return inactive;
}

/** What one selected call of a job says about the graph it asked for. */
export type SelectedLaneCallVerdict = Pick<SelectedSharedMemorySyncResult, 'scopeComplete' | 'shared'>;

/**
 * One selected call gave the graph's shared memory. `scopeComplete` is the
 * agent's own verdict that the peer's manifest is complete and every snapshot
 * it names is held here; the rule added here is that the manifest names at
 * least one.
 *
 * A complete manifest that names nothing is no such evidence. A peer that
 * holds none of the graph answers with one, and it must not stand for the
 * peers that do hold it.
 */
function gaveSharedMemory(contextGraphId: string, verdict: SelectedLaneCallVerdict): boolean {
  const coverage = verdict.shared.swmCoverage;
  return verdict.scopeComplete
    && coverage?.contextGraphId === contextGraphId
    && coverage.snapshotsTotal > 0;
}

/**
 * The graphs of running catch-up jobs whose shared memory one peer has already
 * given (`gaveSharedMemory`).
 *
 * The job's other selected calls ask this before each further pass of their
 * own peer (`coveredElsewhere`). A peer whose latest round stored nothing, and
 * whose manifest the transport interrupted or whose round failed after it,
 * then gets its next pass within a short limit instead of a full round: a
 * relay that keeps resetting its streams no longer holds the job for another
 * whole round. One peer's verdict speaks only for its own manifest, so it
 * takes no pass away and replaces no union of peers: a peer that holds
 * snapshots no other peer gave still gets its retry, and a peer that stores
 * data, one whose manifest only ran out of round time, and one whose complete
 * manifest names snapshots still missing here keep passes of full length.
 *
 * A record lives exactly as long as a job for its graph runs: `begin` when the
 * job starts and `end` when it settles, done or failed. Jobs for one graph that
 * overlap share the record, and the last of them to settle removes it, so no
 * job starts from the verdict of a job that is over.
 */
export class SelectedLaneCoverage {
  readonly #jobs = new Map<string, { running: number; covered: boolean }>();

  /** A job for this graph starts. */
  begin(contextGraphId: string): void {
    const record = this.#jobs.get(contextGraphId);
    if (record) record.running += 1;
    else this.#jobs.set(contextGraphId, { running: 1, covered: false });
  }

  /** A job for this graph settled. */
  end(contextGraphId: string): void {
    const record = this.#jobs.get(contextGraphId);
    if (!record) return;
    record.running -= 1;
    if (record.running === 0) this.#jobs.delete(contextGraphId);
  }

  /** One selected call of a running job returned. */
  note(contextGraphId: string, verdict: SelectedLaneCallVerdict): void {
    const record = this.#jobs.get(contextGraphId);
    if (record && gaveSharedMemory(contextGraphId, verdict)) record.covered = true;
  }

  covered(contextGraphId: string): boolean {
    return this.#jobs.get(contextGraphId)?.covered === true;
  }
}
