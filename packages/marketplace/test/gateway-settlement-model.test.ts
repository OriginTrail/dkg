// SPDX-License-Identifier: Apache-2.0
/**
 * What a budget has left for a call, against a model that knows what every call cost. Calls are sent, are answered or
 * never are, and land in any order, and budgets are topped up, also while a balance is read, from endpoints that may be
 * a few blocks behind and do not always answer. A look at the newest block may fail, also once the balance was read, and
 * is then followed by one some way back:
 *   - the gateway never takes a budget to have more left than it has, in all or under its soft ceiling, whichever of the
 *     blocks it read for a call shows most of what others used, whatever became of that look. Nor does a read tell more
 *     that is asked again once calls were sent, answered or landed since;
 *   - it says so when all it could read was of a block where the budget had less value than the call was given for it;
 *   - once its endpoints are at the latest block, and nothing goes on beside the read or did lately, it finds what is left
 *     exactly, or says that the chain did not answer.
 *
 * By number, the answers of one look may also be of two nodes behind one address, one of which lacks what the last blocks
 * brought. Each call then counts until the gateway saw it land, whatever its nonce says, beside the most that one of the two
 * said was used. No more is asked for there: a call seen to land may be missing in that, and nothing tells.
 */
import { ChainRpcTransportError, SettlementChanged, SettlementUnreadable, type SettlementLook, type SettlementView } from '@origintrail-official/dkg-chain';
import { expect, it } from 'vitest';
import { CallBook, SOFT_CEILING_PERCENT, type HeldReceipt } from '../src/gateway-book.js';
import { Known, availableForCall } from '../src/gateway-settlement.js';
import { WAYS, readOnly, type Way } from './block.js';
import { randomOf } from './random.js';

interface Call { row: HeldReceipt; most: bigint; cost: bigint; landed: boolean; answered: boolean }
/** The chain at a block: each budget's value, the calls landed by then, and what calls this node knows nothing of used of each budget. */
interface Block { number: number; value: bigint; landed: readonly Call[]; others: bigint }

const sum = (values: bigint[]): bigint => values.reduce((total, value) => total + value, 0n);
/** What a budget funded with so much has left under its soft ceiling. */
const underCeiling = (funded: bigint, left: bigint): bigint => (funded * SOFT_CEILING_PERCENT) / 100n - (funded - left);

/** How far before an endpoint's newest block the looks after the first are: further than one is behind here. */
const BLOCKS_BACK = 5;

const FROM_TWO = 'by number, from two nodes';

