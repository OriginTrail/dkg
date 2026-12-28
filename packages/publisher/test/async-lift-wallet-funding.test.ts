/**
 * #3591 — the funding gate a wallet passes before it claims. Driven directly with a fake clock and a
 * scripted balance reader; the publisher-level rows live in `async-lift-funding-claims-3591.test.ts`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AsyncLiftWalletFunding,
  WALLET_FUNDING_COOLDOWN_BASE_MS as BASE,
  WALLET_FUNDING_COOLDOWN_MAX_MS as MAX,
  WALLET_FUNDING_EVIDENCE_TTL_MS as EVIDENCE_TTL,
  WALLET_FUNDING_READ_TIMEOUT_MS as READ_TIMEOUT,
  refusedTransactionCostWei,
  type AsyncLiftWalletBalanceReader,
  type AsyncLiftWalletBalances,
} from '../src/async-lift-wallet-funding.js';

afterEach(() => vi.useRealTimers());

/** go-ethereum's text for a transaction it turns away: it states the cost. */
const STATED = new Error('insufficient funds for gas * price + value: address 0x00000000000000000000000000000000000000a1 have 1907 want 2047');
/** A refusal that states no cost (the adapter's own no-funded-wallet selection, for one). */
const UNSTATED = new Error('insufficient funds for gas * price + value');
/** The adapter's no-funded-wallet failure: it carries what it saw for each wallet when it decided. */
const noFunded = (balances: readonly { address: unknown; nativeWei: unknown; tracWei: unknown }[]) =>
  Object.assign(new Error('No operational wallet has enough funds to publish'), { code: 'NO_FUNDED_PUBLISHER_WALLET', balances });

function gate(options: { reader?: AsyncLiftWalletBalanceReader | null } = {}) {
  let now = 1_000_000;
  const balances = new Map<string, AsyncLiftWalletBalances>();
  const reads: string[] = [];
  const pokes: string[] = [];
  const reader: AsyncLiftWalletBalanceReader = async (walletId) => {
    reads.push(walletId);
    return balances.get(walletId) ?? { native: null, trac: null };
  };
  const funding = new AsyncLiftWalletFunding({
    now: () => now,
    ...(options.reader === null ? {} : { readBalances: options.reader ?? reader }),
    onReading: (walletId) => { pokes.push(walletId); },
  });
  return {
    funding,
    reads,
    pokes,
    advance: (ms: number) => { now += ms; },
    fund: (walletId: string, native: bigint | null, trac: bigint | null = null, pca?: bigint | null) => {
      balances.set(walletId, { native, trac, ...(pca !== undefined ? { pca } : {}) });
    },
    /** Let a pending reading land. */
    settle: () => new Promise((resolve) => setTimeout(resolve, 0)),
  };
}

