// SPDX-License-Identifier: Apache-2.0
import {
  SettlementChanged, readAtSettlement,
  type MarketplaceChainAdapter, type SettlementAncestry, type SettlementRead, type SettlementSource,
} from '@origintrail-official/dkg-chain';
import type { BuyerLedger } from './buyer-ledger.js';
import { budgetOf, isKept, type BudgetCharge as Charge, type BudgetView, type FoundLanded, type HeldReceipt, type LandedAt } from './gateway-book.js';
import { WORDS_AT_ONCE, usedCalls, wordOf } from './nonce-words.js';

/** What balances are read from: a budget's value too, as it may have been topped up. */
export type BalanceSource = SettlementSource & Pick<MarketplaceChainAdapter, 'getBudgets'>;
/** What calls that landed are looked up on. */
type NonceSource = Pick<MarketplaceChainAdapter, 'nonceWord'>;
/** The ledger's calls not seen landed, for a look at which of them did. */
type Unlanded = Pick<BuyerLedger, 'unlandedOf' | 'landed'>;

/** Look which of an epoch's calls landed by now, or of those on one budget, by its key: they leave what its calls may still cost. */
export async function lookForLanded(chain: NonceSource, ledger: Unlanded, epoch: number, budget?: string): Promise<void> {
  const open = ledger.unlandedOf(epoch).filter(r => budget === undefined || budgetOf(r) === budget);
  const used = await usedCalls(chain, open);
  for (const r of open) if (used.has(r.callId)) ledger.landed(r);
}

/** What was found landed at the latest block kept that this view's chain has: used there, a nonce is used here. */
async function foundBefore(ancestry: SettlementAncestry, latest: LandedAt | undefined): Promise<LandedAt | undefined> {
  try {
    let kept = latest;
    while (kept && !(await ancestry.follows(kept.anchor))) kept = kept.earlier;
    return kept;
  } catch (error) {
    // Not known: every call is asked for. Not at a block that changed, where no read counts.
    if (error instanceof SettlementChanged) throw error;
    return undefined;
  }
}

type Budget = { index: number; value: bigint };
type Observation = Budget & { view: BudgetView };
/** What a budget used of what it was funded with, as read. `problem`: what kept the read from telling all that is left. */
type Reading = Observation & { used: bigint; funded: bigint; problem?: unknown };
/**
 * What the landed calls cost is used already, and the ledger still counts them: `credit` is what it counts them at, and
 * `paid` those of them whose answer it has not, which it will count at less once that comes. `twice`: another call may
 * be in both.
 */
type Balance = Reading & { credit: bigint; paid: readonly HeldReceipt[]; twice: boolean };

const sum = (charges: readonly Charge[]): bigint => charges.reduce((total, { value }) => total + value, 0n);
const largest = (...values: bigint[]): bigint => values.reduce((a, b) => (a > b ? a : b));
const smallest = (a: bigint, b: bigint): bigint => (a < b ? a : b);

/**
 * What is known of a budget while a call looks what it has left: the most it was funded with, and the most that was used
 * of it. Neither ever goes down, so a read that shows less of one is of an older block, and lacks what was used since.
 */
export class Known {
  used = 0n;

  /** @param funded the budget's value as it was listed */
  constructor(private funded: bigint) {}

  /** Add what a read shows: `true` when it is older than what was known. */
  add({ funded, used }: Pick<Reading, 'funded' | 'used'>): boolean {
    const older = funded < this.funded || used < this.used;
    this.funded = largest(this.funded, funded);
    this.used = largest(this.used, used);
    return older;
  }
}

/**
 * A budget's balance beside the ledger's calls on it, of which those that `isIn` are in it too. Read by a block's hash,
 * it shows that of each of them. Otherwise one that landed, and was not seen to, may count in both.
 */
