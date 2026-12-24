// SPDX-License-Identifier: Apache-2.0
/**
 * What a budget has left for a call, against a model that knows what every call cost. Calls are sent, are answered or
 * never are, and land in any order, and budgets are topped up, also while a balance is read, from endpoints that may be
 * a few blocks behind and do not always answer:
 *   - the gateway never takes a budget to have more left than it has, in all or under its soft ceiling, whichever of the
 *     blocks it read for a call shows most of what others used;
 *   - but for one case: a live balance from an endpoint that is behind may lack what others used, by as much at most as this
 *     node's calls that landed since, or a top-up, come to. It never lacks this node's own calls;
 *   - it says so when all it could read was of a block where the budget had less value than the call was given for it;
 *   - once its endpoints are at the latest block, and nothing goes on beside the read, it finds what is left exactly, or
 *     says that the chain did not answer.
 */
import type { SettlementView } from '@origintrail-official/dkg-chain';
import { expect, it } from 'vitest';
import { CallBook, SOFT_CEILING_PERCENT, type HeldReceipt } from '../src/gateway-book.js';
import { Known, availableForCall } from '../src/gateway-settlement.js';
import { WAYS, readOnly, type Way } from './block.js';
import { randomOf } from './random.js';

interface Call { row: HeldReceipt; most: bigint; cost: bigint; landed: boolean; answered: boolean }
/** The chain at a block: each budget's value, the calls landed by then, and what calls this node knows nothing of used of each budget. */
interface Block { number: number; value: bigint; landed: readonly Call[]; others: bigint }

const sum = (values: bigint[]): bigint => values.reduce((total, value) => total + value, 0n);
const least = (...values: bigint[]): bigint => values.reduce((a, b) => (a < b ? a : b));
/** What a budget funded with so much has left under its soft ceiling. */
const underCeiling = (funded: bigint, left: bigint): bigint => (funded * SOFT_CEILING_PERCENT) / 100n - (funded - left);

/**
 * A node with calls on two budgets, at two sellers, and its chain read one `way`: what happens is up to the `seed`. Its
 * endpoints are up to so many blocks `behind`, or as many as the seed says.
 */
