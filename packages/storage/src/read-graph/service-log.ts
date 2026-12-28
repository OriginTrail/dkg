// SPDX-License-Identifier: Apache-2.0

/**
 * The node's log lines for read graphs that leave service or come back: which
 * ones, and why. A rebuild can take hours, so what caused it has to be found
 * without making it happen again. One event gives one line, `[read-graph]`
 * first, however many read graphs it concerns. The builder logs its builds
 * (`./builder.ts`), a check the mismatch it found (`./check.ts`), and a
 * start-up the marks it made (`./startup.ts`).
 */

import { isReadGraphFenced } from './registry-fences.js';
import type { ReadGraphBackendRuntime } from './runtime.js';

/** The most read graphs one line names. */
const MOST_NAMED = 5;

/** Why a changed registry marks read graphs dirty: they hold other member graphs under it. */
export const REGISTRY_CHANGED = 'the sub-graphs or child context graphs registered in its context graph changed';

/** Log what happened to `readGraphs`; nothing when there are none. */
export function logReadGraphs(event: string, readGraphs: readonly string[]): void {
  if (readGraphs.length === 0) return;
  const named = readGraphs.slice(0, MOST_NAMED).map((readGraph) => `<${readGraph}>`).join(', ');
  const more = readGraphs.length > MOST_NAMED ? ` and ${readGraphs.length - MOST_NAMED} more` : '';
  console.warn(`[read-graph] ${event}: ${named}${more}`);
}

/**
 * Log a dirty mark and its reason, before it is made: one that is dirty
 * already gets no line. A fenced read graph is dirty in the mirror only, and
 * this mark is what makes it one to rebuild.
 */
export function logReadGraphsMarkedDirty(runtime: ReadGraphBackendRuntime, readGraphs: readonly string[], reason: string): void {
  logReadGraphs(`Marked dirty, to be rebuilt (${reason})`, readGraphs.filter((readGraph) => {
    const state = runtime.mirror.get(readGraph)?.state;
    return state !== undefined && (state !== 'dirty' || isReadGraphFenced(runtime, readGraph));
  }));
}

/** Log read graphs a registry read put back in service after a read that failed had paused them. */
export function logReadGraphsResumed(readGraphs: readonly string[]): void {
  logReadGraphs('Back in service with nothing rebuilt (the registry was read, and their member graphs are the same)', readGraphs);
}

/** The text of a failure, for a reason. */
export function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