function balanceOf({ used, ...item }: Reading, isIn: (charge: Charge) => boolean, byHash = false): Balance {
  const landed = item.view.charges.filter(isIn);
  // By their receipts. One without a receipt may have cost less than the ledger has it at.
  const cost = sum(landed.filter(({ call }) => isKept(call)));
  return {
    // That much is used at least: read otherwise than by hash, the balance may be of a block without them.
    ...item, used: largest(used, cost), credit: sum(landed), paid: landed.map(({ call }) => call).filter(call => !isKept(call)),
    // Not where those that landed used it all.
    twice: !byHash && used > cost && item.view.charges.some(c => !c.released && !isIn(c)),
  };
}

/**
 * The balances, and the calls found landed once they are worth keeping: where they are in more nonce words than are
 * read at once. A read then asks for no more words of landed calls than that, however many landed before.
 */
async function readBalances(
  chain: BalanceSource, id: string, items: readonly Observation[], latest: LandedAt | undefined,
): Promise<{ balances: Balance[]; landed?: FoundLanded }> {
  /** What a budget is listed with, asked for again where more than that was read of one: it was topped up since. */
  const listedNow = async (read: ReadonlyArray<Budget & { left: bigint; used: bigint }>): Promise<(budget: Budget) => bigint> => {
    const fresh = read.some(({ left, used, value }) => left + used > value) ? await chain.getBudgets(id) : undefined;
    return ({ index, value }) => fresh?.[index]?.value ?? value;
  };
  return readAtSettlement(chain, async ({ reader, evidence }: SettlementRead) => {
    if (evidence === 'live') {
      const observed = await Promise.all(items.map(async item => {
        const before = await reader.budgetUsed(id, item.index);
        const left = await reader.budgetLeft(id, item.index);
        const after = await reader.budgetUsed(id, item.index);
        return { ...item, left, used: largest(before, after) };
      }));
      const listed = await listedNow(observed);
      const seen = ({ released }: Charge) => released;
      return { balances: observed.map(({ left, used, ...item }) => {
        const funded = listed(item);
        return balanceOf({
          ...item, funded,
          // Each read may be from before the calls landed that were seen to: at least what the ledger has them at is used.
          used: largest(used, funded - left, sum(item.view.charges.filter(seen))),
          problem: left + used === funded ? undefined : 'its live reads do not add up',
        }, seen);
      }) };
    }
    const [read, before] = await Promise.all([
      Promise.all(items.map(async item => {
        const [left, used] = await Promise.all([reader.budgetLeft(id, item.index), reader.budgetUsed(id, item.index)]);
        return { ...item, left, used };
      })),
      reader.ancestry && foundBefore(reader.ancestry, latest),
    ]);
    // By hash, the two add up to what it was funded with by that block: it may have been topped up since its value was read.
    // By number, they may be of two blocks, from two nodes behind an endpoint's address: more than it is listed with is no
    // funding then.
    const listed = evidence === 'anchored' ? undefined : await listedNow(read);
    const observed = read.map(({ left, ...item }) => {
      const both = left + item.used;
      const funded = listed ? smallest(both, listed(item)) : both;
      return { ...item, funded, problem: funded < both ? 'its reads by number do not add up' : undefined };
    });
    // Read by number, a nonce is no proof that a call landed which was not seen to.
    const mayCount = ({ released }: Charge) => evidence === 'anchored' || released;
    const uncertain = observed.flatMap(({ used, view }) => used === 0n ? [] : view.charges.filter(mayCount))
      .map(({ call }) => call).filter(call => !before?.calls.has(call.callId));
    let found = new Set<string>();
    let problem: unknown;
    try {
      found = await usedCalls(reader, uncertain);
    } catch (error) {
      // The calls asked for keep their holds. If a read found that the block changed, the balances do not count either:
      // `readAtSettlement` then reads again, or ends with that.
      problem = error;
    }
    const isIn = (c: Charge) => mayCount(c) && Boolean(found.has(c.call.callId) || before?.calls.has(c.call.callId));
    const balances = observed.map(item => balanceOf({ ...item, problem: problem ?? item.problem }, isIn, evidence === 'anchored'));
    const words = new Set(uncertain.filter(call => found.has(call.callId)).map(wordOf));
    if (!reader.ancestry || words.size <= WORDS_AT_ONCE) return { balances };
    return { balances, landed: { anchor: reader.ancestry.anchor, calls: found, before } };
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
  /**
   * What else it may be less for, if anything: the chain did not answer all it was asked, or its answers are of different
   * blocks, or of an older one than what was known before.
   */
  problem?: unknown;
  /** Whether no call of the budget was added, settled or seen to land since. */
  current(): boolean;
  /**
   * `available` by the time it is asked: each call added or settled since the read counts at what it may cost by then, and
   * one the balance has already, as its receipt landed before its answer came, at what the chain took for it.
   */
  availableNow(): bigint;
}

/** How often balances are read, at most, for a read that is not older than what is known, and during which no call was added, settled or seen to land. */
const READS = 3;

/**
 * What each budget has left beside this node's calls on it. Read again when a call was added or settled meanwhile, or the
 * read is older than what is `known`, unless it is `enough` as it is, or was the last of `READS`: it then stands,
 * `available` as of the calls it began with, each settled since at the most it could cost, and less all that is known to
 * be used.
 */
export async function availableAtSettlement(
  chain: BalanceSource, ledger: Pick<BuyerLedger, 'budgetSnapshot'>, epoch: number, id: string,
  budgets: readonly Budget[], enough: (read: BudgetAtSettlement[]) => boolean = () => false,
  known: readonly Known[] = budgets.map(({ value }) => new Known(value)),
): Promise<BudgetAtSettlement[]> {
  const keys = budgets.map(b => `${id.toLowerCase()}:${b.index}`);
  for (let reads = 1; ; reads++) {
    const snapshot = ledger.budgetSnapshot(epoch, keys);
    const items = budgets.map((budget, position) => ({ ...budget, view: snapshot.views[position]! }));
    const { balances, landed } = await readBalances(chain, id, items, snapshot.landed);
    // Kept only now: the read's block was confirmed after its last one.
    if (landed) snapshot.keepLanded(landed);
    const older = balances.map((balance, position) => known[position]!.add(balance));
    const read = balances.map(({ index, value: bound, view, credit, paid, funded, twice, problem }, position) => {
      const left = funded - known[position]!.used;
      const pending = view.total - credit;
      const covered = smallest(left, bound) - pending - view.since(paid);
      const available = left - pending;
      return {
        index, covered, funded, available, twice, problem: problem ?? (older[position] ? 'the balance is older than one read before' : undefined),
        current: snapshot.current, availableNow: () => available - view.since(paid),
      };
    });
    if ((snapshot.current() && !older.includes(true)) || reads === READS || enough(read)) return read;
  }
}

/**
 * What a budget has left for a call that needs `enough` of it. Where a call may count twice, the gateway looks which of
 * the budget's calls landed before that has another call refused, or wait, and reads again if that changed anything.
 * A look that fails is the read's `problem`. What is `known` of the budget counts in every read, and each adds to it.
 */
export async function availableForCall(
  chain: BalanceSource & NonceSource, ledger: Pick<BuyerLedger, 'budgetSnapshot'> & Unlanded, epoch: number, id: string,
  budget: Budget, enough: (read: BudgetAtSettlement) => boolean, known: Known,
): Promise<BudgetAtSettlement> {
  for (let looks = 0; ; looks++) {
    const read = (await availableAtSettlement(chain, ledger, epoch, id, [budget], ([only]) => enough(only!), [known]))[0]!;
    if (enough(read) || !read.twice || looks === READS) return read;
    try {
      await lookForLanded(chain, ledger, epoch, `${id.toLowerCase()}:${budget.index}`);
    } catch (problem) {
      return { ...read, problem };
    }
    if (read.current()) return read;
  }
}