/** A node with calls on two budgets, at two sellers, and its chain read one way: what happens is up to the `seed`. */
function world(how: Way | typeof FROM_TWO, seed: number) {
  const two = how === FROM_TWO;
  const way = two ? 'by number' : how;
  const random = randomOf(seed);
  const [lag, outages, others, unsteady] = [random(4), random(4) === 0, random(3) === 0, random(2) === 0];
  /** Whether others alone use the second budget. */
  const theirs = others && random(2) === 0;
  const book = new CallBook();
  const calls: Call[] = [];
  const nonces = [0, 0];
  const blocks: Block[] = [{ number: 0, value: 1_000_000n, landed: [], others: 0n }];
  const latest = () => blocks.at(-1)!;
  let still = false;
  /** The block an endpoint is at, or one some way back from there. */
  const some = (back = 0) => blocks[Math.max(0, latest().number - (still ? 0 : random(Math.min(lag + 1, blocks.length))) - back)]!;
  /** The block at a height as the node that answers has it. */
  const answering = (at: Block) => (two && !still && random(2) ? { ...blocks[Math.max(0, at.number - random(lag + 1))]!, number: at.number } : at);
  /** The blocks of the balances that the call that looks has read, the last one's at the end. From two nodes, those of what was used. */
  let read: Block[] = [];
  /** How often a look was told that the nonce of a call is used that the gateway did not see land, and that its balance lacks. */
  let apart = 0;
  /** The most that others had used at any of them. */
  const seen = () => read.reduce((most, at) => (at.others > most ? at.others : most), 0n);

  const on = (index: number, of: readonly Call[] = calls) => of.filter(({ row }) => row.budgetIndex === index);
  /** Whether the gateway saw a call land, which did. */
  const seenToLand = ({ landed, row }: Call) => landed && !book.unlandedOf(1).some(({ callId }) => callId === row.callId);
  const usedOf = (now: Block, budget: number) => now.others + sum(on(budget, now.landed).map(({ cost }) => cost));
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
  /** The gateway's job sees some of the calls that landed. */
  const look = () => { for (const { landed, row } of calls) if (landed && random(2)) book.landed(row); };

  /** The chain at a block, or at any that an endpoint is at, while a call is let in on a budget. Each read takes a while. */
  const view = (index: number, at?: Block): SettlementView => {
    // No other call is let in on that budget meanwhile.
    const meanwhile = () => { if (!still) [land, topUp, look, answer, () => send(1 - index)][random(15)]?.(); };
    const slow = async <T>(answerOf: (block: Block) => T): Promise<T> => {
      meanwhile();
      await Promise.resolve();
      const answered = answerOf(at ? answering(at) : some());
      meanwhile();
      return answered;
    };
    const balance = (of: (now: Block, budget: number) => bigint, tells = true) => (_id: string, budget: number) => slow((now) => {
      if (tells) read.push(now);
      return of(now, budget);
    });
    return {
      ...(at && { ancestry: {
        anchor: { number: at.number, hash: `${at.number}`, storage: '' },
        follows: ({ number }) => slow((now) => number <= now.number),
      } }),
      budgetLeft: balance((now, budget) => now.value - usedOf(now, budget), !two),
      budgetUsed: balance(usedOf),
      nonceWord: (_id, seller, word) => slow((now) => {
        if (outages && random(2)) throw new Error('no answer');
        const used = now.landed.filter(({ row }) => BigInt(row.seller) === seller && BigInt(row.request.nonce) >> 8n === word);
        if (at && on(index, used).some((call) => !read.at(-1)!.landed.includes(call) && !seenToLand(call))) apart++;
        return used.reduce((bits, { row }) => bits | (1n << (BigInt(row.request.nonce) & 255n)), 0n);
      }),
      verifyCanonical: async () => {},
    };
  };

  const failures = [new SettlementChanged('another block by now'), new ChainRpcTransportError('RPC_TIMEOUT', 'no answer')];
  /** A look at the budgets. One at the newest block may fail as it is opened, with half of a balance, as its nonces are read, or at the end. */
  const lookAt = (index: number, look: SettlementLook): SettlementView => {
    if (look !== 'newest') return view(index, some(BLOCKS_BACK));
    const [opened, failing] = [view(index, some()), async () => { throw failures[random(2)]!; }];
    switch (unsteady ? random(8) : undefined) {
      case 0: throw new SettlementUnreadable('all are behind that block', 'behind');
      case 1: return { ...opened, verifyCanonical: failing };
      case 2: return { ...opened, nonceWord: async () => { throw failures[0]!; }, verifyCanonical: failing };
      case 3: return { ...opened, budgetLeft: failing };
      case 4: return { ...opened, budgetUsed: failing };
      default: return opened;
    }
  };

  /** What it has: each of its calls counts at its most until it lands or its receipt comes, and others' at the most that was read. */
  const left = (index: number) =>
    latest().value - seen() - sum(on(index).map(({ landed, answered, cost, most }) => (landed || answered ? cost : most)));
  /** What two nodes can tell of that: the most that one said was used, and beside it each of its calls that the gateway did not see land. */
  const leftByTwo = (index: number) => {
    const used = read.map((at) => usedOf(at, index)).reduce((a, b) => (a > b ? a : b), 0n);
    return latest().value - used - sum(on(index).filter((call) => !seenToLand(call)).map(({ answered, cost, most }) => (answered ? cost : most)));
  };
  const most = two ? leftByTwo : left;

  return {
    random, outages,
    step: () => {
      for (let i = random(3); i > 0; i--) send(random(2));
      for (const happens of [answer, land, look, topUp]) if (random(3) === 0) happens();
    },
    standStill: () => {
      still = true;
      for (let i = 0; i < BLOCKS_BACK; i++) block({});
    },
    /** A call that needs all but so much of a budget's value: what the gateway finds that is left, each time it looks for that call. */
    lookFor: (index: number, less: number) => {
      const { value } = some();
      const known = new Known(value);
      read = [];
      const listed = () => ({ serviceId: 'service', serviceClass: 1, value: some().value, maxPricePerUnit: 100n });
      const chain = {
        settlementSnapshot: async () => { throw new Error('replaced below'); },
        nonceWord: view(index).nonceWord, getBudgets: async () => [listed(), listed()],
      };
      readOnly(chain, way, async (look) => lookAt(index, look));
      const ledger = { budgetSnapshot: book.snapshot.bind(book), unlandedOf: book.unlandedOf.bind(book), landed: book.landed.bind(book) };
      return async () => ({
        ...await availableForCall(chain, ledger, 1, 'sub', { index, value }, ({ available }) => available >= value - BigInt(less), known),
        value,
      });
    },
    left,
    /** The most that may be found of it. */
    most,
    /** The same under its soft ceiling. */
    mostUnderCeiling: (index: number) => underCeiling(latest().value, most(index)),
    apart: () => apart,
    /** Whether the balance read last lacks what others used by one read before it. */
    lacked: () => read.length > 0 && read.at(-1)!.others < seen(),
  };
}

