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

type Budget = { index: number; value: bigint };
type Reader = Awaited<ReturnType<NonNullable<MarketplaceChainAdapter['settlementSnapshot']>>>;
type Balance = { left: bigint; credit: bigint; used?: bigint };

/** Only a single settlement state can say which local charges a balance includes.
 * A nonce failure leaves every charge in place without discarding a good balance. */
async function readBalances(
  chain: MarketplaceChainAdapter, ledger: BuyerLedger, epoch: number, id: string,
  budgets: readonly Budget[], charges: readonly { total: bigint; held: bigint }[],
): Promise<Balance[]> {
  const balances = (reader: Pick<Reader, 'budgetLeft'>) =>
    Promise.all(budgets.map(b => reader.budgetLeft(id, b.index)));
  const read = async (reader: Reader, releasedOnly: boolean): Promise<Balance[]> => {
    const left = await balances(reader);
    // The on-chain funded value is left + used at this block. A concurrent
    // top-up can make left equal to (or larger than) the earlier budget.
    const used = await Promise.all(budgets.map((b, i) =>
      charges[i]!.total > 0n ? reader.budgetUsed?.(id, b.index) : 0n));
    const overlap = new Set(budgets.filter((_, i) => used[i] !== 0n).map(b => b.index));
    const pending = releasedOnly ? new Set(ledger.unlandedOf(epoch).map(r => r.callId)) : undefined;
    const calls = overlap.size ? ledger.callsOf(epoch).filter(r =>
      r.subscriptionId.toLowerCase() === id.toLowerCase() && overlap.has(r.budgetIndex) && !pending?.has(r.callId)) : [];
    const landed = await usedCalls(reader, calls).catch(() => new Set<string>());
    const credit = new Map<number, bigint>();
    for (const r of calls) if (landed.has(r.callId)) {
      credit.set(r.budgetIndex, (credit.get(r.budgetIndex) ?? 0n) + exposureOf(r));
    }
    return budgets.map((b, i) => ({ left: left[i]!, used: charges[i]!.total > 0n ? used[i] : undefined, credit: credit.get(b.index) ?? 0n }));
  };
  if (charges.some(b => b.total > 0n)) {
    const primary = await chain.settlementSnapshot?.().then(r => read(r, false)).catch(() => undefined);
    if (primary) return primary;
    if (charges.some(b => b.total > b.held)) {
      const fallback = await chain.confirmedSettlement?.().then(r => read(r, true)).catch(() => undefined);
      if (fallback) return fallback;
    }
  }
  return (await balances(chain)).map(left => ({ left, credit: 0n }));
}

export async function availableAtSettlement(
  chain: MarketplaceChainAdapter, ledger: BuyerLedger, epoch: number, id: string,
  budgets: readonly Budget[],
): Promise<{ funded: bigint; available: bigint; covered: bigint }[]> {
  const keys = budgets.map(b => `${id.toLowerCase()}:${b.index}`);
  for (let attempt = 0; attempt < 3; attempt++) {
    const snapshot = ledger.budgetSnapshot(keys);
    const result = await readBalances(chain, ledger, epoch, id, budgets, snapshot.views);
    if (!snapshot.current()) continue;
    return result.map(({ left, credit, used }, i) => {
      const bound = budgets[i]!.value;
      const pending = snapshot.views[i]!.total - credit;
      // Catalog rows describe the captured budget. Admission can use a newer
      // ceiling only with the exact spend from the same settlement block.
      const covered = (left < bound ? left : bound) - pending;
      return used === undefined ? { covered, funded: bound, available: covered }
        : { covered, funded: left + used, available: left - pending };
    });
  }
  throw new Error('Buyer reservations changed during the budget read');
}
