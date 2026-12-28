// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it, vi } from 'vitest';
import { RPC_RECEIPT_POLL_INTERVAL_MS } from '../src/evm-adapter-constants.js';
import { BLOCK_TIME_MAX_AGE_MS, BlockTimeEstimator, earlyReceiptLookupsMs } from '../src/receipt-poll-cadence.js';
import { receiptFoundEarly, waitForReceiptWithDeadline } from '../src/receipt-wait.js';
import { EVMChainAdapter } from '../src/evm-adapter.js';

const PK = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const ADMIN_PK = '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a';
const BLOCK_HASH = `0x${'cd'.repeat(32)}`;

afterEach(() => { vi.useRealTimers(); });

describe('early receipt lookups by block time', () => {
  it('asks early only where a block can have been made by then', () => {
    expect(earlyReceiptLookupsMs(200)).toEqual([250, 500, 1_000]);
    expect(earlyReceiptLookupsMs(1_000)).toEqual([500, 1_000]);
    expect(earlyReceiptLookupsMs(2_100)).toEqual([1_000]);
    expect(earlyReceiptLookupsMs(5_000)).toEqual([]);
    expect(earlyReceiptLookupsMs(Number.POSITIVE_INFINITY)).toEqual([]);
    expect(earlyReceiptLookupsMs(undefined)).toEqual([]);
  });
});

describe('BlockTimeEstimator', () => {
  const clocked = () => {
    const clock = { now: 0 };
    const estimator = new BlockTimeEstimator(() => clock.now);
    const headAt = (atMs: number, block: number) => { clock.now = atMs; estimator.observeHead(block); };
    return { clock, estimator, headAt };
  };

  it('knows a block time once its head reads are 30 s apart', () => {
    const { estimator, headAt } = clocked();
    headAt(0, 1_000);
    headAt(24_000, 1_120);
    expect(estimator.blockTimeMs()).toBeUndefined();
    headAt(36_000, 1_180);
    expect(estimator.blockTimeMs()).toBe(200);
  });

  it('skips a head below the newest one and anything that is no block number', () => {
    const { estimator, headAt } = clocked();
    headAt(0, 1_000);
    headAt(20_000, 900);
    headAt(20_000, Number.NaN);
    headAt(20_000, -1);
    headAt(40_000, 1_008);
    expect(estimator.blockTimeMs()).toBe(5_000);
  });

  it('reads a chain that stands still as slow, and forgets old heads', () => {
    const { clock, estimator, headAt } = clocked();
    headAt(0, 7);
    headAt(60_000, 7);
    expect(earlyReceiptLookupsMs(estimator.blockTimeMs())).toEqual([]);
    clock.now = 60_000 + BLOCK_TIME_MAX_AGE_MS + 1;
    expect(estimator.blockTimeMs()).toBeUndefined();
  });

  it('is not thrown off by many head reads in a row', () => {
    const { estimator, headAt } = clocked();
    for (let atMs = 0; atMs <= 40_000; atMs += 100) headAt(atMs, 1_000 + atMs / 200);
    expect(estimator.blockTimeMs()).toBe(200);
  });
});

