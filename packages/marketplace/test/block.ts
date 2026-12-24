// SPDX-License-Identifier: Apache-2.0
import { SettlementUnreadable, type MarketplaceChainAdapter, type SettlementSource, type SettlementView } from '@origintrail-official/dkg-chain';

/**
 * The mock chain as an endpoint reads it by a block's hash: what it says of a subscription at the block that is the
 * latest when it is asked, whatever lands later. The mock's own view of a block ends with the next landing. It has the
 * chain's reads as they are when it is made, before a test puts others in their place, and knows of two budgets, and of
 * calls with the first 256 nonces.
 */
export function blocksOf(chain: MarketplaceChainAdapter): (subscriptionId: string, seller: bigint) => Promise<SettlementView> {
  const [snapshot, budgetLeft, budgetUsed, nonceWord] = [
    chain.settlementSnapshot!.bind(chain), chain.budgetLeft.bind(chain), chain.budgetUsed.bind(chain), chain.nonceWord.bind(chain),
  ];
  return async (subscriptionId, seller) => {
    const both = (read: typeof budgetLeft) => Promise.all([read(subscriptionId, 0), read(subscriptionId, 1)]);
    // The mock answers in the step it is asked in, so these are of one block.
    const [{ ancestry }, left, used, nonces] = await Promise.all([snapshot(), both(budgetLeft), both(budgetUsed), nonceWord(subscriptionId, seller, 0n)]);
    return {
      ancestry: { anchor: ancestry!.anchor, follows: async (earlier) => earlier.number <= ancestry!.anchor.number },
      budgetLeft: async (_id, index) => left[index]!,
      budgetUsed: async (_id, index) => used[index]!,
      nonceWord: async () => nonces,
      verifyCanonical: async () => {},
    };
  };
}

/** How the gateway can read a balance: at one block by its hash, by its number where no endpoint takes a hash, and live where none takes either. */
export const WAYS = ['by hash', 'by number', 'live'] as const;
export type Way = (typeof WAYS)[number];

/** Have a chain's balances read in one way alone, each read of what `view` answers for it. */
export function readOnly(chain: SettlementSource, way: Way, view: () => Promise<SettlementView>): void {
  Object.assign(chain, {
    settlementSnapshot: way === 'live' ? undefined : async (reference = 'hash') => {
      if (way !== `by ${reference}`) throw new SettlementUnreadable('no endpoint takes this reference', false);
      return view();
    },
    settlementBalances: view,
  });
}
