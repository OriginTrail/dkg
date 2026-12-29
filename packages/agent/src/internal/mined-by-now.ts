// SPDX-License-Identifier: Apache-2.0

import { isPendingPublishTransactionStatus, type ChainAdapter } from '@origintrail-official/dkg-chain';

/** Who settles a transaction waits for the answer, and so does a stop of the node. */
const MINED_BY_NOW_TIMEOUT_MS = 10_000;

/**
 * Whether a publish transaction that the chain didn't know, or had open, can be mined by now. An open one can: an adapter
 * need not tell one that waits for a block from one whose block is not final yet. What came of it is for the recovery of
 * the publish to find out.
 */
export async function canBeMinedByNow(
  chain: Pick<ChainAdapter, 'resolvePublishTransaction' | 'resolveCanonicalFinalizationReceipt'>, txHash: string,
): Promise<boolean> {
  const signal = AbortSignal.timeout(MINED_BY_NOW_TIMEOUT_MS);
  const status = (await chain.resolvePublishTransaction?.(txHash, { signal }))?.status;
  if (status === undefined) return false;
  if (status === 'confirmed' || isPendingPublishTransactionStatus(status)) return true;
  // Also the answer for an update that is mined. Its receipt tells, or an endpoint cannot say yet.
  if (status !== 'unrecognized') return false;
  const canonical = await chain.resolveCanonicalFinalizationReceipt?.(txHash, { signal, includeKnowledgeAssetUpdates: true });
  return canonical !== undefined && canonical.status !== 'rejected';
}
