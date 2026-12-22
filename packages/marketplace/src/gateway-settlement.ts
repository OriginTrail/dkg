// SPDX-License-Identifier: Apache-2.0
import { SettlementChanged, type SettlementView, type MarketplaceChainAdapter } from '@origintrail-official/dkg-chain';
import type { BuyerLedger } from './buyer-ledger.js';
import type { HeldReceipt } from './gateway-book.js';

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
type LedgerSnapshot = ReturnType<BuyerLedger['budgetSnapshot']>;
type Balance = { left: bigint; credit: bigint; funded: bigint };

// On a fresh, numbered retry, only previously released receipts can offset holds.
async function withSettlementSnapshot<T>(
  chain: MarketplaceChainAdapter, read: (view: SettlementView, evidence: 'all' | 'released') => Promise<T>,
): Promise<T | undefined> {
  if (!chain.settlementSnapshot) return;
  let invalidated: SettlementChanged | undefined;
  for (const reference of ['hash', 'number'] as const) {
    try {
      const view = await chain.settlementSnapshot(reference);
      const result = await read(view, reference === 'hash' ? 'all' : 'released');
      try { await view.verifyCanonical(); }
      catch { throw new SettlementChanged('Could not confirm settlement block'); }
      return result;
    } catch (error) {
      if (error instanceof SettlementChanged) invalidated = error;
    }
  }
  if (invalidated) throw invalidated;
}

async function readBalances(
  chain: MarketplaceChainAdapter, snapshot: LedgerSnapshot, id: string, budgets: readonly Budget[],
): Promise<Balance[]> {
  const balances = (reader: Pick<SettlementView, 'budgetLeft'>) =>
    Promise.all(budgets.map(b => reader.budgetLeft(id, b.index)));
  const read = async (reader: SettlementView, evidence: 'all' | 'released'): Promise<Balance[]> => {
    const left = await balances(reader);
    const used = await Promise.all(budgets.map((b, i) =>
      snapshot.views[i]!.total || left[i]! > b.value ? reader.budgetUsed(id, b.index) : undefined));
    const eligible = snapshot.views.flatMap(({ charges }, i) => used[i] === 0n
      ? [] : charges.filter(({ released }) => evidence === 'all' || released));
    const credit = new Map<number, bigint>();
    try {
      const landed = await usedCalls(reader, eligible.map(charge => charge.call));
      for (const { call, value } of eligible) if (landed.has(call.callId)) {
        credit.set(call.budgetIndex, (credit.get(call.budgetIndex) ?? 0n) + value);
      }
    } catch (error) {
      // Discard invalidated balances. An ordinary receipt outage keeps all charges.
      if (error instanceof SettlementChanged) throw error;
    }
    return budgets.map((b, i) => {
      const spent = used[i];
      const funded = spent === undefined ? b.value : left[i]! + spent;
      return { left: left[i]! < funded ? left[i]! : funded, funded, credit: credit.get(b.index) ?? 0n };
    });
  };
  const live = snapshot.views.some(view => view.charges.length) ? undefined : await balances(chain);
  if (live?.every((left, i) => left <= budgets[i]!.value)) {
    return live.map((left, i) => ({ left, credit: 0n, funded: budgets[i]!.value }));
  }
  const result = await withSettlementSnapshot(chain, read);
  if (result) return result;

  // Unpinned reads can tighten a limit, never release a receipt. Two matching
  // spend totals cannot prove which nonces the balance already includes.
  const reader = await chain.settlementBalances?.() ?? chain;
  const spend = () => Promise.all(budgets.map(b => reader.budgetUsed(id, b.index)));
  const before = await spend();
  const left = await balances(reader);
  const after = await spend();
  // A balance above the old metadata may be a top-up. Use the independently
  // published budget value, never infer new funding by adding unrelated reads.
  const fresh = left.some((value, i) => value > budgets[i]!.value) ? await chain.getBudgets(id) : undefined;
  return budgets.map((b, i) => {
    const spent = after[i]! > before[i]! ? after[i]! : before[i]!;
    const funded = fresh?.[b.index]?.value ?? b.value;
    const bound = funded - spent;
    const available = left[i]! < bound ? left[i]! : bound;
    return { left: available, credit: 0n, funded };
  });
}

export async function availableAtSettlement(
  chain: MarketplaceChainAdapter, ledger: BuyerLedger, epoch: number, id: string,
  budgets: readonly Budget[],
): Promise<{ funded: bigint; available: bigint; covered: bigint }[]> {
  const keys = budgets.map(b => `${id.toLowerCase()}:${b.index}`);
  for (let attempt = 0; attempt < 3; attempt++) {
    const snapshot = ledger.budgetSnapshot(epoch, keys);
    const result = await readBalances(chain, snapshot, id, budgets);
    if (!snapshot.current()) continue;
    return result.map(({ left, credit, funded }, i) => {
      const bound = budgets[i]!.value;
      const pending = snapshot.views[i]!.total - credit;
      const covered = (left < bound ? left : bound) - pending;
      return { covered, funded, available: left - pending };
    });
  }
  throw new Error('Buyer reservations changed during the budget read');
}
