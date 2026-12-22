// SPDX-License-Identifier: Apache-2.0

// The selected SWM lane of a catch-up job: whether it may run for a graph, and
// the bounded wait of a job whose graph is about to get its RFC-64 authority.

import { createOperationContext } from '@origintrail-official/dkg-core';
import type { CatchupLegacySharedMemoryFallback, CatchupPlaneNotAttempted } from './catchup-runner.js';
import { tryDispatchLegacyCatchup, selectedCatchupState, type SharedMemoryCatchupAuthority, type SelectedSharedMemorySyncResult } from '@origintrail-official/dkg-agent';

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

interface WaitingAgent extends SharedMemoryCatchupAuthority {
  log?: { info?(ctx: ReturnType<typeof createOperationContext>, message: string): void };
}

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

  readonly #waits = new Map<string, Promise<boolean>>();

  #closed = false;

  constructor(
    private readonly waitMs: number = SELECTED_LANE_ACTIVATION_WAIT_MS,
    private readonly pollMs: number = SELECTED_LANE_ACTIVATION_POLL_MS,
  ) {}

  /** A job for this graph starts: its calls may wait from now for `waitMs`. */
  begin(contextGraphId: string): void {
    const now = Date.now();
    for (const [known, deadline] of this.#deadlines) {
      if (deadline <= now) this.#deadlines.delete(known);
    }
    this.#deadlines.set(contextGraphId, now + this.waitMs);
  }

  /**
   * A ready lane can take its lease in this turn. Only a pending policy with
   * time left in this job needs an asynchronous wait.
   */
  untilActive(agent: WaitingAgent, contextGraphId: string): boolean | Promise<boolean> {
    const state = selectedCatchupState(agent, contextGraphId);
    if (state !== 'pending') return state === 'selected';
    if (this.#closed || (this.#deadlines.get(contextGraphId) ?? 0) <= Date.now()) return false;
    let wait = this.#waits.get(contextGraphId);
    if (wait === undefined) {
      wait = this.#poll(agent, contextGraphId)
        .finally(() => { this.#waits.delete(contextGraphId); });
      this.#waits.set(contextGraphId, wait);
    }
    return wait;
  }

  /** The runner is closing: waiting calls end now. */
  close(): void {
    this.#closed = true;
    this.#deadlines.clear();
  }

  async #poll(agent: WaitingAgent, contextGraphId: string): Promise<boolean> {
    const startedAt = Date.now();
    let waited = false;
    for (;;) {
      const state = waited ? selectedCatchupState(agent, contextGraphId) : 'pending';
      const active = state === 'selected';
      const remainingMs = (this.#deadlines.get(contextGraphId) ?? 0) - Date.now();
      if (
        state !== 'pending'
        || this.#closed
        || remainingMs <= 0
      ) {
        // One line a job that waited, at info: it says why a subscribe took
        // longer, or that its graph still has no authority to sync under.
        if (waited) {
          agent.log?.info?.(
            createOperationContext('sync'),
            `Catch-up for "${contextGraphId}": the selected SWM lane `
            + `${active ? 'became active' : 'is still not active'} after `
            + `${Date.now() - startedAt} ms`,
          );
        }
        return active;
      }
      waited = true;
      await new Promise<void>((resolve) => {
        setTimeout(resolve, Math.min(this.pollMs, remainingMs)).unref?.();
      });
    }
  }
}

/** `Rfc64SwmRecoveryTargetRevokedErrorV1`, thrown by a selected lane whose lease is not current. */
function isRfc64SwmRecoveryLeaseRefusal(error: unknown): boolean {
  return typeof error === 'object'
    && error !== null
    && (error as { code?: unknown }).code === 'RFC64_SWM_RECOVERY_TARGET_REVOKED';
}

interface SelectedCatchupDispatch {
  agent: WaitingAgent;
  graph: string;
  activation: SelectedLaneActivationWait;
  coverage: SelectedLaneCoverage;
  legacy(): Promise<CatchupLegacySharedMemoryFallback['shared']>;
  selected(): Promise<SelectedSharedMemorySyncResult>;
  skipped(reason: string): CatchupPlaneNotAttempted;
}

/** Dispatch the lease on the same turn that observes authority. Only an
 * explicit refusal allows a second attempt through the legacy lane. */
export async function dispatchSelectedCatchup(
  { agent, graph, activation, coverage, legacy, selected, skipped }: SelectedCatchupDispatch,
): Promise<SelectedSharedMemorySyncResult | CatchupLegacySharedMemoryFallback | CatchupPlaneNotAttempted> {
  const fallback = () => tryDispatchLegacyCatchup(agent, graph, legacy);
  if (selectedCatchupState(agent, graph) !== 'selected') {
    const result = await fallback();
    if (result.kind === 'dispatched') return { kind: 'legacy-shared-memory-fallback', shared: result.value };
    const ready = activation.untilActive(agent, graph);
    if (!(typeof ready === 'boolean' ? ready : await ready)) {
      return { ...skipped('has no active RFC-64 public policy'), selectedLaneFoundInactive: true };
    }
  }
  try {
    const execution = await selected();
    coverage.note(graph, execution);
    return execution;
  } catch (error) {
    if (!isRfc64SwmRecoveryLeaseRefusal(error)) throw error;
    const result = await fallback();
    if (result.kind === 'dispatched') return { kind: 'legacy-shared-memory-fallback', shared: result.value };
    return skipped('refused by its RFC-64 recovery lease');
  }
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
