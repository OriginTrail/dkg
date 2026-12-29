// SPDX-License-Identifier: Apache-2.0
import { expect, vi } from 'vitest';
import type { DKGAgent } from '../../src/dkg-agent.js';
import { keepTransaction, readRecords, type UnconfirmedPublish } from '../../src/internal/unconfirmed-publish-records.js';
import { settleUnconfirmedPublishes } from '../../src/late-publish-record.js';

/** The node has sent a transaction that publishes the asset, and stopped waiting for it. */
export const keepTransactionInAgent = (agent: DKGAgent, asset: { contextGraphId: string; name: string; kaUal: string }): Promise<void> => (
  keepTransaction(agent.store, { txHash: `0x${'1'.repeat(64)}`, signedAtMs: Date.now(), request: asset } as UnconfirmedPublish));

/** The chain tells the timer that it has failed, and its clean-up fails from then on: the transaction stays in the store. */
export async function revertTransaction(agent: DKGAgent): Promise<void> {
  const asked = vi.fn(async () => ({ status: 'reverted' as const }));
  Object.assign(agent['chain'], { resolvePublishTransaction: asked });
  vi.spyOn(agent, 'recordVersionConfirmed').mockResolvedValue(false);
  await settleUnconfirmedPublishes(agent);
  expect(asked).toHaveBeenCalled();
  expect(await readRecords(agent.store)).toHaveLength(1);
}
