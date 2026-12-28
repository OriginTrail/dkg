// SPDX-License-Identifier: Apache-2.0

/**
 * Which calls the chain has the nonces of as used (OT-RFC-27): those have landed. The nonces of a subscription's calls at
 * one seller are the bits of 256-bit words, so the calls of a word are looked up in one read. Also how a buyer and a seller
 * both read that beside what budgets have left, at one block.
 */
import type { MarketplaceChainAdapter, SettlementRead, SettlementView } from '@origintrail-official/dkg-chain';

/** How many words a scan reads at once. */
export const WORDS_AT_ONCE = 4;

/** What a call's nonce is looked up by, whichever side asks. `callId` is what that side knows the call by. */
export interface NoncedCall {
  readonly callId: string;
  readonly subscriptionId: string;
  readonly seller: string;
  readonly request: { readonly nonce: string };
}

/** The word a call's nonce is in. */
export const wordOf = (r: NoncedCall): string => `${r.subscriptionId}:${r.seller}:${BigInt(r.request.nonce) >> 8n}`;

/** The ids of the calls whose nonces are used. Each word is read once, and at most `WORDS_AT_ONCE` of them at a time. */
export async function usedCalls(
  reader: Pick<MarketplaceChainAdapter, 'nonceWord'>,
  calls: readonly NoncedCall[],
): Promise<Set<string>> {
  const used = new Set<string>();
  const grouped = new Map<string, NoncedCall[]>();
  for (const r of calls) {
    const key = wordOf(r);
    const group = grouped.get(key) ?? [];
    group.push(r);
    grouped.set(key, group);
  }
  const groups = [...grouped.values()];
  for (let i = 0; i < groups.length; i += WORDS_AT_ONCE) {
    await Promise.all(groups.slice(i, i + WORDS_AT_ONCE).map(async group => {
      const r = group[0]!;
      const bits = await reader.nonceWord(r.subscriptionId, BigInt(r.seller), BigInt(r.request.nonce) >> 8n);
      for (const call of group) if ((bits >> (BigInt(call.request.nonce) & 255n)) & 1n) used.add(call.callId);
    }));
  }
  return used;
}

/**
 * Whether a used nonce, as a settlement read found it, counts as its call's landing. By the block's hash it does. By its
 * number it is no proof, as the node that answered may be on a chain of its own: it counts only for a call seen to land.
 */
export const nonceCounts = (evidence: SettlementRead['evidence'], seenToLand: boolean): boolean => evidence === 'anchored' || seenToLand;

/**
 * What budgets of a subscription have left at a settlement read's block, and which calls landed by it, as their nonces say.
 * The two are asked for at once, and this ends once every balance and the nonces have come or failed: a read that ended with
 * the first failure would leave words to be asked for after it, and one of those may show that the block changed. Of several
 * balances that fail, the one listed first says why. What a failure of either means is its caller's to say.
 */
export async function leftAndLanded(
  reader: Pick<SettlementView, 'budgetLeft' | 'nonceWord'>, subscriptionId: string, budgets: readonly number[], calls: readonly NoncedCall[],
): Promise<{ left: PromiseSettledResult<bigint[]>; landed: PromiseSettledResult<Set<string>> }> {
  const [balances, [landed]] = await Promise.all([
    Promise.allSettled(budgets.map((index) => reader.budgetLeft(subscriptionId, index))),
    Promise.allSettled([usedCalls(reader, calls)]),
  ]);
  const value: bigint[] = [];
  for (const balance of balances) {
    if (balance.status === 'rejected') return { left: balance, landed };
    value.push(balance.value);
  }
  return { left: { status: 'fulfilled', value }, landed };
}
