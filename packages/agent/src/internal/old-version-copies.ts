// SPDX-License-Identifier: Apache-2.0

/**
 * Clears what releases up to 10.2.5 left behind when a published Knowledge Asset was updated: a copy of an earlier
 * version in `<graph>/context/<on-chain id>`, which the `verifiable-memory` view shows next to the current one.
 *
 * It has no timer of its own. The VM reconciler calls it for a graph when its pass has nothing more urgent to do, and
 * each call takes one small step. A copy and its rows go in one write, so the store itself says what is left, and a
 * node that stopped goes on from there. A graph that is through gets a mark in a node-local graph and is not asked
 * about again.
 */

import { contextGraphMetaUri, createOperationContext, type Logger } from '@origintrail-official/dkg-core';
import { listOldVersionCopies, removeOldVersionCopy, type OldVersionCopy } from '@origintrail-official/dkg-publisher';
import { isStoreSchedulerBusyError, withDefaultStoreWorkPriority, type TripleStore } from '@origintrail-official/dkg-storage';

export const OLD_VERSION_COPIES_CLEARED_GRAPH = 'urn:dkg:local:old-version-copies';
const CLEARED_AT = `${OLD_VERSION_COPIES_CLEARED_GRAPH}:cleared-at`;

/** One step ends at whichever comes first. A copy that was started is finished. */
export const OLD_VERSION_COPIES_STEP = { copies: 8, statements: 5_000, ms: 10_000 } as const;
/** Found in one request and kept in memory, because every such request goes through all copies of the graph. */
export const OLD_VERSION_COPIES_PAGE = 500;
const TRIES = 3;
const NAMED_IN_LOG = 5;

interface Progress {
  started: boolean;
  waiting: OldVersionCopy[];
  after?: string;
  lastPage: boolean;
  removed: number;
  kept: string[];
  failures: number;
  skipped: boolean;
}

/** Per agent and scoped graph; `null` means nothing is left to do until the next start. */
const progressOf = new WeakMap<object, Map<string, Progress | null>>();

/** One step for one graph. Never throws: this must not cost the pass that called it its result. */
export async function clearOldVersionCopies(
  { agent, store, log }: { agent: object; store: TripleStore; log: Pick<Logger, 'info' | 'warn'> },
  contextGraphId: string,
  onChainId: string,
  isCurrent: () => boolean,
): Promise<void> {
  const scopedMeta = contextGraphMetaUri(contextGraphId, onChainId);
  let graphs = progressOf.get(agent);
  if (!graphs) progressOf.set(agent, graphs = new Map());
  let progress = graphs.get(scopedMeta);
  if (progress === null) return;
  if (!progress) {
    progress = { started: false, waiting: [], lastPage: false, removed: 0, kept: [], failures: 0, skipped: false };
  }
  try {
    const finished = await withDefaultStoreWorkPriority('background', () => step(store, progress, {
      metaGraph: contextGraphMetaUri(contextGraphId), scopedMeta,
    }, isCurrent));
    graphs.set(scopedMeta, finished ? null : progress);
    if (!finished || progress.removed + progress.kept.length === 0) return;
    const more = progress.kept.length - NAMED_IN_LOG;
    log.info(createOperationContext('system'), `Old copies of updated assets in "${contextGraphId}": ${progress.removed} removed`
      + (progress.kept.length === 0 ? '' : `, ${progress.kept.length} left, because they can't be confirmed or an older asset needs them. `
        + 'The verifiable-memory view can show earlier values for '
        + `${progress.kept.slice(0, NAMED_IN_LOG).join(', ')}${more > 0 ? ` and ${more} more` : ''}`));
  } catch (err) {
    graphs.set(scopedMeta, progress);
    // A busy store has no time for this now; the next pass asks again.
    if (isStoreSchedulerBusyError(err) || !isCurrent() || ++progress.failures < TRIES) return;
    const skipped = progress.waiting.shift();
    progress.failures = 0;
    progress.skipped = true;
    if (!skipped) graphs.set(scopedMeta, null);
    log.warn(createOperationContext('system'), `Could not ${skipped ? `remove the old copy of ${skipped.ual}` : `clear old copies in "${contextGraphId}"`}`
      + `; tried again after the next start: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** True when nothing is left to do for the graph. */
async function step(
  store: TripleStore, progress: Progress, graphs: { metaGraph: string; scopedMeta: string }, isCurrent: () => boolean,
): Promise<boolean> {
  const { scopedMeta } = graphs;
  if (!progress.started) {
    if (!await store.hasGraph(scopedMeta)) return true;
    const cleared = await store.query(`ASK { GRAPH <${OLD_VERSION_COPIES_CLEARED_GRAPH}> { <${scopedMeta}> <${CLEARED_AT}> ?at } }`);
    if (cleared.type === 'boolean' && cleared.value) return true;
    progress.started = true;
  }
  const endsAt = Date.now() + OLD_VERSION_COPIES_STEP.ms;
  let statements = 0;
  for (let copies = 0; copies < OLD_VERSION_COPIES_STEP.copies; copies += 1) {
    if (!isCurrent() || statements >= OLD_VERSION_COPIES_STEP.statements || Date.now() >= endsAt) return false;
    if (progress.waiting.length === 0 && !progress.lastPage) {
      progress.waiting = await listOldVersionCopies(store, { ...graphs, after: progress.after, limit: OLD_VERSION_COPIES_PAGE });
      progress.after = progress.waiting.at(-1)?.ual;
      progress.lastPage = progress.waiting.length < OLD_VERSION_COPIES_PAGE;
      if (!isCurrent()) return false;
    }
    const copy = progress.waiting[0];
    if (!copy) {
      // A copy that failed is asked about again after the next start.
      if (!progress.skipped) {
        await store.insert([{ subject: scopedMeta, predicate: CLEARED_AT, object: `"${new Date().toISOString()}"`, graph: OLD_VERSION_COPIES_CLEARED_GRAPH }]);
      }
      return true;
    }
    const { outcome, statementsRead } = await removeOldVersionCopy(store, copy);
    progress.waiting.shift();
    progress.failures = 0;
    statements += statementsRead;
    if (outcome === 'removed') progress.removed += 1;
    if (outcome === 'kept') progress.kept.push(copy.ual);
  }
  return false;
}
