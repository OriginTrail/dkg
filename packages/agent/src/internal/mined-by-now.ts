// SPDX-License-Identifier: Apache-2.0

import type { ChainAdapter } from '@origintrail-official/dkg-chain';

/** Whoever wants to change the asset waits for its lock meanwhile. */
const MINED_BY_NOW_TIMEOUT_MS = 10_000;

/**
 * Whether a publish transaction that the chain didn't know, or had open, is mined by now. It need not be final yet: what
 * came of it is for the recovery of the publish to find out.
 */
export async function isMinedByNow(
  chain: Pick<ChainAdapter, 'resolvePublishTransaction' | 'resolveCanonicalFinalizationReceipt'>, txHash: string,
): Promise<boolean> {
  const signal = AbortSignal.timeout(MINED_BY_NOW_TIMEOUT_MS);
  const status = (await chain.resolvePublishTransaction?.(txHash, { signal }))?.status;
  if (status === 'confirmed' || status === 'pending-awaiting-confirmation') return true;
  // Also the answer for an update, whose receipt tells.
  if (status !== 'unrecognized') return false;
  const canonical = await chain.resolveCanonicalFinalizationReceipt?.(txHash, { signal, includeKnowledgeAssetUpdates: true });
  return canonical?.status === 'confirmed';
}
