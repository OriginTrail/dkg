// SPDX-License-Identifier: Apache-2.0
import {
  SettlementChanged, readAtSettlement, type SettlementRead, type SettlementView, type MarketplaceChainAdapter,
} from '@origintrail-official/dkg-chain';
import type { BuyerLedger } from './buyer-ledger.js';
import { isKept, type FoundLanded, type HeldReceipt, type LandedAt } from './gateway-book.js';

/** How many nonce words a scan reads at once. */
const WORDS_AT_ONCE = 4;
/** What a call's nonce is looked up by: a buyer's call, or a seller's. */
type NoncedCall = Pick<HeldReceipt, 'callId' | 'subscriptionId' | 'seller'> & { request: Pick<HeldReceipt['request'], 'nonce'> };
/** The nonce word a call's nonce is in. */
const wordOf = (r: NoncedCall): string => `${r.subscriptionId}:${r.seller}:${BigInt(r.request.nonce) >> 8n}`;

/** Deduplicate by seller and word, with at most `WORDS_AT_ONCE` reads in flight per scan. */
export async function usedCalls(
  reader: Pick<MarketplaceChainAdapter, 'nonceWord'>,
  receipts: readonly NoncedCall[],
): Promise<Set<string>> {
  const used = new Set<string>();
  const grouped = new Map<string, NoncedCall[]>();
  for (const r of receipts) {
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

/** What was found landed at the latest block kept that this view's chain has: used there, a nonce is used here. */
async function foundBefore(reader: SettlementView, latest: LandedAt | undefined): Promise<LandedAt | undefined> {
  try {
    let kept = latest;
    while (kept && !(await reader.follows?.(kept.anchor))) kept = kept.earlier;
    return kept;
  } catch (error) {
    // Not known: every call is asked for. A changed anchor invalidates the read.
    if (error instanceof SettlementChanged) throw error;
    return undefined;
  }
}

type Budget = { index: number; value: bigint };
type LedgerSnapshot = ReturnType<BuyerLedger['budgetSnapshot']>;
type Observation = Budget & { view: LedgerSnapshot['views'][number] };
/**
 * `left` is less what the landed calls cost already, and the ledger still counts them: `credit` is what it counts them
 * at, and `paid` those of them whose answer it has not, which it will count at less once that comes.
 */
type Balance = Observation & { left: bigint; credit: bigint; paid: readonly HeldReceipt[]; funded: bigint };

/**
 * The balances, and the calls found landed once they are worth keeping: where they are in more nonce words than are
 * read at once. A read then asks for no more words of landed calls than that, however many landed before.
 */
async function readBalances(
  chain: MarketplaceChainAdapter, id: string, items: readonly Observation[], latest: LandedAt | undefined,
): Promise<{ balances: Balance[]; landed?: FoundLanded }> {
  if (items.every(item => !item.view.charges.length)) {
    const live = await Promise.all(items.map(async item =>
      ({ ...item, left: await chain.budgetLeft(id, item.index), credit: 0n, paid: [], funded: item.value })));
    if (live.every(b => b.left <= b.value)) return { balances: live };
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
      return { balances: observed.map(({ spent, ...item }) => {
        const funded = fresh?.[item.index]?.value ?? item.value;
        const bound = funded - spent;
        return { ...item, left: item.left < bound ? item.left : bound, credit: 0n, paid: [], funded };
      }) };
    }
    const [observed, before] = await Promise.all([
      Promise.all(items.map(async item => {
        const left = await reader.budgetLeft(id, item.index);
        const used = item.view.total || left > item.value ? await reader.budgetUsed(id, item.index) : undefined;
        return { ...item, left, used };
      })),
      foundBefore(reader, latest),
    ]);
    const eligible = observed.flatMap(({ used, view }) => used === 0n
      ? [] : view.charges.filter(({ released }) => evidence === 'anchored' || released));
    const uncertain = eligible.map(charge => charge.call).filter(call => !before?.calls.has(call.callId));
    let found = new Set<string>();
    try {
      found = await usedCalls(reader, uncertain);
    } catch (error) {
      // A nonce outage keeps the holds of the calls asked for. A changed anchor invalidates balances too.
      if (error instanceof SettlementChanged) throw error;
    }
    const landed = eligible.filter(({ call }) => found.has(call.callId) || before?.calls.has(call.callId));
    const balances = observed.map(({ used, ...item }) => {
      const funded = used === undefined ? item.value : item.left + used;
      const own = landed.filter(({ call }) => call.budgetIndex === item.index);
      return {
        ...item, left: item.left < funded ? item.left : funded, funded,
        credit: own.reduce((sum, { value }) => sum + value, 0n), paid: own.map(({ call }) => call).filter(call => !isKept(call)),
      };
    });
    const words = new Set(uncertain.filter(call => found.has(call.callId)).map(wordOf));
    if (!reader.anchor || words.size <= WORDS_AT_ONCE) return { balances };
    return { balances, landed: { anchor: reader.anchor, calls: found, before } };
  });
}

/** What a budget has left beside this node's calls on it, as of one read. */
export interface BudgetAtSettlement {
  index: number;
  funded: bigint;
  available: bigint;
  /** What the catalog shows: as `availableNow` is once the read has come, within the budget's value as it was given. */
  covered: bigint;
  /**
   * `available` by the time it is asked: each call added or settled since the read counts at what it may cost by then, and
   * one the balance has already, as its receipt landed before its answer came, at what the chain took for it.
   */
  availableNow(): bigint;
}

/** How often balances are read, at most, for a read during which no call was added or settled. */
const READS = 3;

/**
 * What each budget has left beside this node's calls on it. Read again when a call was added or settled meanwhile,
 * unless the read is `enough` as it is, or was the last of `READS`: it then stands, `available` as of the calls it began
 * with, each settled since at the most it could cost.
 */
export async function availableAtSettlement(
  chain: MarketplaceChainAdapter, ledger: BuyerLedger, epoch: number, id: string,
  budgets: readonly Budget[], enough: (read: BudgetAtSettlement[]) => boolean = () => false,
): Promise<BudgetAtSettlement[]> {
  const keys = budgets.map(b => `${id.toLowerCase()}:${b.index}`);
  for (let reads = 1; ; reads++) {
    const snapshot = ledger.budgetSnapshot(epoch, keys);
    const items = budgets.map((budget, position) => ({ ...budget, view: snapshot.views[position]! }));
    // Kept only now: the read's block was confirmed after its last one.
    const { balances, landed } = await readBalances(chain, id, items, snapshot.landed);
    if (landed) snapshot.keepLanded(landed);
    const read = balances.map(({ index, value: bound, view, left, credit, paid, funded }) => {
      const pending = view.total - credit;
      const covered = (left < bound ? left : bound) - pending - view.since(paid);
      const available = left - pending;
      return { index, covered, funded, available, availableNow: () => available - view.since(paid) };
    });
    if (snapshot.current() || reads === READS || enough(read)) return read;
  }
}
