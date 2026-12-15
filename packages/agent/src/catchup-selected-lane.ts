// SPDX-License-Identifier: Apache-2.0

// The selected SWM lane of a catch-up job: whether it may run for a graph, and
// the bounded wait of a job whose graph is about to get its RFC-64 authority.

import { createOperationContext, type OperationContext } from '@origintrail-official/dkg-core';

import type { SelectedSharedMemorySyncResult } from './sync/shared-memory-freshness.js';
import type { Rfc64SwmRecoveryRuntimeAuthorityV1 } from './rfc64/swm-recovery-plan-v1.js';

export interface SelectedLaneAuthorityPort {
  resolveRfc64SwmRecoveryRuntimeAuthorityV1(contextGraphId: string): Pick<Rfc64SwmRecoveryRuntimeAuthorityV1, 'active' | 'lane'>;
  canUseLegacySharedMemorySyncForContextGraphV1(contextGraphId: string): Promise<boolean>;
  log?: { info?(context: OperationContext, message: string): void };
}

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
 * The selected SWM lane's own admission rule: its recovery lease is current
 * only while the graph's RFC-64 recovery authority is active on the
 * `selected-public` lane (`Rfc64SwmRecoveryRuntimeV1.acquireTargetLease`).
 */
export function selectedSharedMemoryLaneActive(agent: Pick<SelectedLaneAuthorityPort, 'resolveRfc64SwmRecoveryRuntimeAuthorityV1'>, contextGraphId: string): boolean {
  const authority = agent.resolveRfc64SwmRecoveryRuntimeAuthorityV1(contextGraphId);
  return authority.active === true && authority.lane === 'selected-public';
}

/**
 * The node has accepted a public policy for the graph, and the selection that
 * activates its lane is not committed yet. A graph without such a policy (one
 * the node is no member of, say) has nothing on its way to wait for.
 */
function selectedSharedMemoryLanePending(agent: Pick<SelectedLaneAuthorityPort, 'resolveRfc64SwmRecoveryRuntimeAuthorityV1' | 'log'>, contextGraphId: string): boolean {
  const authority = agent.resolveRfc64SwmRecoveryRuntimeAuthorityV1(contextGraphId);
  return authority.lane === 'selected-public' && authority.active !== true;
}

/** Delegate ordinary SWM admission to the agent's complete lane decision. */
export async function legacySharedMemoryLaneAllowed(
  agent: Pick<SelectedLaneAuthorityPort, 'canUseLegacySharedMemorySyncForContextGraphV1'>,
  contextGraphId: string,
): Promise<boolean> {
  return await agent.canUseLegacySharedMemorySyncForContextGraphV1(contextGraphId) === true;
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
   * Resolves `true` as soon as the lane is active, and `false` once the job's
   * window has passed or the graph has no accepted public policy (any more).
   */
  untilActive(agent: Pick<SelectedLaneAuthorityPort, 'resolveRfc64SwmRecoveryRuntimeAuthorityV1' | 'log'>, contextGraphId: string): Promise<boolean> {
    if (selectedSharedMemoryLaneActive(agent, contextGraphId)) return Promise.resolve(true);
    if (!selectedSharedMemoryLanePending(agent, contextGraphId)) {
      return Promise.resolve(false);
    }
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

  async #poll(agent: Pick<SelectedLaneAuthorityPort, 'resolveRfc64SwmRecoveryRuntimeAuthorityV1' | 'log'>, contextGraphId: string): Promise<boolean> {
    const startedAt = Date.now();
    let waited = false;
    for (;;) {
      const active = selectedSharedMemoryLaneActive(agent, contextGraphId);
      const remainingMs = (this.#deadlines.get(contextGraphId) ?? 0) - Date.now();
      if (
        active
        || this.#closed
        || remainingMs <= 0
        || !selectedSharedMemoryLanePending(agent, contextGraphId)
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
