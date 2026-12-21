// SPDX-License-Identifier: Apache-2.0
import type { MarketplaceChain, SettlementView } from './marketplace.js';

/** Treat any change of the in-memory settlement or funding state as a
 * discarded snapshot, including a lagging balance from a simulated endpoint. */
export function mockSettlementReader(
  reader: Pick<MarketplaceChain, 'budgetLeft' | 'budgetUsed' | 'nonceWord'>,
  revision: () => string,
  remaining: (id: string, index: number) => bigint,
): SettlementView {
  const start = revision();
  const check = (value: bigint) => {
    if (start !== revision()) throw new Error('Settlement snapshot changed');
    return value;
  };
  return {
    budgetLeft: async (id, i) => {
      const left = await reader.budgetLeft(id, i);
      if (left !== remaining(id, i)) throw new Error('Settlement snapshot changed');
      return check(left);
    },
    budgetUsed: (id, i) => reader.budgetUsed(id, i).then(check),
    nonceWord: (id, seller, word) => reader.nonceWord(id, seller, word).then(check),
  };
}
