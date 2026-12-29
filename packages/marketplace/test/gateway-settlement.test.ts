import { ChainRpcTransportError, SettlementChanged, SettlementForked, SettlementUnreadable, type SettlementView } from '@origintrail-official/dkg-chain';
import { describe, expect, it, vi } from 'vitest';
import { availableAtSettlement, type BalanceSource } from '../src/gateway-settlement.js';
import { CallBook, type HeldReceipt } from '../src/gateway-book.js';
import { WAYS, readOnly } from './block.js';

const receipts = [0, 1, 256, 512, 768, 1024].map(nonce => ({
  subscriptionId: 'sub', seller: '1', callId: String(nonce), request: { nonce: String(nonce) },
} as HeldReceipt));

it('snapshots a single budget without walking the epoch and invalidates on equal replacements', () => {
  const book = new CallBook();
  const rows = receipts.map((r, i) => ({
    ...r, epoch: 1, budgetIndex: i, request: { ...r.request, maxValueWei: '90' },
  }));
  rows.forEach(row => book.record(row));
  const scan = vi.spyOn(book, 'callsOf');
  const first = book.snapshot(1, ['sub:2']);
  expect(scan).not.toHaveBeenCalled();
  expect(first.views[0]!.charges).toEqual([{ call: rows[2], released: false, value: 90n }]);
  book.record({ ...rows[2]! });
  expect(first.current()).toBe(false);
  expect(book.callsOf(1)).toEqual(rows);
  book.landed(rows[2]!);
  expect(book.snapshot(1, ['sub:2']).views[0]!.charges[0]?.released).toBe(true);
  book.drop(1, 'sub');
  expect(book.snapshot(1, ['sub:2']).views[0]!.charges).toEqual([]);
});

it('tells what is left by the time it is asked: a call sent since counts at its most, and at its cost once its receipt is there', async () => {
  const book = new CallBook();
  const view: SettlementView = { budgetLeft: async () => 1_000n, budgetUsed: async () => 0n, nonceWord: async () => 0n, verifyCanonical: async () => {} };
  const chain = { settlementSnapshot: async () => view } as unknown as BalanceSource;
  const [read] = await availableAtSettlement(chain, { budgetSnapshot: book.snapshot.bind(book) }, 1, 'sub', [{ index: 0, value: 1_000n }]);
  const by = () => [read!.available, read!.availableNow(), read!.current()];
  expect(by()).toEqual([1_000n, 1_000n, true]);
  const sent = { ...receipts[0]!, epoch: 1, budgetIndex: 0, state: 'open', request: { nonce: '0', maxValueWei: '620' } } as HeldReceipt;
  book.record(sent);
  expect(by()).toEqual([1_000n, 380n, false]);
  // Another budget's changes nothing here.
  book.record({ ...sent, callId: 'another', budgetIndex: 1 });
  expect(by()).toEqual([1_000n, 380n, false]);
  const settled = { ...sent, state: 'held', receipt: { valueWei: '130' } } as HeldReceipt;
  book.record(settled);
  expect(by()).toEqual([1_000n, 870n, false]);
  // The balance read was of before it landed.
  book.landed(settled);
  expect(by()).toEqual([1_000n, 870n, false]);
});

