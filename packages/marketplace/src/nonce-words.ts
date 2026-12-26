// SPDX-License-Identifier: Apache-2.0

/**
 * Which calls the chain has the nonces of as used (OT-RFC-27): those have landed. The nonces of a subscription's calls at
 * one seller are the bits of 256-bit words, so the calls of a word are looked up in one read.
 */
import type { MarketplaceChainAdapter } from '@origintrail-official/dkg-chain';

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
