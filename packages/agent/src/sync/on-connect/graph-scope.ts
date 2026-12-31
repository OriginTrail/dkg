// SPDX-License-Identifier: Apache-2.0

import type { SyncOnConnectPeerOutcome } from './sync-on-connect.js';

/**
 * The Context Graphs one ordinary sync-on-connect pass covers. `null` is the
 * peer's whole sync scope; a set names the only graphs the pass may sync.
 */
export type SyncOnConnectGraphScope = ReadonlySet<string> | null;

/** Whether a pass over `covering` already does all the work of `requested`. */
export function syncOnConnectGraphScopeCovers(
  covering: SyncOnConnectGraphScope,
  requested: SyncOnConnectGraphScope,
): boolean {
  if (covering === null) return true;
  if (requested === null) return false;
  for (const contextGraphId of requested) {
    if (!covering.has(contextGraphId)) return false;
  }
  return true;
}

/** The smallest scope covering both; `current` itself when it already covers `requested`. */
export function widenSyncOnConnectGraphScope(
  current: SyncOnConnectGraphScope,
  requested: SyncOnConnectGraphScope,
): SyncOnConnectGraphScope {
  if (syncOnConnectGraphScopeCovers(current, requested)) return current;
  if (current === null || requested === null) return null;
  return new Set([...current, ...requested]);
}

/**
 * A graph-scoped pass says nothing about the peer's other graphs, so it must
 * not stamp the peer fresh or record peer-level progress: either would hold
 * off the next whole-scope pass. Its retry and backoff verdict still counts.
 */
export function graphScopedSyncOnConnectPeerOutcome(
  outcome: SyncOnConnectPeerOutcome,
): SyncOnConnectPeerOutcome {
  return { ...outcome, fresh: false, progress: false };
}

/** The longest an accepted graph waits while others keep being accepted. */
const LONGEST_BATCH_MS = 60_000;
/** After this long without a new graph the next one waits the shortest time again. */
const BATCH_RESET_MS = 60_000;

/**
 * Coalesce the graphs whose accepted authority changed within one quiet
 * window into a single catch-up. Distinct graphs restart the quiet window, but
 * the oldest accepted graph waits at most two windows. While graphs keep being
 * accepted, as after a restart of a node with many of them, that limit doubles
 * from batch to batch up to a minute, because every batch is a pass with every
 * connected peer. It starts over after a minute without a new graph.
 */
export class AuthorityAcceptedCatchupBatch {
  private latestMs = 0;
  private acceptedAt = Number.NEGATIVE_INFINITY;
  private active: {
    graphs: Set<string>;
    quiet: ReturnType<typeof setTimeout>;
    deadline: ReturnType<typeof setTimeout>;
  } | null = null;

  constructor(
    private readonly delayMs: number,
    private readonly run: (contextGraphIds: ReadonlySet<string>) => void,
  ) {}

  add(contextGraphId: string): void {
    if (this.active?.graphs.has(contextGraphId)) return;
    const now = Date.now();
    const isFirst = now - this.acceptedAt >= BATCH_RESET_MS;
    this.acceptedAt = now;
    if (this.active) {
      this.active.graphs.add(contextGraphId);
      this.active.quiet.refresh();
      return;
    }
    const quiet = setTimeout(this.flush, this.delayMs);
    this.latestMs = isFirst ? 2 * this.delayMs : Math.min(2 * this.latestMs, LONGEST_BATCH_MS);
    const deadline = setTimeout(this.flush, this.latestMs);
    quiet.unref?.();
    deadline.unref?.();
    this.active = { graphs: new Set([contextGraphId]), quiet, deadline };
  }

  private readonly flush = (): void => {
    const batch = this.active;
    if (!batch) return;
    this.active = null;
    clearTimeout(batch.quiet);
    clearTimeout(batch.deadline);
    this.run(batch.graphs);
  };
}