describe('calls found landed before', () => {
  const FUNDED = 10n ** 9n;
  /** What every call here may cost, and costs. */
  const VALUE = 10n;
  /** A block, on the chain of its parents, where the first so many calls have landed. */
  interface Block { number: number; hash: string; landed: number; parent?: Block }
  const after = (parent: Block, landed: number, fork = '', blocks = 1): Block =>
    ({ number: parent.number + blocks, hash: `${parent.number + blocks}${fork}`, landed, parent });

  /**
   * Budgets that take turns with their calls, which have every `apart`th nonce, the others being other services', and a
   * chain read at the block a test names.
   */
  function setUp({ apart = 1, budgets = 1 } = {}) {
    const book = new CallBook();
    const calls: HeldReceipt[] = [];
    const state = { words: [] as number[], opened: 0 };
    const genesis: Block = { number: 0, hash: '0', landed: 0 };
    /** How many of the first so many calls are on a budget. */
    const on = (index: number, total: number) => Math.max(0, Math.ceil((total - index) / budgets));
    /** The view of a block, in which a test may have something fail. */
    const viewOf = (block: Block, over: Partial<SettlementView> = {}): SettlementView => ({
      ancestry: {
        anchor: { number: block.number, hash: block.hash, storage: 'storage' },
        follows: async ({ hash }) => {
          for (let b: Block | undefined = block; b; b = b.parent) if (b.hash === hash) return true;
          return false;
        },
      },
      budgetLeft: async (_id, index) => FUNDED - BigInt(on(index, block.landed)) * VALUE,
      budgetUsed: async (_id, index) => BigInt(on(index, block.landed)) * VALUE,
      nonceWord: async (_id, _seller, word) => {
        state.words.push(Number(word));
        let bits = 0n;
        for (let bit = 0; bit < 256; bit++) if ((Number(word) * 256 + bit) / apart < block.landed) bits |= 1n << BigInt(bit);
        return bits;
      },
      verifyCanonical: async () => {},
      ...over,
    });
    /** Calls sent, up to so many in all. */
    const send = (total: number) => {
      while (calls.length < total) {
        const call = {
          callId: `call ${calls.length}`, epoch: 1, subscriptionId: 'sub', budgetIndex: calls.length % budgets, seller: '1', keyId: 'key', signature: '0x', state: 'open',
          request: { nonce: String(calls.length * apart), maxValueWei: String(VALUE) },
        } as HeldReceipt;
        calls.push(call);
        book.record(call);
      }
    };
    /** What a budget has left by a read of these views, one for each time it opens one or fails to, and the nonce words it asked for. */
    const readOf = (index: number) => async (...views: Array<SettlementView | Block | Error>) => {
      Object.assign(state, { words: [], opened: 0 });
      const chain: BalanceSource = {
        settlementSnapshot: async () => {
          const view = views[Math.min(state.opened++, views.length - 1)]!;
          if (view instanceof Error) throw view;
          return 'landed' in view ? viewOf(view) : view;
        },
        getBudgets: async () => { throw new Error('no budget here has more than it is listed with'); },
      };
      const [budget] = await availableAtSettlement(chain, { budgetSnapshot: book.snapshot.bind(book) }, 1, 'sub', [{ index, value: FUNDED }]);
      return { left: budget!.available, words: state.words };
    };
    /** Every call of a budget counts once, wherever it is by the block read: landed, or by what this node knows of it alone. */
    const right = (index = 0) => FUNDED - BigInt(on(index, calls.length)) * VALUE;
    /** What is kept for the first budget, and the blocks it is kept at, the latest first. */
    const kept = () => book.snapshot(1, ['sub:0']);
    const keptAt = () => {
      const blocks: string[] = [];
      for (let { landed } = kept(); landed; landed = landed.earlier) blocks.push(landed.anchor.hash);
      return blocks;
    };
    return { book, state, calls, genesis, viewOf, send, readOf, read: readOf(0), right, kept, keptAt };
  }
  const upTo = (n: number, from = 0) => Array.from({ length: n - from }, (_, i) => from + i);

  it.each([
    ['one after the other', 1, 100_000],
    ['far apart, among those of other services', 300, 400],
  ])('are not asked for again, however many there are, with their nonces %s', async (_what, apart, landed) => {
    const { genesis, send, read, right } = setUp({ apart });
    send(landed + 1);
    let block = after(genesis, landed);
    // Every word of theirs is asked for once. From then on only that of the call that has not landed.
    const first = await read(block);
    expect(first.left).toBe(right());
    expect(first.words.length).toBeGreaterThan(390);
    expect(await read(block)).toEqual({ left: right(), words: [Math.floor((landed * apart) / 256)] });
    // Those in twelve more words land, a few at a time: no read asks for more than a round's words and the one that is too much.
    const asked: number[] = [];
    const step = Math.ceil(250 / apart);
    for (let total = landed + step; total <= landed + (12 * 256) / apart; total += step) {
      send(total + 1);
      block = after(block, total);
      const now = await read(block);
      expect(now.left).toBe(right());
      asked.push(now.words.length);
    }
    expect(asked.length).toBeGreaterThan(9);
    expect(Math.max(...asked)).toBeLessThanOrEqual(6);
  }, 30_000);

  it('are asked for each time while they are in no more words than are read at once: that costs no more than to tell what is behind a block', async () => {
    const { genesis, send, read, right, keptAt } = setUp();
    send(4 * 256);
    const block = after(genesis, 4 * 256);
    for (let i = 0; i < 2; i++) expect(await read(block)).toEqual({ left: right(), words: upTo(4) });
    expect(keptAt()).toEqual([]);
    send(4 * 256 + 1);
    expect(await read(after(block, 4 * 256 + 1))).toEqual({ left: right(), words: upTo(5) });
    expect(keptAt()).toEqual(['2']);
  });

  it('count again as not landed at a chain without the block they were found at, and at an endpoint that does not have it yet', async () => {
    const { genesis, send, read, right } = setUp();
    send(4_000);
    const early = after(genesis, 2_000);
    expect(await read(early)).toEqual({ left: right(), words: upTo(16) });
    // At the next block the others are asked for, and landed: what was kept at the first is followed.
    const late = after(early, 4_000);
    expect(await read(late)).toEqual({ left: right(), words: upTo(16, 7) });
    expect(await read(late)).toEqual({ left: right(), words: [] });
    // An endpoint that is a block behind: the second half has not landed there, and the first has as it had.
    expect(await read(early)).toEqual({ left: right(), words: upTo(16, 7) });
    expect(await read(after(late, 4_000))).toEqual({ left: right(), words: [] });
    // A fork from the first block, in which only half of the second half landed.
    const forked = after(after(early, 2_400, 'b'), 3_000, 'b');
    expect(await read(forked)).toEqual({ left: right(), words: upTo(16, 7) });
    expect(await read(after(forked, 4_000, 'b'))).toEqual({ left: right(), words: upTo(16, 11) });
    // And one from before both: every call is asked for.
    expect(await read(after(genesis, 200, 'c'))).toEqual({ left: right(), words: upTo(16) });
  });

  it('are asked for where nobody can say whether the block has theirs behind it', async () => {
    const { state, genesis, viewOf, send, read, right } = setUp();
    send(2_000);
    const block = after(genesis, 2_000);
    await read(block);
    const next = after(block, 2_000);
    const failing = (error: Error) => viewOf(next, { ancestry: { ...viewOf(next).ancestry!, follows: async () => { throw error; } } });
    expect(await read(failing(new Error('offline')))).toEqual({ left: right(), words: upTo(8) });
    expect(await read(viewOf(next, { ancestry: undefined }))).toEqual({ left: right(), words: upTo(8) });
    // Its own block changed: the read is made again.
    expect(await read(failing(new SettlementChanged('fork')), next)).toEqual({ left: right(), words: [] });
    expect(state.opened).toBe(2);
  });

  it('are kept only from a read whose block was confirmed after it', async () => {
    const { state, genesis, viewOf, send, read, right, keptAt } = setUp();
    send(2_000);
    const gone = after(genesis, 2_000, 'b');
    const unconfirmed = viewOf(gone, { verifyCanonical: async () => { throw new SettlementChanged('fork'); } });
    expect((await read(unconfirmed, after(genesis, 2_000))).left).toBe(right());
    expect(state.opened).toBe(2);
    expect(keptAt()).toEqual(['1']);
    expect(await read(after(gone, 2_000, 'b'))).toEqual({ left: right(), words: upTo(8) });
  });

  it('count twice where one look has them in its balance and then fails, and those after it are at a block without them', async () => {
    const { state, genesis, viewOf, send, read, right } = setUp();
    send(2_000);
    const older = after(genesis, 300);
    // What it showed as used may be another node's as well, and that does not go down.
    const failing = viewOf(after(older, 2_000), { verifyCanonical: async () => { throw new ChainRpcTransportError('RPC_TIMEOUT', 'offline'); } });
    expect((await read(failing, older)).left).toBe(right() - 1_700n * VALUE);
    // It was read as often as it may be, for a block that is as late.
    expect(state.opened).toBe(4);
    expect((await read(failing, older, after(older, 2_000))).left).toBe(right());
    expect(state.opened).toBe(3);
  });

  it('keep their credit while no nonce can be read, and the others count as not landed', async () => {
    const { genesis, viewOf, send, read, right } = setUp();
    send(2_000);
    const block = after(genesis, 2_000);
    await read(block);
    send(2_010);
    const next = after(block, 2_005);
    // Five of the ten landed: the balance has them already, and nobody can say so.
    expect((await read(viewOf(next, { nonceWord: async () => { throw new Error('offline'); } }))).left).toBe(right() - 5n * VALUE);
    expect((await read(next)).left).toBe(right());
  });

  describe.each([['first', true], ['last', false]])('are not known, nor is the balance, where the nonce read that fails %s', (_which, first) => {
    /** Two thousand landed calls, and a read of them in which one nonce word shows this, and another cannot be read. */
    function finding(shown: SettlementChanged) {
      const at = setUp();
      at.send(2_000);
      const block = after(at.genesis, 2_000);
      const failures = [shown, new Error('offline')];
      const [now, later] = first ? failures : failures.reverse();
      // A top-up went with the block, and it is confirmed all the same.
      const replaced = at.viewOf(block, {
        budgetLeft: async () => 2n * FUNDED,
        nonceWord: async (_id, _seller, word) => {
          if (word === 0n) throw now;
          await new Promise((done) => { setTimeout(done); });
          throw later;
        },
      });
      return { ...at, answer: at.read(replaced, block) };
    }

    it('finds that the block changed: both are asked for again', async () => {
      const { answer, state, right } = finding(new SettlementChanged('another block by now'));
      expect(await answer).toEqual({ left: right(), words: upTo(8) });
      // Three times, as the top-up may be on its way again.
      expect(state.opened).toBe(4);
    });

    it('finds a fork: no other read is made', async () => {
      const forked = new SettlementForked('two blocks');
      const { answer, state } = finding(forked);
      await expect(answer).rejects.toBe(forked);
      expect(state.opened).toBe(1);
    });
  });

  it('have no more nonces asked for once one could not be read, though the rest of its four are waited for', async () => {
    const { genesis, viewOf, send, read, right } = setUp();
    send(2_000);
    const words: bigint[] = [];
    const partly = viewOf(after(genesis, 2_000), {
      nonceWord: async (_id, _seller, word) => {
        words.push(word);
        if (word === 0n) throw new Error('offline');
        await new Promise((done) => { setTimeout(done); });
        if (word > 3n) throw new SettlementChanged('fork');
        return 0n;
      },
    });
    // The balance has all of them, and the ledger still counts them.
    expect((await read(partly)).left).toBe(right() - 2_000n * VALUE);
    expect(words).toEqual([0n, 1n, 2n, 3n]);
  });

  it('are asked for together with what is left, once it is known what was used', async () => {
    const { genesis, viewOf, send, read, right } = setUp();
    send(1);
    const view = viewOf(after(genesis, 1));
    const asked: string[] = [];
    const noted = <A extends unknown[]>(what: string, of: (...args: A) => Promise<bigint>) => async (...args: A) => {
      asked.push(`${what}?`);
      await new Promise((done) => { setTimeout(done); });
      asked.push(what);
      return of(...args);
    };
    const [budgetLeft, budgetUsed, nonceWord] = [noted('left', view.budgetLeft), noted('used', view.budgetUsed), noted('nonces', view.nonceWord)];
    expect((await read({ ...view, budgetLeft, budgetUsed, nonceWord })).left).toBe(right());
    expect(asked).toEqual(['used?', 'used', 'left?', 'nonces?', 'left', 'nonces']);
  });

  it('are asked for to the end though what is left did not come before: one may show a fork, and no other read is made then', async () => {
    const { state, genesis, viewOf, send, read } = setUp();
    send(2_000);
    const block = after(genesis, 2_000);
    const forked = new SettlementForked('two blocks');
    const failing = viewOf(block, {
      budgetLeft: async () => { throw new ChainRpcTransportError('RPC_TIMEOUT', 'no answer'); },
      nonceWord: async (_id, _seller, word) => {
        if (word === 4n) throw forked;
        // Of the first four, the last one's answer is the last to come.
        for (let i = 0n; i <= word; i++) await new Promise((done) => { setTimeout(done); });
        return 0n;
      },
    });
    await expect(read(failing, block)).rejects.toBe(forked);
    expect(state.opened).toBe(1);
  });

  it('count at a numbered block only once this node saw them land, as before', async () => {
    const { book, calls, genesis, send, read, right } = setUp();
    send(2_000);
    const block = after(genesis, 2_000);
    await read(block);
    // No endpoint reads by hash any more: the calls found by it do not count until they are seen landed too.
    const byNumber = [new SettlementUnreadable('no endpoint takes this reference', 'unsupported'), block];
    expect(await read(...byNumber)).toEqual({ left: right() - 2_000n * VALUE, words: [] });
    calls.forEach((call) => book.landed(call));
    expect(await read(...byNumber)).toEqual({ left: right(), words: [] });
  });

  it('are kept at three blocks, one well behind the latest, so an endpoint a few blocks behind asks for few', async () => {
    const { genesis, send, read, right, keptAt } = setUp();
    send(9_000);
    const blocks = [after(genesis, 2_000)];
    for (const landed of [4_000, 6_000, 8_000]) blocks.push(after(blocks.at(-1)!, landed));
    for (const block of blocks) await read(block);
    expect(keptAt()).toEqual(['4', '1']);
    // Behind the latest by two blocks: only the words after the first block's are asked for.
    expect(await read(blocks[1]!)).toEqual({ left: right(), words: upTo(36, 7) });
    // The first stays until it is far enough back, and makes room only for one that is.
    let block = blocks.at(-1)!;
    for (const [landed, later, blocksKept] of [
      [11_000, 32, ['36', '4', '1']], [13_000, 4, ['40', '36', '4']], [15_000, 27, ['67', '36', '4']], [17_000, 1, ['68', '67', '36']],
    ] as const) {
      send(landed);
      block = after(block, landed, '', later);
      await read(block);
      expect(keptAt()).toEqual(blocksKept);
    }
  });

  it('are kept behind the latest block as a busy history grows, so an endpoint a few blocks behind never asks for all of it', async () => {
    const { genesis, send, read, right } = setUp({ apart: 300 });
    const [each, asked, behind] = [6, [] as number[], [] as number[]];
    const blocks = [genesis];
    for (let i = 1; i <= 200; i++) {
      send(i * each);
      blocks.push(after(blocks.at(-1)!, i * each));
      for (const [block, counts] of [[blocks.at(-1)!, asked], [blocks.at(-3), behind]] as const) {
        if (!block) continue;
        const { left, words } = await read(block);
        expect(left).toBe(right());
        counts.push(words.length);
      }
    }
    expect(Math.max(...asked)).toBeLessThanOrEqual(each);
    // Those that landed in the last blocks, not the 1,200 there are by the end.
    expect(Math.max(...behind)).toBeLessThanOrEqual(64 * each);
  });

  it('are kept for each budget, whatever another one read meanwhile', async () => {
    const { genesis, send, readOf, right } = setUp({ budgets: 2 });
    send(4_000);
    const block = after(genesis, 4_000);
    const next = after(block, 4_000);
    // Both began before either was kept, and the one at the later block ends last.
    await Promise.all([readOf(0)(block), readOf(1)(next)]);
    for (const index of [0, 1]) expect(await readOf(index)(next)).toEqual({ left: right(index), words: [] });
  });

  it('are kept for the epochs not made final alone, and never over those of a later block', async () => {
    const { book, genesis, send, read, kept, keptAt } = setUp();
    send(4_000);
    const early = after(genesis, 2_000);
    await read(early);
    const { landed: before, keepLanded } = kept();
    await read(after(early, 4_000));
    expect(keptAt()).toEqual(['2', '1']);
    // Two reads at once: that of the earlier block ends last.
    keepLanded({ anchor: { number: 2, hash: '2b', storage: 'storage' }, calls: new Set(), before });
    expect(keptAt()).toEqual(['2', '1']);
    book.drop(1, 'sub');
    expect(keptAt()).toEqual([]);
    // A read that began before the epoch was made final.
    keepLanded({ anchor: { number: 3, hash: '3', storage: 'storage' }, calls: new Set(), before });
    expect(keptAt()).toEqual([]);
  });
});

