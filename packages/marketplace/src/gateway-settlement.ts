// SPDX-License-Identifier: Apache-2.0
import type { MarketplaceChainAdapter } from '@origintrail-official/dkg-chain';
import type { BuyerLedger } from './buyer-ledger.js';
import { exposureOf, type HeldReceipt } from './gateway-book.js';

/** Deduplicate by seller and word, with at most four reads in flight per scan. */
export async function usedCalls(
  reader: Pick<MarketplaceChainAdapter, 'nonceWord'>,
  receipts: readonly HeldReceipt[],
): Promise<Set<string>> {
  const used = new Set<string>();
  const grouped = new Map<string, HeldReceipt[]>();
  for (const r of receipts) {
    const key = `${r.subscriptionId}:${r.seller}:${BigInt(r.request.nonce) >> 8n}`;
    const group = grouped.get(key) ?? [];
    group.push(r);
    grouped.set(key, group);
  }
  const groups = [...grouped.values()];
  for (let i = 0; i < groups.length; i += 4) {
    await Promise.all(groups.slice(i, i + 4).map(async group => {
      const r = group[0]!;
      const bits = await reader.nonceWord(r.subscriptionId, BigInt(r.seller), BigInt(r.request.nonce) >> 8n);
      for (const call of group) if ((bits >> (BigInt(call.request.nonce) & 255n)) & 1n) used.add(call.callId);
    }));
  }
  return used;
}

/** A balance covers exactly the charges whose nonces this same block reports. */
export async function availableAtSettlement(
  chain: MarketplaceChainAdapter, ledger: BuyerLedger, epoch: number, id: string,
  budgets: readonly { index: number; value: bigint }[],
): Promise<bigint[]> {
  for (let attempt = 0; attempt < 3; attempt++) {
    const snapshot = ledger.budgetSnapshot(budgets.map(b => `${id.toLowerCase()}:${b.index}`));
    const charges = snapshot.views.map(row => row.held + row.released);
    const balances = (reader: Pick<MarketplaceChainAdapter, 'budgetLeft'>) =>
      Promise.all(budgets.map(b => reader.budgetLeft(id, b.index)));
    let reader = charges.some(value => value > 0n) ? await chain.settlementSnapshot?.().catch(() => undefined) : undefined;
    const left = reader ? await balances(reader).catch(() => {
      reader = undefined;
      return balances(chain);
    }) : await balances(chain);
    const overlap = new Set(budgets.filter((b, i) =>
      reader && charges[i]! > 0n && left[i]! < b.value).map(b => b.index));
    // A tick can see a later block than this reader. Check released calls too.
    const calls = overlap.size ? ledger.callsOf(epoch).filter(r =>
      r.subscriptionId.toLowerCase() === id.toLowerCase() && overlap.has(r.budgetIndex)) : [];
    const landed = reader ? await usedCalls(reader, calls).catch(() => new Set<string>()) : new Set<string>();
    if (!snapshot.current()) continue;
    const included = new Map<number, bigint>();
    for (const r of calls) if (landed.has(r.callId)) {
      included.set(r.budgetIndex, (included.get(r.budgetIndex) ?? 0n) + exposureOf(r));
    }
    return budgets.map((b, i) => {
      const bound = b.value;
      return (left[i]! < bound ? left[i]! : bound) - charges[i]! + (included.get(b.index) ?? 0n);
    });
  }
  throw new Error('Buyer reservations changed during the budget read');
}