describe('receipt wait with early lookups', () => {
  const EARLY = [250, 500, 1_000];

  /** When does the wait look, and when does it answer? Each lookup takes `lookupMs`. */
  async function run(options: {
    minedAtMs: number; earlyLookupsMs?: readonly number[]; lookupMs?: number;
    lookup?: (atMs: number) => void; eligible?: (atMs: number) => boolean;
    onPending?: (atMs: number) => void;
  }) {
    vi.useFakeTimers({ now: 0 });
    const lookedAt: number[] = [];
    let settled: { atMs: number; value?: unknown; error?: unknown } | undefined;
    void waitForReceiptWithDeadline({
      txHash: '0xabc',
      receiptTimeoutMs: 60_000,
      pollIntervalMs: RPC_RECEIPT_POLL_INTERVAL_MS,
      earlyLookupsMs: options.earlyLookupsMs,
      getReceipt: async () => {
        const atMs = Date.now();
        lookedAt.push(atMs);
        if (options.lookupMs) await new Promise((resolve) => setTimeout(resolve, options.lookupMs));
        options.lookup?.(atMs);
        return atMs >= options.minedAtMs ? { status: 1 } : null;
      },
      isReceiptEligible: async () => options.eligible?.(Date.now()) ?? true,
      onPending: async () => { options.onPending?.(Date.now()); return { action: 'continue-polling' }; },
      assertSuccessfulReceipt: () => undefined,
      formatTimeoutMessage: () => 'timed out',
    }).then((value) => { settled = { atMs: Date.now(), value }; }, (error) => { settled = { atMs: Date.now(), error }; });
    for (let step = 0; step < 1_400 && !settled; step += 1) await vi.advanceTimersByTimeAsync(50);
    return { lookedAt, settled: settled! };
  }

  it('answers half a second after sending instead of two', async () => {
    expect((await run({ minedAtMs: 300 })).settled.atMs).toBe(2_000);
    const early = await run({ minedAtMs: 300, earlyLookupsMs: EARLY });
    expect(early.settled.atMs).toBe(500);
    expect(early.lookedAt).toEqual([0, 250, 500]);
  });

  it('says when an early lookup found the receipt, and only then', async () => {
    const foundAt = async (options: Parameters<typeof run>[0]) => receiptFoundEarly((await run(options)).settled.value as object);
    expect(await foundAt({ minedAtMs: 300, earlyLookupsMs: EARLY })).toEqual({ receiptFoundEarlyAtMs: 500 });
    expect(await foundAt({ minedAtMs: 0, earlyLookupsMs: EARLY })).toEqual({});
    expect(await foundAt({ minedAtMs: 1_500, earlyLookupsMs: EARLY })).toEqual({});
    expect(await foundAt({ minedAtMs: 300 })).toEqual({});
  });

  it('makes three more lookups at most, and keeps every regular one at its time', async () => {
    const regular = await run({ minedAtMs: 5_900, lookupMs: 100 });
    const early = await run({ minedAtMs: 5_900, lookupMs: 100, earlyLookupsMs: EARLY });
    expect(regular.lookedAt).toEqual([0, 2_100, 4_200, 6_300]);
    expect(early.lookedAt).toEqual([0, 350, 600, 1_100, 2_100, 4_200, 6_300]);
    expect(early.settled.atMs).toBe(regular.settled.atMs);
  });

  it('skips the early lookups when the first one took a second or failed', async () => {
    const slow = await run({ minedAtMs: 100, lookupMs: 1_000, earlyLookupsMs: EARLY });
    expect(slow.lookedAt).toEqual([0, 3_000]);
    let failures = 1;
    const failing = await run({
      minedAtMs: 100, earlyLookupsMs: EARLY,
      lookup: () => { if (failures-- > 0) throw Object.assign(new Error('offline'), { code: 'NETWORK_ERROR' }); },
    });
    expect(failing.lookedAt).toEqual([0, 2_000]);
  });

  it('looks at once when an early lookup ran past the regular one', async () => {
    const late = await run({
      minedAtMs: 1_500, earlyLookupsMs: [1_000], lookupMs: 900,
    });
    // First lookup 0-900, early one 1900-2800, the regular one due at 2900.
    expect(late.lookedAt).toEqual([0, 1_900]);
    const overrun = await run({ minedAtMs: 1_950, earlyLookupsMs: [1_800], lookupMs: 950 });
    // Early 2750-3700, past the regular one's 2950.
    expect(overrun.lookedAt).toEqual([0, 2_750]);
    const missed = await run({ minedAtMs: 2_800, earlyLookupsMs: [1_800], lookupMs: 950 });
    expect(missed.lookedAt).toEqual([0, 2_750, 3_700]);
  });

  it.each(['lookup', 'eligible'] as const)('leaves a final error from an early %s to the regular lookup', async (where) => {
    // Right at a new block an endpoint may refuse a header it is about to have.
    const refuseUntil = (untilMs: number) => (atMs: number) => {
      if (atMs > 0 && atMs < untilMs) throw new Error('header not found');
      return true;
    };
    const recovered = await run({ minedAtMs: 200, earlyLookupsMs: EARLY, [where]: refuseUntil(1_900) });
    expect(recovered.settled).toEqual({ atMs: 2_000, value: { status: 1 } });
    expect(recovered.lookedAt).toEqual([0, 250, 2_000]);
    const refused = await run({ minedAtMs: 200, earlyLookupsMs: EARLY, [where]: refuseUntil(3_000) });
    expect(refused.settled).toMatchObject({ atMs: 2_000, error: { message: 'header not found' } });
  });
});

