// SPDX-License-Identifier: Apache-2.0
import { createOperationContext } from '@origintrail-official/dkg-core';
import { hasOpenQueuedTransaction } from '@origintrail-official/dkg-publisher';
import type { DKGAgent } from './dkg-agent.js';
import { bareRoot, readOtherPublishes, runningPublishOf } from './late-publish-record.js';
import type { VmRefreshDue } from './vm-refresh.js';

/**
 * A publish that so many retries of a refresh have waited for hangs: each of its own waits is a matter of minutes, and
 * at the retry times of the queue these take more than two hours. They are counted, and not the hours, because a
 * laptop can sleep in the middle of a publish.
 */
const RETRIES_THAT_WAIT_FOR_A_PUBLISH = 15;

/**
 * How many attempts of a refresh leave a sent transaction to the lane that records it: at the retry times of the
 * queue, until 25 minutes after the first one. That lane asks about it every minute. One that it still could not
 * record by then may lack the content, and the refresh is what brings it.
 */
const ATTEMPTS_LEFT_TO_THE_RECORD = 5;

/** Whether this node publishes the asset right now, unless that publish hangs. */
export function isOwnPublishRunning(agent: DKGAgent, kaUal: string): boolean {
  const publish = runningPublishOf(agent, kaUal);
  return publish !== undefined && publish.waited < RETRIES_THAT_WAIT_FOR_A_PUBLISH;
}

/**
 * What a refresh waits for when this node itself brings the version that it is after, and has not recorded it yet.
 * Undefined when it waits for nothing.
 *
 * The own write carries what no other copy has: the transaction, and who may read the private part. It leaves out a
 * version that is here already from a later block, so the refresh must not come first. While the update runs, that
 * holds for 15 retries. Without a staged version there is no own update, and nothing is read.
 */
export async function openOwnUpdate(agent: DKGAgent, target: VmRefreshDue, isStaged: boolean): Promise<string | undefined> {
  const { localCgId: contextGraphId, ual: kaUal, merkleRoot, failures } = target;
  const publish = runningPublishOf(agent, kaUal);
  if (publish !== undefined) {
    if (isOwnPublishRunning(agent, kaUal)) {
      // The first attempt for an event is no retry: events can come seconds apart, retries come a minute apart or more.
      if (failures > 0) publish.waited += 1;
      return `its publish, which still runs (${publish.waited} of ${RETRIES_THAT_WAIT_FOR_A_PUBLISH} retries)`;
    }
    agent['log'].warn(createOperationContext('system'), `VM refresh of ${kaUal} in "${contextGraphId}" no longer waits for this node's own publish, which still runs after ${publish.waited} retries`);
    return undefined;
  }
  if (!isStaged || failures >= ATTEMPTS_LEFT_TO_THE_RECORD) return undefined;
  const { isRunning, sent } = await readOtherPublishes(agent, kaUal);
  if (isRunning) return 'its publish, which has just begun';
  if (sent.some(({ request }) => bareRoot(request.sealMerkleRoot) === bareRoot(merkleRoot))) return 'the record of its sent transaction';
  return await hasOpenQueuedTransaction(agent.store, { contextGraphId, kaUal, merkleRoot }) ? 'its queued job, whose transaction is open' : undefined;
}
