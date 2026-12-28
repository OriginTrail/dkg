// SPDX-License-Identifier: Apache-2.0
import { hasOpenQueuedTransaction } from '@origintrail-official/dkg-publisher';
import type { DKGAgent } from './dkg-agent.js';
import { bareRoot, isPublishRunning, readOtherPublishes } from './late-publish-record.js';
import type { VmRefreshDue } from './vm-refresh.js';

/**
 * How many attempts of a refresh leave a sent transaction to the lane that records it: at the retry times of the
 * queue, a quarter of an hour after the event. That lane asks about it every minute. One that it still could not
 * record by then may lack the content, and the refresh is what brings it.
 */
const ATTEMPTS_LEFT_TO_THE_RECORD = 5;

/**
 * Whether this node itself brings the version that a refresh is after, and has not recorded it yet.
 *
 * The own write carries what no other copy has: the transaction, and who may read the private part. It leaves out a
 * version that is here already from a later block, so the refresh must not come first. While the update runs, that
 * holds for as long as it takes. Without a staged version there is no own update, and nothing is read.
 */
export async function isOwnUpdateOpen(agent: DKGAgent, target: VmRefreshDue, isStaged: boolean): Promise<boolean> {
  const { localCgId: contextGraphId, ual: kaUal, merkleRoot, failures } = target;
  if (isPublishRunning(agent, kaUal)) return true;
  if (!isStaged || failures >= ATTEMPTS_LEFT_TO_THE_RECORD) return false;
  const { isRunning, sent } = await readOtherPublishes(agent, kaUal);
  return isRunning
    || sent.some(({ request }) => bareRoot(request.sealMerkleRoot) === bareRoot(merkleRoot))
    || hasOpenQueuedTransaction(agent.store, { contextGraphId, kaUal, merkleRoot });
}