function world(way: Way, seed: number, behind?: number) {
  const random = randomOf(seed);
  const [lag, outages, others] = [behind ?? random(4), random(4) === 0, random(3) === 0];
  /** Whether others alone use the second budget. */
  const theirs = others && random(2) === 0;
  const book = new CallBook();
  const calls: Call[] = [];
  const nonces = [0, 0];
  const blocks: Block[] = [{ number: 0, value: 1_000_000n, landed: [], others: 0n }];
  const latest = () => blocks.at(-1)!;
  let still = false;
  /** The block an endpoint is at. */
  const some = () => blocks.at(-1 - (still ? 0 : random(Math.min(lag + 1, blocks.length))))!;
  /** The balances that the call that looks has read: what was left, or what was used, at which block. */
  let read: Array<{ what: 'left' | 'used'; at: Block }> = [];
  /** The least value the budget had by what the call was given and what it read. */
  let leastValue = 0n;
  /** The most that others had used at any block where the call read a balance. */
  const seen = () => read.reduce((most, { at }) => (at.others > most ? at.others : most), 0n);
  /** The calls that this node saw land by now, and by the time the call last asked the ledger. */
  const noticed = new Set<string>();
  let released: ReadonlySet<string> = noticed;

  const on = (index: number, of: readonly Call[] = calls) => of.filter(({ row }) => row.budgetIndex === index);
  const send = (budgetIndex: number) => {
    if (theirs && budgetIndex === 1) return;
    const [seller, most] = [random(2), 100 + random(900)];
    const row = {
      callId: `${calls.length}`, epoch: 1, subscriptionId: 'sub', budgetIndex, seller: `${seller}`, state: 'open',
      request: { nonce: `${nonces[seller]}`, maxValueWei: `${most}` },
    } as HeldReceipt;
    // Nonces between two of them may be in another of the chain's words.
    nonces[seller]! += 1 + random(2) * random(600);
    calls.push({ row, most: BigInt(most), cost: BigInt(1 + random(most)), landed: false, answered: false });
    book.record(row);
  };
  const answer = (call = calls[random(calls.length)]) => {
    if (!call || call.answered) return;
    call.answered = true;
    call.row = { ...call.row, state: 'held', receipt: { valueWei: `${call.cost}` } } as HeldReceipt;
    book.record(call.row);
  };
  const block = (changes: Partial<Block>) => blocks.push({ ...latest(), number: latest().number + 1, ...changes });
  const land = () => {
    for (const call of calls) call.landed ||= random(3) === 0;
    block({ landed: calls.filter(({ landed }) => landed), others: latest().others + BigInt(others ? random(500) : 0) });
  };
  const topUp = () => block({ value: latest().value + BigInt(random(random(2) ? 5_000 : 500)) });
  const notice = (row: HeldReceipt) => {
    noticed.add(row.callId);
    book.landed(row);
  };
  /** The gateway's job sees some of the calls that landed. */
  const look = () => { for (const { landed, row } of calls) if (landed && random(2)) notice(row); };

  /** The chain at a block, or at any that an endpoint is at, while a call is let in on a budget. Each read takes a while. */
  const view = (index: number, at?: Block): SettlementView => {
    // No other call is let in on that budget meanwhile.
    const meanwhile = () => { if (!still) [land, topUp, look, answer, () => send(1 - index)][random(15)]?.(); };
    const slow = async <T>(answerOf: (block: Block) => T): Promise<T> => {
      meanwhile();
      await Promise.resolve();
      const answered = answerOf(at ?? some());
      meanwhile();
      return answered;
    };
    const usedOf = (now: Block, budget: number) => now.others + sum(on(budget, now.landed).map(({ cost }) => cost));
    const balance = (what: 'left' | 'used', of: (now: Block, budget: number) => bigint) => (_id: string, budget: number) => slow((now) => {
      read.push({ what, at: now });
      return of(now, budget);
    });
    return {
      ...(at && { ancestry: {
        anchor: { number: at.number, hash: `${at.number}`, storage: '' },
        follows: ({ number }) => slow((now) => number <= now.number),
      } }),
      budgetLeft: balance('left', (now, budget) => now.value - usedOf(now, budget)),
      budgetUsed: balance('used', usedOf),
      nonceWord: (_id, seller, word) => slow((now) => {
        if (outages && random(2)) throw new Error('no answer');
        const used = now.landed.filter(({ row }) => BigInt(row.seller) === seller).map(({ row }) => BigInt(row.request.nonce));
        return used.filter((nonce) => nonce >> 8n === word).reduce((bits, nonce) => bits | (1n << (nonce & 255n)), 0n);
      }),
      verifyCanonical: async () => {},
    };
  };

  /** What it has: each of its calls counts at its most until it lands or its receipt comes, and others' at the most that was read. */
  const left = (index: number) =>
    latest().value - seen() - sum(on(index).map(({ landed, answered, cost, most }) => (landed || answered ? cost : most)));
  const readBudget = () => {
    const { value } = some();
    leastValue = least(leastValue, value);
    return { serviceId: 'service', serviceClass: 1, value, maxPricePerUnit: 100n };
  };

  return {
    random, outages,
    step: () => {
      for (let i = random(3); i > 0; i--) send(random(2));
      for (const happens of [answer, land, look, topUp]) if (random(3) === 0) happens();
    },
    standStill: () => { still = true; },
    /** A call that needs all but so much of a budget's value: what the gateway finds that is left, each time it looks for that call. */
    lookFor: (index: number, less: number) => {
      const { value } = some();
      const known = new Known(value);
      [read, leastValue] = [[], value];
      const chain = {
        ...view(index),
        getBudgets: async () => [readBudget(), readBudget()],
      };
      readOnly(chain, way, async () => view(index, way === 'live' ? undefined : some()));
      const ledger = {
        budgetSnapshot: (...of: Parameters<CallBook['snapshot']>) => {
          released = new Set(noticed);
          return book.snapshot(...of);
        },
        unlandedOf: book.unlandedOf.bind(book), landed: notice,
      };
      return async () => ({
        ...await availableForCall(chain, ledger, 1, 'sub', { index, value }, ({ available }) => available >= value - BigInt(less), known),
        value,
      });
    },
    left,
    /** The same under its soft ceiling. */
    leftUnderCeiling: (index: number) => underCeiling(latest().value, left(index)),
    /**
     * How much of what others used the balances read may lack. A live one does not say which block it is of. Where that is from
     * before calls that this node saw land, as much of what others used passes for those calls. And where a top-up came after
     * the budget's value was read, what is left shows so much less used.
     */
    lacking: (index: number) => (way !== 'live' ? 0n : least(seen(), ...read.map(({ what, at }) => {
      const since = on(index).filter((call) => released.has(call.row.callId) && !at.landed.includes(call));
      return seen() - at.others + sum(since.map(({ cost }) => cost)) + (what === 'left' && at.value > leastValue ? at.value - leastValue : 0n);
    }))),
    /** What the calls that landed and were never answered cost less than their most, and others did not use. */
    unexplained: (index: number) => {
      const less = sum(on(index).map(({ landed, answered, cost, most }) => (landed && !answered ? most - cost : 0n)));
      return less > seen() ? less - seen() : 0n;
    },
  };
}

it.each<[string, Way, number?]>([
  ...WAYS.map((way): [string, Way] => [way, way]), ['live, each time at the latest block', 'live', 0],
])('is never more than there is, and found exactly where the chain stands still and answers, read %s', async (_how, way, behind) => {
  for (let seed = 1; seed <= 200; seed++) {
    const { random, outages, step, standStill, lookFor, left, leftUnderCeiling, lacking, unexplained } = world(way, seed, behind);
    for (let i = 0; i < 20; i++) {
      step();
      const index = random(2);
      const look = lookFor(index, random(20_000));
      // It waits for other calls, and looks again.
      for (let looks = 0; looks <= random(3); looks++) {
        const { available, availableNow, funded, problem, value } = await look();
        const lacks = lacking(index);
        // At the latest block each time, a balance has all that others used, whatever goes on beside the read.
        if (behind === 0) expect(lacks, `seed ${seed}, call ${i}, look ${looks}, lacking`).toBe(0n);
        expect(available, `seed ${seed}, call ${i}, look ${looks}`).toBeLessThanOrEqual(left(index) + lacks);
        expect(underCeiling(funded, available), `seed ${seed}, call ${i}, look ${looks}, under the ceiling`).toBeLessThanOrEqual(leftUnderCeiling(index) + lacks);
        expect(availableNow(), `seed ${seed}, call ${i}, look ${looks}, by now`).toBeLessThanOrEqual(left(index) + lacks);
        if (problem === undefined) expect(funded, `seed ${seed}, call ${i}, look ${looks}, funded`).toBeGreaterThanOrEqual(value);
        step();
      }
    }
    standStill();
    for (const index of [0, 1]) {
      const { available, problem } = await lookFor(index, 0)();
      // A live read never shows what a call cost that was not answered: it goes on counting at its most.
      const exact = left(index) - (way === 'live' ? unexplained(index) : 0n);
      if (problem === undefined) expect(available, `seed ${seed}, budget ${index}`).toBe(exact);
      else expect([outages, available <= exact], `seed ${seed}, budget ${index}`).toEqual([true, true]);
    }
  }
}, 30_000);