describe('budgets read together', () => {
  /** By their index: what each is funded with, what was used of it, and the most that this node's call on it may cost. */
  const BUDGETS: Readonly<Record<number, { funded: bigint; used: bigint; call: bigint }>> = {
    4: { funded: 600n, used: 40n, call: 7n }, 9: { funded: 1_000n, used: 300n, call: 50n },
  };
  const view = (over: Partial<SettlementView> = {}): SettlementView => ({
    budgetLeft: async (_id, index) => BUDGETS[index]!.funded - BUDGETS[index]!.used,
    budgetUsed: async (_id, index) => BUDGETS[index]!.used,
    nonceWord: async () => 0n,
    verifyCanonical: async () => {},
    ...over,
  });
  const chainOf = (settlementSnapshot: BalanceSource['settlementSnapshot']): BalanceSource => ({
    settlementSnapshot,
    getBudgets: async () => Array.from({ length: 10 }, (_, index) => ({
      serviceId: 'service', serviceClass: 1, value: BUDGETS[index]?.funded ?? 1n, maxPricePerUnit: 100n,
    })),
  });
  /** What they have left, asked for the later one first, and each topped up since its value was read. */
  const read = (chain: BalanceSource) => {
    const book = new CallBook();
    for (const [index, { call }] of Object.entries(BUDGETS)) {
      book.record({
        callId: index, epoch: 1, subscriptionId: 'sub', budgetIndex: Number(index), seller: '1', state: 'open',
        request: { nonce: index, maxValueWei: `${call}` },
      } as HeldReceipt);
    }
    return availableAtSettlement(chain, { budgetSnapshot: book.snapshot.bind(book) }, 1, 'sub', [{ index: 9, value: 900n }, { index: 4, value: 400n }]);
  };

  it.each(WAYS)('each have their own funding, use and calls, read %s', async (way) => {
    const chain = chainOf(async () => view());
    readOnly(chain, way, async () => view());
    expect(await read(chain)).toMatchObject([
      { index: 9, funded: 1_000n, available: 650n, covered: 650n, problem: undefined },
      // No more is covered than what it was listed with has room for.
      { index: 4, funded: 600n, available: 553n, covered: 393n, problem: undefined },
    ]);
  });

  it('each keep what a look was told that was used, though it failed at another one before that came', async () => {
    const failing = view({
      budgetUsed: async (_id, index) => {
        if (index === 9) throw new ChainRpcTransportError('RPC_TIMEOUT', 'no answer');
        await new Promise((resolve) => setTimeout(resolve, 5));
        return 140n;
      },
    });
    // The look after it is of an earlier block.
    expect(await read(chainOf(async (look) => (look === 'newest' ? failing : view())))).toMatchObject([
      { index: 9, funded: 1_000n, available: 650n, problem: undefined },
      { index: 4, funded: 600n, available: 453n, problem: expect.stringContaining('older') },
    ]);
  });
});
