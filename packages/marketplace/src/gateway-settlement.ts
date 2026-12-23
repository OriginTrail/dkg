// SPDX-License-Identifier: Apache-2.0
import {
  SettlementChanged, readAtSettlement, type SettlementRead, type SettlementView, type MarketplaceChainAdapter,
} from '@origintrail-official/dkg-chain';
import type { BuyerLedger } from './buyer-ledger.js';
import { budgetOf, isKept, type FoundLanded, type HeldReceipt, type LandedAt } from './gateway-book.js';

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

/** Look which of an epoch's calls landed by now, or of those on one budget, by its key: they leave what its calls may still cost. */
export async function lookForLanded(chain: MarketplaceChainAdapter, ledger: BuyerLedger, epoch: number, budget?: string): Promise<void> {
  const open = ledger.unlandedOf(epoch).filter(r => budget === undefined || budgetOf(r) === budget);
  const used = await usedCalls(chain, open);
  for (const r of open) if (used.has(r.callId)) ledger.landed(r);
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
type Charge = Observation['view']['charges'][number];
/** What a budget used of what it was funded with, as read. `problem`: what kept the read from telling all that is left. */
type Reading = Observation & { used: bigint; funded: bigint; problem?: unknown };
/**
 * `left` is less what the landed calls cost already, and the ledger still counts them: `credit` is what it counts them
 * at, and `paid` those of them whose answer it has not, which it will count at less once that comes. `twice`: another
 * call may be in both.
 */
type Balance = Omit<Reading, 'used'> & { left: bigint; credit: bigint; paid: readonly HeldReceipt[]; twice: boolean };

const sum = (charges: readonly Charge[]): bigint => charges.reduce((total, { value }) => total + value, 0n);
const largest = (...values: bigint[]): bigint => values.reduce((a, b) => (a > b ? a : b));

/**
 * A budget's balance beside the ledger's calls on it, of which those that `isIn` are in it too. Read by a block's hash,
 * it shows that of each of them. Otherwise one that landed, and was not seen to, may count in both.
 */
function balanceOf({ used, ...item }: Reading, isIn: (charge: Charge) => boolean, byHash = false): Balance {
  const landed = item.view.charges.filter(isIn);
  return {
    ...item, left: item.funded - used, credit: sum(landed), paid: landed.map(({ call }) => call).filter(call => !isKept(call)),
    // Not where those that landed used it all, by their receipts. One without a receipt may have cost less than the ledger has it at.
    twice: !byHash && used > sum(landed.filter(({ call }) => isKept(call))) && item.view.charges.some(c => !c.released && !isIn(c)),
  };
}

/**
 * The balances, and the calls found landed once they are worth keeping: where they are in more nonce words than are
 * read at once. A read then asks for no more words of landed calls than that, however many landed before.
 */
async function readBalances(
  chain: MarketplaceChainAdapter, id: string, items: readonly Observation[], latest: LandedAt | undefined,
): Promise<{ balances: Balance[]; landed?: FoundLanded }> {
  if (items.every(item => !item.view.charges.length)) {
    const live = await Promise.all(items.map(async item =>
      ({ ...item, left: await chain.budgetLeft(id, item.index), credit: 0n, paid: [], funded: item.value, twice: false })));
    if (live.every(b => b.left <= b.value)) return { balances: live };
  }
  return readAtSettlement(chain, async ({ reader, evidence }: SettlementRead) => {
    if (evidence === 'live') {
      const observed = await Promise.all(items.map(async item => {
        const before = await reader.budgetUsed(id, item.index);
        const left = await reader.budgetLeft(id, item.index);
        const after = await reader.budgetUsed(id, item.index);
        return { ...item, left, used: largest(before, after) };
      }));
      // More than the budget had when it was read: it was topped up since.
      const fresh = observed.some(({ left, used, value }) => left + used > value) ? await chain.getBudgets(id) : undefined;
      const seen = ({ released }: Charge) => released;
      return { balances: observed.map(({ left, used, ...item }) => {
        const funded = fresh?.[item.index]?.value ?? item.value;
        return balanceOf({
          ...item, funded,
          // Each read may be from before the calls landed that were seen to: at least what the ledger has them at is used.
          used: largest(used, funded - left, sum(item.view.charges.filter(seen))),
          problem: left + used === funded ? undefined : 'its live reads do not add up',
        }, seen);
      }) };
    }
    const [observed, before] = await Promise.all([
      Promise.all(items.map(async item => {
        const left = await reader.budgetLeft(id, item.index);
        const used = item.view.total || left > item.value ? await reader.budgetUsed(id, item.index) : item.value - left;
        return { ...item, used, funded: left + used };
      })),
      foundBefore(reader, latest),
    ]);
    // Read by number, a nonce is no proof that a call landed which was not seen to.
    const mayCount = ({ released }: Charge) => evidence === 'anchored' || released;
    const uncertain = observed.flatMap(({ used, view }) => used === 0n ? [] : view.charges.filter(mayCount))
      .map(({ call }) => call).filter(call => !before?.calls.has(call.callId));
    let found = new Set<string>();
    let problem: unknown;
    try {
      found = await usedCalls(reader, uncertain);
    } catch (error) {
      // A nonce outage keeps the holds of the calls asked for. A changed anchor invalidates balances too.
      if (error instanceof SettlementChanged) throw error;
      problem = error;
    }
    const isIn = (c: Charge) => mayCount(c) && Boolean(found.has(c.call.callId) || before?.calls.has(c.call.callId));
    const balances = observed.map(item => balanceOf({ ...item, problem }, isIn, evidence === 'anchored'));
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
  /** Whether it may be less than there is, as a call that landed, and was not seen to, counts twice where the read could not tell. */
  twice: boolean;
  /** What else it may be less for, if anything: the chain did not answer all it was asked, or its live answers are of different blocks. */
  problem?: unknown;
  /** Whether no call of the budget was added, settled or seen to land since. */
  current(): boolean;
  /**
   * `available` by the time it is asked: each call added or settled since the read counts at what it may cost by then, and
   * one the balance has already, as its receipt landed before its answer came, at what the chain took for it.
   */
  availableNow(): bigint;
}

/** How often balances are read, at most, for a read during which no call was added, settled or seen to land. */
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
    const read = balances.map(({ index, value: bound, view, left, credit, paid, funded, twice, problem }) => {
      const pending = view.total - credit;
      const covered = (left < bound ? left : bound) - pending - view.since(paid);
      const available = left - pending;
      return { index, covered, funded, available, twice, problem, current: snapshot.current, availableNow: () => available - view.since(paid) };
    });
    if (snapshot.current() || reads === READS || enough(read)) return read;
  }
}

/**
 * What a budget has left for a call that needs `enough` of it. Where a call may count twice, the gateway looks which of
 * the budget's calls landed before that has another call refused, or wait, and reads again if that changed anything.
 * A look that fails is the read's `problem`.
 */
export async function availableForCall(
  chain: MarketplaceChainAdapter, ledger: BuyerLedger, epoch: number, id: string,
  budget: Budget, enough: (read: BudgetAtSettlement) => boolean,
): Promise<BudgetAtSettlement> {
  for (let looks = 0; ; looks++) {
    const read = (await availableAtSettlement(chain, ledger, epoch, id, [budget], ([only]) => enough(only!)))[0]!;
    if (enough(read) || !read.twice || looks === READS) return read;
    try {
      await lookForLanded(chain, ledger, epoch, `${id.toLowerCase()}:${budget.index}`);
    } catch (problem) {
      return { ...read, problem };
    }
    if (read.current()) return read;
  }
}
