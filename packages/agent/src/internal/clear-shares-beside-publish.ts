// SPDX-License-Identifier: Apache-2.0

/**
 * A publish can ask that every share of its graph is cleared after it (`clearAfter`). The shared copy of an asset whose
 * publish is still open is needed to record that publish once its transaction is mined, so while there is another open
 * publish of the graph, all of its shares stay. The publish that asked is complete either way. A direct one is told why;
 * for one of the queue only the log says it, since releases before this one can't read a job with a field they don't know.
 */

import type { OperationContext } from '@origintrail-official/dkg-core';
import { graphJobsWithTransactionPattern, withKeyedLocks, readOpenGraphJob, type DKGPublisher } from '@origintrail-official/dkg-publisher';
import type { DKGAgent } from '../dkg-agent.js';
import { HOLD_BACK_PENDING_MS, isTransactionAwaited, runningPublishes } from '../late-publish-record.js';
import { recordOf, recordsInMemory, recordsPattern, type ShareGraph } from '../late-publish-store.js';

/** Held while the shares of a graph are cleared, and taken by a publish before it reads its share. */
export const clearSharesLockKey = ({ contextGraphId, subGraphName }: ShareGraph): string => `clear-shares\0${contextGraphId}\0${subGraphName ?? ''}`;

const AGAIN = 'The asset itself is published. To clear the shares later, set "clearAfter" for the next publish of this graph.';

/**
 * Whether a publish of another asset of the graph than `ownUal` runs on this node or has sent a transaction whose result
 * is not known; the rule for one asset is `isAnyPublishOpen`. One look at the store for the whole graph. Throws when the
 * store gives no answer.
 */
async function isAnotherPublishOpen(agent: DKGAgent, graph: ShareGraph, ownUal: string): Promise<boolean> {
  const isOther = (at: Partial<ShareGraph> | undefined, ual?: string) => ual !== ownUal
    && (at?.contextGraphId === undefined || (at.contextGraphId === graph.contextGraphId && (at.subGraphName ?? '') === (graph.subGraphName ?? '')));
  if ([...runningPublishes(agent)].some(([ual, publish]) => isOther(publish.graph, ual))) return true;
  // Before the store is read: the record of a transaction can go from here into the store meanwhile.
  const inMemory = recordsInMemory(agent.store);
  const found = await agent.store.query(
    `SELECT ?record ?payload WHERE { { ${recordsPattern()} } UNION { ${graphJobsWithTransactionPattern(graph.contextGraphId)} } }`,
    { source: 'agent.openPublish.ofGraph' },
  );
  if (found.type !== 'bindings') throw new Error('the store gave no list');
  const inStore = found.bindings.flatMap(({ record }) => record ? [recordOf(record)] : []);
  if ([...inMemory, ...inStore].some((record) => isOther(record.request, record.request.kaUal) && isTransactionAwaited(agent, record))) return true;
  const jobs = found.bindings.flatMap(({ payload }) => payload ? readOpenGraphJob(payload) ?? [] : []);
  return jobs.some(({ request, sentAtMs }) => isOther(request, request.kaUal) && Date.now() - sentAtMs < HOLD_BACK_PENDING_MS);
}

/**
 * Clear every share of the graph after the publish of `kaUal`, unless another publish of the graph is open: then none is
 * cleared, and the answer says why. Throws when the clear itself fails.
 */
export async function clearSharesOfGraph(
  agent: DKGAgent, publisher: Pick<DKGPublisher, 'clearRemainingSharedMemory'>, graph: ShareGraph, kaUal: string, ctx: OperationContext,
): Promise<{ readonly sharedMemoryClearError?: string }> {
  // A publish that starts from here on waits for the clear, and one that started before is seen.
  return withKeyedLocks(agent['writeLocks'], [clearSharesLockKey(graph)], async () => {
    const reason = await isAnotherPublishOpen(agent, graph, kaUal).then(
      (isOpen) => isOpen && `another publish of the graph is still open on this node and needs its shared copy. ${AGAIN}`,
      (error: unknown) => `this node could not read whether another publish of the graph is still open. ${AGAIN} Cause: ${
        error instanceof Error ? error.message : String(error)}`,
    );
    if (!reason) {
      await publisher.clearRemainingSharedMemory(graph.contextGraphId, graph.subGraphName, ctx);
      return {};
    }
    const sharedMemoryClearError = `No share was cleared: ${reason}`;
    agent['log'].info(ctx, `Shares of "${graph.contextGraphId}" after the publish of ${kaUal}: ${sharedMemoryClearError}`);
    return { sharedMemoryClearError };
  });
}