describe('AsyncLiftWalletFunding (#3591)', () => {
  it('lets every wallet claim and reads nothing until the chain refuses one', () => {
    const { funding, reads } = gate();
    expect(funding.mayClaim('w1')).toBe(true);
    expect(funding.mayClaim('w2')).toBe(true);
    expect(funding.mayClaim('w1')).toBe(true);
    expect(reads).toEqual([]);
  });

  it('keeps a refused wallet out, rereads it after each cooldown and lets it back once it covers the stated cost', async () => {
    const g = gate();
    g.fund('w1', 1907n);
    g.funding.recordRefusal('w1', STATED);
    await g.settle();
    expect(g.reads).toEqual(['w1']);
    g.advance(BASE - 1);
    expect(g.funding.mayClaim('w1')).toBe(false);
    expect(g.reads).toEqual(['w1']);

    // Cooldown over: a fresh reading decides, and the claim waits for it.
    g.advance(1);
    expect(g.funding.mayClaim('w1')).toBe(false);
    await g.settle();
    expect(g.reads).toEqual(['w1', 'w1']);
    expect(g.pokes).toEqual(['w1', 'w1']);
    // Still short: the next cooldown is twice as long.
    expect(g.funding.mayClaim('w1')).toBe(false);
    g.advance(2 * BASE - 1);
    expect(g.funding.mayClaim('w1')).toBe(false);
    expect(g.reads).toHaveLength(2);

    g.fund('w1', 2047n);
    g.advance(1);
    expect(g.funding.mayClaim('w1')).toBe(false);
    await g.settle();
    expect(g.funding.mayClaim('w1')).toBe(true);
  });

  it('caps the cooldown at ten minutes', async () => {
    const g = gate();
    g.fund('w1', 1n);
    g.funding.recordRefusal('w1', STATED);
    await g.settle();
    let cooldown = BASE;
    for (let round = 0; round < 8; round += 1) {
      g.advance(cooldown);
      g.funding.mayClaim('w1');
      await g.settle();
      expect(g.funding.mayClaim('w1')).toBe(false);
      cooldown = Math.min(MAX, cooldown * 2);
    }
    g.advance(MAX - 1);
    expect(g.funding.mayClaim('w1')).toBe(false);
    const reads = g.reads.length;
    g.advance(1);
    g.funding.mayClaim('w1');
    await g.settle();
    expect(g.reads).toHaveLength(reads + 1);
  });

  it('lets a wallet refused with no stated cost back once its native or TRAC balance grew', async () => {
    const g = gate();
    g.fund('w1', 100n, 5n);
    g.funding.recordRefusal('w1', UNSTATED);
    await g.settle();
    g.advance(BASE);
    g.funding.mayClaim('w1');
    await g.settle();
    expect(g.funding.mayClaim('w1')).toBe(false);

    g.fund('w1', 100n, 6n);
    g.advance(2 * BASE);
    g.funding.mayClaim('w1');
    await g.settle();
    expect(g.funding.mayClaim('w1')).toBe(true);
    // No stated cost: other wallets are not read.
    expect(g.funding.mayClaim('w2')).toBe(true);
    expect(g.reads.filter((walletId) => walletId === 'w2')).toEqual([]);
  });

  it('lets a wallet refused with no stated cost back once its Publishing Conviction coverage grew', async () => {
    const g = gate();
    // Gas-funded, no TRAC, no account: the adapter found it unfundable before signing.
    g.fund('w1', 100n, 0n, 0n);
    g.funding.recordRefusal('w1', UNSTATED);
    await g.settle();
    g.advance(BASE);
    g.funding.mayClaim('w1');
    await g.settle();
    expect(g.funding.mayClaim('w1')).toBe(false);

    // Registered for a funded account: neither balance changed.
    g.fund('w1', 100n, 0n, 500n);
    g.advance(2 * BASE);
    g.funding.mayClaim('w1');
    await g.settle();
    expect(g.funding.mayClaim('w1')).toBe(true);
  });

  it('lets a wallet refused with no stated cost back when a balance read at the refusal is unreadable now', async () => {
    const g = gate();
    g.fund('w1', 100n, 0n);
    g.funding.recordRefusal('w1', UNSTATED);
    await g.settle();
    g.advance(BASE);
    g.funding.mayClaim('w1');
    await g.settle();
    expect(g.funding.mayClaim('w1')).toBe(false);

    // The gas read now fails: the top-up cannot be ruled out, so the cooldown-paced attempt goes ahead.
    g.fund('w1', null, 0n);
    g.advance(2 * BASE);
    g.funding.mayClaim('w1');
    await g.settle();
    expect(g.funding.mayClaim('w1')).toBe(true);
  });

  it.each([
    ['TRAC', { trac: null, pca: 0n }, { trac: 500n, pca: 0n }],
    ['coverage', { trac: 0n, pca: null }, { trac: 0n, pca: 500n }],
  ] as const)('lets a wallet refused with no stated cost back when %s, unreadable at the refusal, reads now', async (_name, atRefusal, later) => {
    const g = gate();
    g.fund('w1', 100n, atRefusal.trac, atRefusal.pca);
    g.funding.recordRefusal('w1', UNSTATED);
    await g.settle();
    // Still unreadable and nothing else moved: it stays out.
    g.advance(BASE);
    g.funding.mayClaim('w1');
    await g.settle();
    expect(g.funding.mayClaim('w1')).toBe(false);

    // There is nothing to compare it with, and it may be the top-up: the cooldown-paced attempt goes ahead.
    g.fund('w1', 100n, later.trac, later.pca);
    g.advance(2 * BASE);
    g.funding.mayClaim('w1');
    await g.settle();
    expect(g.funding.mayClaim('w1')).toBe(true);
  });

  it('takes a top-up that lands before the first reading for a top-up when the refusal carries the balances it saw', async () => {
    const g = gate();
    // Refused on 0 TRAC. 500 arrive before the first reading answers, and nothing changes after that.
    g.fund('w1', 10n, 500n);
    g.funding.recordRefusal('w1', noFunded([{ address: 'w1', nativeWei: 10n, tracWei: 0n }]));
    await g.settle();
    g.advance(BASE);
    expect(g.funding.mayClaim('w1')).toBe(false);
    await g.settle();
    expect(g.funding.mayClaim('w1')).toBe(true);
  });

  it('keeps a wallet out while it holds what the refusal carried, and takes its account coverage from the first reading', async () => {
    const g = gate();
    g.fund('w1', 10n, 0n, 0n);
    g.funding.recordRefusal('w1', noFunded([{ address: 'w1', nativeWei: 10n, tracWei: 0n }]));
    await g.settle();
    g.advance(BASE);
    expect(g.funding.mayClaim('w1')).toBe(false);
    await g.settle();
    expect(g.funding.mayClaim('w1')).toBe(false);

    g.fund('w1', 10n, 0n, 5n);
    g.advance(2 * BASE);
    expect(g.funding.mayClaim('w1')).toBe(false);
    await g.settle();
    expect(g.funding.mayClaim('w1')).toBe(true);
  });

  it('reads its own entry of a carried snapshot, in any letter case and through a wrapper', async () => {
    const g = gate();
    g.fund('0xabc', 7n, 500n);
    g.funding.recordRefusal('0xabc', new Error('publish failed', {
      cause: noFunded([
        { address: '0xOTHER', nativeWei: 7n, tracWei: 500n },
        { address: '0xABC', nativeWei: 7n, tracWei: 0n },
      ]),
    }));
    await g.settle();
    g.advance(BASE);
    expect(g.funding.mayClaim('0xabc')).toBe(false);
    await g.settle();
    expect(g.funding.mayClaim('0xabc')).toBe(true);
  });

  it('falls back on the first reading for what a refusal does not carry', async () => {
    const unreadable = gate();
    unreadable.fund('w1', 7n, 0n);
    // The adapter could not read the native balance: the first reading is the balance at the refusal.
    unreadable.funding.recordRefusal('w1', noFunded([{ address: 'w1', nativeWei: null, tracWei: 0n }]));
    await unreadable.settle();
    unreadable.advance(BASE);
    expect(unreadable.funding.mayClaim('w1')).toBe(false);
    await unreadable.settle();
    expect(unreadable.funding.mayClaim('w1')).toBe(false);

    const notListed = gate();
    notListed.fund('w1', 7n, 0n);
    notListed.funding.recordRefusal('w1', noFunded([{ address: 'w2', nativeWei: 0n, tracWei: 0n }]));
    await notListed.settle();
    notListed.advance(BASE);
    expect(notListed.funding.mayClaim('w1')).toBe(false);
    await notListed.settle();
    expect(notListed.funding.mayClaim('w1')).toBe(false);
  });

  it('never throws on a refusal whose carried balances cannot be read', async () => {
    const throwing = Object.defineProperty(new Error('insufficient funds'), 'balances', {
      get() { throw new Error('no access'); },
    });
    for (const refusal of [
      throwing,
      Object.assign(new Error('insufficient funds'), { balances: 'not a list' }),
      noFunded([null as never, { address: 7, nativeWei: 1n, tracWei: 1n }, { address: 'w1', nativeWei: 'one', tracWei: -1n }]),
    ]) {
      const g = gate();
      g.fund('w1', 7n, 0n);
      expect(() => g.funding.recordRefusal('w1', refusal)).not.toThrow();
      await g.settle();
      g.advance(BASE);
      expect(g.funding.mayClaim('w1')).toBe(false);
      await g.settle();
      expect(g.funding.mayClaim('w1')).toBe(false);
    }
  });

  it('keeps only the refused wallet out: a stated cost never applies to another wallet', async () => {
    const g = gate();
    // An expensive publication is refused on w1, stating 2047.
    g.fund('w1', 1907n);
    g.funding.recordRefusal('w1', STATED);
    await g.settle();
    // w2 holds less than that cost, yet may pay for a cheaper job: it claims, and nothing reads it.
    g.fund('w2', 500n);
    expect(g.funding.mayClaim('w2')).toBe(true);
    expect(g.funding.mayClaim('w3')).toBe(true);
    await g.settle();
    expect(g.reads).toEqual(['w1']);
    expect(g.funding.mayClaim('w1')).toBe(false);
  });

  it('gives a refused wallet that was never topped up one more attempt after an hour', async () => {
    const g = gate();
    g.fund('w1', 1n);
    g.funding.recordRefusal('w1', STATED);
    await g.settle();
    g.advance(EVIDENCE_TTL - 1);
    g.funding.mayClaim('w1');
    await g.settle();
    expect(g.funding.mayClaim('w1')).toBe(false);
    g.advance(MAX);
    expect(g.funding.mayClaim('w1')).toBe(true);
    // A second refusal starts over at the first cooldown step.
    g.funding.recordRefusal('w1', STATED);
    g.advance(BASE);
    g.funding.mayClaim('w1');
    await g.settle();
    expect(g.funding.mayClaim('w1')).toBe(false);
  });

  it('never keeps a wallet out on an unreadable balance alone', async () => {
    const g = gate();
    g.funding.recordRefusal('w1', STATED);
    await g.settle();
    g.advance(BASE);
    expect(g.funding.mayClaim('w1')).toBe(false);
    await g.settle();
    expect(g.funding.mayClaim('w1')).toBe(true);
  });

  /** Refuse the wallet, check that nothing happens before its wait is over, and ask for it back then. */
  async function refusedAndBackAfter(g: ReturnType<typeof gate>, cooldown: number, refusal: unknown = STATED) {
    g.funding.recordRefusal('w1', refusal);
    await g.settle();
    const reads = g.reads.length;
    g.advance(cooldown - 1);
    expect(g.funding.mayClaim('w1')).toBe(false);
    // `false` can also mean that a reading has started: then the wait was over already.
    await g.settle();
    expect(g.reads).toHaveLength(reads);
    g.advance(1);
    g.funding.mayClaim('w1');
    await g.settle();
    return g.funding.mayClaim('w1');
  }

  /** A wallet whose balance reads as enough for the refused transaction. */
  const funded = () => {
    const g = gate();
    g.fund('w1', 2047n);
    return g;
  };

  it.each([
    ['whose balance reads as enough', funded, STATED],
    ['whose balance cannot be read', () => gate(), STATED],
    ['whose balance cannot be read, refused with no stated cost', () => gate(), UNSTATED],
    ['with no reader', () => gate({ reader: null }), STATED],
  ] as const)('keeps doubling the wait of a wallet %s while the chain keeps refusing it', async (_name, open, refusal) => {
    const g = open();
    for (const cooldown of [BASE, 2 * BASE, 4 * BASE, 8 * BASE, 16 * BASE, MAX, MAX]) {
      expect(await refusedAndBackAfter(g, cooldown, refusal)).toBe(true);
    }
  });

  it('starts over at the first wait when the chain refuses a wallet an hour after it came back', async () => {
    const g = funded();
    expect(await refusedAndBackAfter(g, BASE)).toBe(true);
    expect(await refusedAndBackAfter(g, 2 * BASE)).toBe(true);
    g.advance(EVIDENCE_TTL);
    expect(await refusedAndBackAfter(g, BASE)).toBe(true);
  });

  it('counts a reader that throws or does not answer as unreadable, and reads once at a time', async () => {
    vi.useFakeTimers();
    let hang = true;
    const reads: string[] = [];
    const g = gate({
      reader: async (walletId) => {
        reads.push(walletId);
        if (hang) return await new Promise<never>(() => {});
        throw new Error('rpc down');
      },
    });
    g.funding.recordRefusal('w1', STATED);
    await vi.advanceTimersByTimeAsync(0);
    expect(reads).toEqual(['w1']);
    // The refusal's reading is still pending when the cooldown ends: no second reading starts.
    g.advance(BASE);
    expect(g.funding.mayClaim('w1')).toBe(false);
    expect(g.funding.mayClaim('w1')).toBe(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(reads).toEqual(['w1']);
    await vi.advanceTimersByTimeAsync(READ_TIMEOUT);
    expect(g.pokes).toEqual(['w1']);

    hang = false;
    expect(g.funding.mayClaim('w1')).toBe(false);
    await vi.advanceTimersByTimeAsync(0);
    expect(reads).toEqual(['w1', 'w1']);
    expect(g.pokes).toEqual(['w1', 'w1']);
    // A thrown read is unreadable, and an unreadable balance does not keep the wallet out.
    expect(g.funding.mayClaim('w1')).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('counts a malformed reading as unreadable instead of throwing in the claim', async () => {
    for (const answer of [{ native: '5000', trac: -1n }, undefined]) {
      const g = gate({ reader: async () => answer as unknown as AsyncLiftWalletBalances });
      g.funding.recordRefusal('w1', STATED);
      await g.settle();
      g.advance(BASE);
      expect(g.funding.mayClaim('w1')).toBe(false);
      await g.settle();
      expect(g.funding.mayClaim('w1')).toBe(true);
    }
  });

  it('without a reader, keeps a refused wallet out for its cooldown only', () => {
    const g = gate({ reader: null });
    g.funding.recordRefusal('w1', STATED);
    expect(g.funding.mayClaim('w1')).toBe(false);
    expect(g.funding.mayClaim('w2')).toBe(true);
    g.advance(BASE);
    expect(g.funding.mayClaim('w1')).toBe(true);
    expect(g.pokes).toEqual([]);
  });

  it('isolates a throwing poke from the reading', async () => {
    const funding = new AsyncLiftWalletFunding({
      now: () => 0,
      readBalances: async () => ({ native: 1n, trac: null }),
      onReading: () => { throw new Error('scheduler gone'); },
    });
    funding.recordRefusal('w1', STATED);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(funding.mayClaim('w1')).toBe(false);
  });
});

describe('refusedTransactionCostWei', () => {
  it('reads the cost a node states for a refused transaction', () => {
    expect(refusedTransactionCostWei(STATED)).toBe(2047n);
    expect(refusedTransactionCostWei(new Error(
      'insufficient funds for intrinsic transaction cost (info={ "error": { "message": "insufficient funds for gas * price + value: balance 0, tx cost 21000000000000, overshot 21000000000000" } }, code=INSUFFICIENT_FUNDS)',
    ))).toBe(21_000_000_000_000n);
    expect(refusedTransactionCostWei('insufficient funds: have 1 want 2')).toBe(2n);
  });

  it('follows the cause chain of a wrapped error', () => {
    expect(refusedTransactionCostWei(new Error('No funded publisher wallet', { cause: STATED }))).toBe(2047n);
  });

  it('answers undefined when no cost is stated, the cost is zero or the error cannot be read', () => {
    expect(refusedTransactionCostWei(UNSTATED)).toBeUndefined();
    expect(refusedTransactionCostWei(new Error('have 1 want 0'))).toBeUndefined();
    expect(refusedTransactionCostWei(undefined)).toBeUndefined();
    const hostile = {} as { message: string; cause: unknown };
    Object.defineProperty(hostile, 'message', { get: () => { throw new Error('no'); } });
    Object.defineProperty(hostile, 'cause', { get: () => { throw new Error('no'); } });
    expect(refusedTransactionCostWei(hostile)).toBeUndefined();
  });
});

describe('a refusal that names the wallet it was for', () => {
  const naming = (wallet: unknown) => Object.assign(new Error(STATED.message), { refusedWalletAddress: wallet });

  it('keeps out only the named wallet, also when a wrapper carries the refusal, and says when to try again', () => {
    const { funding } = gate();
    expect(funding.recordRefusal('w1', new Error('registration failed', { cause: naming('0xPAYER') }))).toBe(1_000_000 + BASE);
    expect(funding.mayClaim('w1')).toBe(true);
    expect(funding.mayClaim('0xpayer')).toBe(false);
  });

  it('leaves the pace to the claiming wallet when that is the one refused, in any spelling, or when none is readable', () => {
    const unreadable = Object.defineProperty(new Error(STATED.message), 'refusedWalletAddress', { get: () => { throw new Error('no'); } });
    for (const refusal of [STATED, naming('0XAB'), naming(''), naming(7), unreadable]) {
      const { funding } = gate();
      expect(funding.recordRefusal('0xab', refusal)).toBe(0);
      expect(funding.mayClaim('0xab')).toBe(false);
    }
  });

  it('joins a wait that is running, and only a refusal after it doubles the wait', () => {
    const g = gate();
    const until = 1_000_000 + BASE;
    for (const claimedBy of ['w1', 'w2', 'w3']) {
      expect(g.funding.recordRefusal(claimedBy, naming('0xpayer'))).toBe(until);
      g.advance(1);
    }
    g.advance(BASE - 4);
    expect(g.funding.recordRefusal('w1', naming('0xpayer'))).toBe(until);
    g.advance(1);
    expect(g.funding.recordRefusal('w1', naming('0xpayer'))).toBe(until + 2 * BASE);
    expect(g.funding.recordRefusal('w2', naming('0xpayer'))).toBe(until + 2 * BASE);
  });

  it.each([
    ['a higher one', 3_000n, 2_999n],
    ['the first one, over a lower one', 1_000n, 2_046n],
  ])('counts the highest cost stated during the wait: %s', async (_name, stated, short) => {
    const g = gate();
    g.fund('0xpayer', 5n);
    g.funding.recordRefusal('w1', naming('0xpayer'));
    await g.settle();
    g.funding.recordRefusal('w1', Object.assign(new Error(`insufficient funds: have 5 want ${stated}`), { refusedWalletAddress: '0xpayer' }));
    expect(g.reads).toEqual(['0xpayer']);

    g.fund('0xpayer', short);
    g.advance(BASE);
    g.funding.mayClaim('0xpayer');
    await g.settle();
    expect(g.funding.mayClaim('0xpayer')).toBe(false);
    g.fund('0xpayer', short + 1n);
    g.advance(2 * BASE);
    g.funding.mayClaim('0xpayer');
    await g.settle();
    expect(g.funding.mayClaim('0xpayer')).toBe(true);
  });

  it('takes over a cost stated during the wait when the first refusal stated none', async () => {
    const g = gate();
    g.fund('0xpayer', 5n);
    g.funding.recordRefusal('w1', Object.assign(new Error(UNSTATED.message), { refusedWalletAddress: '0xpayer' }));
    await g.settle();
    g.funding.recordRefusal('w1', naming('0xpayer'));
    // More than at the refusal, and still less than the stated 2047.
    g.fund('0xpayer', 2_046n);
    g.advance(BASE);
    g.funding.mayClaim('0xpayer');
    await g.settle();
    expect(g.funding.mayClaim('0xpayer')).toBe(false);
  });

  it('doubles the wait of a wallet outside the queue up to the longest, and starts over after a quiet hour', () => {
    const g = gate();
    let now = 1_000_000;
    const waits = Array.from({ length: 7 }, () => {
      const wait = g.funding.recordRefusal('w1', naming('0xpayer')) - now;
      g.advance(wait);
      now += wait;
      return wait;
    });
    expect(waits).toEqual([BASE, 2 * BASE, 4 * BASE, 8 * BASE, 16 * BASE, MAX, MAX]);
    g.advance(EVIDENCE_TTL);
    now += EVIDENCE_TTL;
    expect(g.funding.recordRefusal('w1', naming('0xpayer')) - now).toBe(BASE);
  });

  it('paces the job and keeps no wallet out when only the TRAC for a deposit is missing', async () => {
    const g = gate();
    const missing = Object.assign(naming('0xPAYER'), { refusedForDeposit: true });
    // Also for the wallet that claimed the job: it may still pay for others.
    expect(g.funding.recordRefusal('0xpayer', missing)).toBe(1_000_000 + BASE);
    expect(g.funding.recordRefusal('w1', missing)).toBe(1_000_000 + BASE);
    g.advance(BASE);
    expect(g.funding.recordRefusal('w1', missing)).toBe(1_000_000 + 3 * BASE);
    await g.settle();
    expect(g.funding.mayClaim('0xpayer')).toBe(true);
    expect(g.funding.mayClaim('w1')).toBe(true);
    expect(g.reads).toEqual([]);
    // Missing gas is another shortage with a wait of its own, and that one does keep the wallet out.
    expect(g.funding.recordRefusal('w1', naming('0xpayer'))).toBe(1_000_000 + 2 * BASE);
    expect(g.funding.mayClaim('0xpayer')).toBe(false);
  });
});
