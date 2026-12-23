// SPDX-License-Identifier: Apache-2.0
import { SettlementChanged, readAtSettlement, type SettlementRead, type MarketplaceChainAdapter } from '@origintrail-official/dkg-chain';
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
type Observation = Budget & { view: LedgerSnapshot['views'][number] };
type Balance = Observation & { left: bigint; credit: bigint; funded: bigint };

async function readBalances(
  chain: MarketplaceChainAdapter, id: string, items: readonly Observation[],
): Promise<Balance[]> {
  if (items.every(item => !item.view.charges.length)) {
    const live = await Promise.all(items.map(async item =>
      ({ ...item, left: await chain.budgetLeft(id, item.index), credit: 0n, funded: item.value })));
    if (live.every(b => b.left <= b.value)) return live;
  }
  return readAtSettlement(chain, async ({ reader, evidence }: SettlementRead) => {
    if (evidence === 'live') {
      // Live balances may tighten a limit. They cannot prove receipt inclusion.
      const observed = await Promise.all(items.map(async item => {
        const before = await reader.budgetUsed(id, item.index);
        const left = await reader.budgetLeft(id, item.index);
        const after = await reader.budgetUsed(id, item.index);
        return { ...item, left, spent: after > before ? after : before };
      }));
      const fresh = observed.some(b => b.left > b.value) ? await chain.getBudgets(id) : undefined;
      return observed.map(({ spent, ...item }) => {
        const funded = fresh?.[item.index]?.value ?? item.value;
        const bound = funded - spent;
        return { ...item, left: item.left < bound ? item.left : bound, credit: 0n, funded };
      });
    }
    const observed = await Promise.all(items.map(async item => {
      const left = await reader.budgetLeft(id, item.index);
      const used = item.view.total || left > item.value ? await reader.budgetUsed(id, item.index) : undefined;
      return { ...item, left, used };
    }));
    const eligible = observed.flatMap(({ used, view }) => used === 0n
      ? [] : view.charges.filter(({ released }) => evidence === 'anchored' || released));
    const credit = new Map<number, bigint>();
    try {
      const landed = await usedCalls(reader, eligible.map(charge => charge.call));
      for (const { call, value } of eligible) if (landed.has(call.callId)) {
        credit.set(call.budgetIndex, (credit.get(call.budgetIndex) ?? 0n) + value);
      }
    } catch (error) {
      // A nonce outage keeps all holds. A changed anchor invalidates balances too.
      if (error instanceof SettlementChanged) throw error;
    }
    return observed.map(({ used, ...item }) => {
      const funded = used === undefined ? item.value : item.left + used;
      return { ...item, left: item.left < funded ? item.left : funded, funded, credit: credit.get(item.index) ?? 0n };
    });
  });
}

/** What a budget has left beside this node's calls on it, as of one read. */
export interface BudgetAtSettlement {
  index: number;
  funded: bigint;
  available: bigint;
  covered: bigint;
  /** `available` by the time it is asked: each call added or settled since the read counts at what it may cost by then. */
  availableNow(): bigint;
}

/** How often balances are read, at most, for a read during which no call was added or settled. */
const READS = 3;

/**
 * What each budget has left beside this node's calls on it. Read again when a call was added or settled meanwhile,
 * unless the read is `enough` as it is, or was the last of `READS`: it then stands, as of the calls it began with, each
 * settled since at the most it could cost.
 */
export async function availableAtSettlement(
  chain: MarketplaceChainAdapter, ledger: BuyerLedger, epoch: number, id: string,
  budgets: readonly Budget[], enough: (read: BudgetAtSettlement[]) => boolean = () => false,
): Promise<BudgetAtSettlement[]> {
  const keys = budgets.map(b => `${id.toLowerCase()}:${b.index}`);
  for (let reads = 1; ; reads++) {
    const snapshot = ledger.budgetSnapshot(epoch, keys);
    const items = budgets.map((budget, position) => ({ ...budget, view: snapshot.views[position]! }));
    const read = (await readBalances(chain, id, items)).map(({ index, value: bound, view, left, credit, funded }) => {
      const pending = view.total - credit;
      const covered = (left < bound ? left : bound) - pending;
      const available = left - pending;
      return { index, covered, funded, available, availableNow: () => available - view.since() };
    });
    if (snapshot.current() || reads === READS || enough(read)) return read;
  }
}