it.each([...WAYS, FROM_TWO] as const)('is never more than there is, and found exactly where the chain stands still and answers, read %s', async (way) => {
  let [lacking, disagreeing] = [0, 0];
  for (let seed = 1; seed <= 200; seed++) {
    const { random, outages, step, standStill, lookFor, left, most, mostUnderCeiling, lacked, apart } = world(way, seed);
    for (let i = 0; i < 20; i++) {
      step();
      const index = random(2);
      const look = lookFor(index, random(20_000));
      // It waits for other calls, and looks again.
      for (let looks = 0; looks <= random(3); looks++) {
        const { available, availableNow, funded, problem, value } = await look();
        if (lacked()) lacking++;
        expect(available, `seed ${seed}, call ${i}, look ${looks}`).toBeLessThanOrEqual(most(index));
        expect(underCeiling(funded, available), `seed ${seed}, call ${i}, look ${looks}, under the ceiling`).toBeLessThanOrEqual(mostUnderCeiling(index));
        expect(availableNow(), `seed ${seed}, call ${i}, look ${looks}, by now`).toBeLessThanOrEqual(most(index));
        // By number also of a look that lacks some of it: the ceiling is of all that the budget is known to have.
        if (problem === undefined || way !== 'by hash') expect(funded, `seed ${seed}, call ${i}, look ${looks}, funded`).toBeGreaterThanOrEqual(value);
        step();
        expect(availableNow(), `seed ${seed}, call ${i}, look ${looks}, by now, once more happened`).toBeLessThanOrEqual(most(index));
      }
    }
    disagreeing += apart();
    standStill();
    for (const index of [0, 1]) {
      const { available, problem } = await lookFor(index, 0)();
      if (problem === undefined) expect(available, `seed ${seed}, budget ${index}`).toBe(left(index));
      else expect([outages, available <= left(index)], `seed ${seed}, budget ${index}`).toEqual([true, true]);
    }
  }
  // As often as that, the call was let in by a balance that lacks what others had used by one it read before.
  expect(lacking).toBeGreaterThan(20);
  // And the two nodes disagreed as often on a call that the gateway did not see land.
  if (way === FROM_TWO) expect(disagreeing).toBeGreaterThan(10);
  else expect(disagreeing).toBe(0);
}, 30_000);