describe('the adapter chooses the lookups', () => {
  function adapterOver(headAt: (atMs: number) => number, minedAtMs: number) {
    const adapter: any = new EVMChainAdapter({
      rpcUrl: 'http://127.0.0.1:59998', privateKey: PK, adminPrivateKey: ADMIN_PK,
      hubAddress: '0x0000000000000000000000000000000000000001', chainId: 'evm:31337', staticNetwork: false,
    });
    const lookedAt: number[] = [];
    const sent: string[] = [];
    let sentAtMs = 0;
    adapter.initialized = true;
    adapter.init = async () => {};
    adapter.rpcUrls = ['https://endpoint.example'];
    adapter.providers = [{
      getNetwork: async () => ({ chainId: 31337n }),
      getBlockNumber: async () => headAt(Date.now()),
      getBlock: async (number: number) => ({ number, hash: BLOCK_HASH, timestamp: 1 }),
      getTransactionReceipt: async (hash: string) => {
        lookedAt.push(Date.now() - sentAtMs);
        return Date.now() - sentAtMs >= minedAtMs
          ? { hash, status: 1, blockNumber: 10, blockHash: BLOCK_HASH, index: 0, logs: [] } : null;
      },
    }];
    adapter.broadcastSignedTransactionWithRetries = async (signedTx: string) => { sent.push(signedTx); sentAtMs = Date.now(); };
    const write = (label: string) => adapter.dispatchSerializedV10Write(
      adapter.signer, label, undefined,
      async () => ({ signedTx: '0x02', txHash: `0x${'ab'.repeat(32)}`, nonce: 1 }),
      () => { throw new Error('no receipt'); },
    );
    return { adapter, lookedAt, sent, write };
  }

  async function settle<T>(promise: Promise<T>): Promise<T> {
    let done = false;
    const watched = promise.finally(() => { done = true; });
    watched.catch(() => undefined);
    for (let step = 0; step < 400 && !done; step += 1) await vi.advanceTimersByTimeAsync(50);
    return watched;
  }

  it.each([
    ['0.2 s blocks', 200, 'publish', [0, 250, 500]],
    ['0.2 s blocks', 200, 'update', [0, 250, 500]],
    ['0.2 s blocks', 200, 'receipt batch', [0, 2_000]],
    ['2 s blocks', 2_000, 'publish', [0, 1_000]],
    ['5 s blocks', 5_000, 'publish', [0, 2_000]],
  ] as const)('%s (%i ms), %s: asks at %j and sends once', async (_name, blockMs, label, expected) => {
    vi.useFakeTimers({ now: 0, toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'] });
    const { adapter, lookedAt, sent, write } = adapterOver((atMs) => 1_000 + Math.floor(atMs / blockMs), 300);
    for (let read = 0; read < 5; read += 1) {
      await settle(adapter.getBlockNumber());
      await vi.advanceTimersByTimeAsync(12_000);
    }
    const startedAt = Date.now();
    const receipt = await settle(write(label));
    expect(receipt).toMatchObject({ status: 1 });
    expect(lookedAt).toEqual(expected);
    const last = expected[expected.length - 1]!;
    expect(receiptFoundEarly(receipt)).toEqual(last < 2_000 ? { receiptFoundEarlyAtMs: startedAt + last } : {});
    expect(sent).toHaveLength(1);
  });

  it('keeps the regular interval before it knows the chain', async () => {
    vi.useFakeTimers({ now: 0 });
    const { lookedAt, write } = adapterOver(() => 1_000, 300);
    await settle(write('publish'));
    expect(lookedAt).toEqual([0, 2_000]);
  });
});
