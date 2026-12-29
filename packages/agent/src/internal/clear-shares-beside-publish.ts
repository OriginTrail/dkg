// SPDX-License-Identifier: Apache-2.0

/**
 * A publish can ask that every share of its graph is cleared after it (`clearAfter`). The shared copy of an asset whose
 * publish is still open is needed to record that publish once its transaction is mined, so while there is another open
 * publish of the graph, all of its shares stay. The publish that asked is complete either way. A direct one is told why;
 * for one of the queue only the log says it, since releases before this one can't read a job with a field they don't know.
 */

import { MemoryLayer, createGraphKnowledgeAssetScope, knowledgeAssetLayerGraphUri, type OperationContext } from '@origintrail-official/dkg-core';
import { graphJobsWithTransactionPattern, withKeyedLocks, readOpenGraphJob, resolveKnowledgeAssetWorkspaceHead, type DKGPublisher } from '@origintrail-official/dkg-publisher';
import { GraphManager } from '@origintrail-official/dkg-storage';
import type { DKGAgent } from '../dkg-agent.js';
import { HOLD_BACK_PENDING_MS, HOLD_BACK_WITHOUT_CONTENT_MS, isUnknownTransaction, runningPublishes } from '../late-publish-record.js';
import { isChainRecorded } from '../late-chain-recorded-publish.js';
import { recordOf, recordsInMemory, recordsPattern, type ShareGraph, type UnconfirmedPublish } from '../late-publish-store.js';

/** Held while the shares of a graph are cleared, and taken by a publish before it reads its share. */
export const clearSharesLockKey = ({ contextGraphId, subGraphName }: ShareGraph): string => `clear-shares\0${contextGraphId}\0${subGraphName ?? ''}`;

const AGAIN = 'The asset itself is published. To clear the shares later, set "clearAfter" for the next publish of this graph.';

const since = (atMs: number): number => Date.now() - atMs;

/** Whether the shared copy that records this version is still here: the clear would take it away. */
async function isShareHere(agent: DKGAgent, request: UnconfirmedPublish['request']): Promise<boolean> {
  const { contextGraphId, subGraphName, kaUal, assertionVersion } = request;
  const head = await resolveKnowledgeAssetWorkspaceHead({ store: agent.store, graphManager: new GraphManager(agent.store), contextGraphId, kaUal: kaUal!, subGraphName });
  if (!head || BigInt(head.assertionVersion) !== BigInt(assertionVersion!)) return false;
  const publicTripleCount = isChainRecorded(request) ? undefined : request.publicTripleCount;
  return !publicTripleCount || await agent.store.countQuads(knowledgeAssetLayerGraphUri(contextGraphId, MemoryLayer.SharedWorkingMemory,
    createGraphKnowledgeAssetScope(kaUal!, assertionVersion!), subGraphName)) > 0;
}

/** After 7 days only one whose share is still here: the others may never be recorded, and the clear takes nothing from them. */
const needsItsShare = async (agent: DKGAgent, record: UnconfirmedPublish): Promise<boolean> => !isUnknownTransaction(agent, record)
  && (since(record.signedAtMs) <= HOLD_BACK_WITHOUT_CONTENT_MS || isShareHere(agent, record.request));

/**
 * Names a publish of another asset of the graph than `ownUal` that runs on this node or has sent a transaction whose
 * result is not known; the rule for one asset is `isAnyPublishOpen`. One look at the store for the whole graph. Throws
 * when the store gives no answer.
 */
async function findOtherOpenPublish(agent: DKGAgent, graph: ShareGraph, ownUal: string, ctx: OperationContext): Promise<string | undefined> {
  const isOther = (at: Partial<ShareGraph> | undefined, ual?: string) => ual !== ownUal
    && (at?.contextGraphId === undefined || (at.contextGraphId === graph.contextGraphId && (at.subGraphName ?? '') === (graph.subGraphName ?? '')));
  for (const [ual, publish] of runningPublishes(agent)) if (isOther(publish.graph, ual)) return `the publish of ${ual}`;
  // Before the store is read: the record of a transaction can go from here into the store meanwhile.
  const inMemory = recordsInMemory(agent.store);
  const found = await agent.store.query(
    `SELECT ?record ?job ?payload ?updatedAt WHERE { { ${recordsPattern()} } UNION { ${graphJobsWithTransactionPattern(graph.contextGraphId)} } }`,
    { source: 'agent.openPublish.ofGraph' },
  );
  if (found.type !== 'bindings') throw new Error('the store gave no list');
  const inStore = found.bindings.flatMap(({ record }) => record ? [recordOf(record)] : []);
  for (const record of [...inMemory, ...inStore]) {
    if (isOther(record.request, record.request.kaUal) && await needsItsShare(agent, record)) return `the publish of ${record.request.kaUal}`;
  }
  for (const { job, payload, updatedAt } of found.bindings) {
    const open = payload ? readOpenGraphJob({ payload, updatedAt }) : undefined;
    if (!open) continue;
    if (open.request) {
      const { kaUal, name } = open.request;
      if (isOther(open.request, kaUal) && since(open.sentAtMs) < HOLD_BACK_PENDING_MS) return `the publish of ${kaUal ?? `"${name}"`}`;
    } else if (open.changedAtMs !== undefined && Math.abs(since(open.changedAtMs)) <= HOLD_BACK_WITHOUT_CONTENT_MS) {
      return `the publish job ${job}, which this node can't read,`;
    } else {
      agent['log'].warn(ctx, `The clear of the shares of "${graph.contextGraphId}" does not wait for the publish job ${job}: `
        + 'this node can\'t read it, and it is not known to have changed in the last 7 days');
    }
  }
  return undefined;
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
    const reason = await findOtherOpenPublish(agent, graph, kaUal, ctx).then(
      (open) => open && `${open} is still open on this node and may need its shared copy. ${AGAIN}`,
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
