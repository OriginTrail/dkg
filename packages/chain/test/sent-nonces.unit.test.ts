// SPDX-License-Identifier: Apache-2.0
/**
 * A write is never signed at a nonce this node has used already just because an endpoint is behind.
 *
 * The adapter runs for real from preparation to receipt; only the endpoints are fakes. They share
 * one chain, which takes a transaction only at its wallet's next nonce, and each may answer the
 * pending count from behind.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { EVMChainAdapter } from '../src/evm-adapter.js';
import { RECOUNT_WINDOW_MS } from '../src/sent-nonces.js';

const PRIVATE_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const TARGET = `0x${'aa'.repeat(20)}`;
const BLOCK_HASH = `0x${'cd'.repeat(32)}`;
const iface = new ethers.Interface(['function doWrite(uint256 value)']);

type Count = (next: number) => number;

/** A chain where the wallet's next nonce is `next`; `counts` is what each endpoint makes of it. */
function setup(counts: Count[], next = 12) {
  const chain = { next, mines: true, status: 1, sent: [] as ethers.Transaction[], reads: counts.map(() => 0) };
  const accepted = new Set<string>();
  const providers = counts.map((count, i) => ({
    _isProvider: true,
    getNetwork: async () => ({ chainId: 100n, name: 'stub' }),
    resolveName: async (name: string) => name,
    estimateGas: async () => 100_000n,
    getBlockNumber: async () => 200,
    getBlock: async (tag: string | number) => (tag === 'latest'
      ? { number: 200, hash: `0x${'ee'.repeat(32)}`, baseFeePerGas: 100n }
      : { number: tag, hash: BLOCK_HASH }),
    send: async (method: string) => {
      if (method === 'eth_chainId' || method === 'eth_maxPriorityFeePerGas') return '0x64';
      throw new Error(`unexpected ${method}`);
    },
    getTransactionCount: async () => {
      chain.reads[i] += 1;
      return count(chain.next);
    },
    broadcastTransaction: async (signedTx: string) => {
      const tx = ethers.Transaction.from(signedTx);
      if (tx.nonce < chain.next) {
        throw Object.assign(
          new Error(`nonce has already been used: nonce too low: next nonce ${chain.next}, tx nonce ${tx.nonce}`),
          { code: 'NONCE_EXPIRED' },
        );
      }
      if (tx.nonce > chain.next) throw new Error(`gap: next nonce ${chain.next}, tx nonce ${tx.nonce}`);
      chain.next += 1;
      chain.sent.push(tx);
      accepted.add(tx.hash!);
      return tx;
    },
    getTransactionReceipt: async (hash: string) => (chain.mines && accepted.has(hash)
      ? { hash, blockNumber: 100, blockHash: BLOCK_HASH, index: 0, status: chain.status, logs: [] }
      : null),
  }));
  const adapter: any = new EVMChainAdapter({
    rpcUrl: 'http://127.0.0.1:59998',
    rpcUrls: counts.map((_, i) => `http://127.0.0.1:${59_998 + i}`),
    privateKey: PRIVATE_KEY,
    hubAddress: '0x0000000000000000000000000000000000000001',
    chainId: 'gnosis:100',
    receiptTimeoutMs: 20_000,
  });
  adapter.providers = providers;
  adapter.validatedRpcEndpoint = (provider: unknown) => ({
    rpcUrl: `http://127.0.0.1:${59_998 + providers.indexOf(provider as never)}`,
    providerForRequest: async () => provider,
  });
  const signer = new ethers.Wallet(PRIVATE_KEY);
  const contract = new ethers.Contract(TARGET, iface);
  let value = 0;
  /** A publish: signals the write-ahead record before it is sent. */
  const publish = (onBroadcast?: (signal: { txHash: string; nonce?: number }) => void) =>
    adapter.dispatchSerializedV10Write(signer, 'publish', onBroadcast, async () => adapter.signPreparedTransaction(
      await adapter.prepareAcrossProviders(contract, 'doWrite', [value += 1], signer, 'V10 publish'),
    ), () => { throw new Error('null receipt'); });
  /** Any other contract write: an approval, a registration, a storage proof. */
  const write = () => adapter.sendContractTransaction(contract, 'doWrite', [value += 1], signer, 'approve');
  return { chain, publish, write };
}

const nonces = (chain: { sent: ethers.Transaction[] }) => chain.sent.map((tx) => tx.nonce);
const upToDate: Count = (next) => next;

/** Up to date until `from` answers were given, then one transaction behind for `answers` of them. */
function behindFor(answers: number, from = 1): Count {
  let asked = 0;
  return (next) => {
    asked += 1;
    return asked > from && asked <= from + answers ? next - 1 : next;
  };
}

describe('the next nonce after a transaction of this node', () => {
  let warnings: string[];

  beforeEach(() => {
    vi.useFakeTimers({ now: 0 });
    warnings = [];
    vi.spyOn(console, 'warn').mockImplementation((message: unknown) => { warnings.push(String(message)); });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /** The outcome of `work` with every pause it makes elapsed, and how long it took. */
  async function settled<T>(work: Promise<T>): Promise<{ value?: T; error?: any; tookMs: number }> {
    const start = Date.now();
    let outcome: { value?: T; error?: any; tookMs: number } | undefined;
    work.then(
      (value) => { outcome = { value, tookMs: Date.now() - start }; },
      (error) => { outcome = { error, tookMs: Date.now() - start }; },
    );
    for (let i = 0; i < 1_000 && !outcome; i += 1) await vi.advanceTimersByTimeAsync(50);
    if (!outcome) throw new Error('did not settle');
    return outcome;
  }

  it('publishes again when the endpoint is behind the publish it has just given a receipt for', async () => {
    const { chain, publish } = setup([behindFor(3)]);
    expect((await settled(publish())).error).toBeUndefined();
    const recorded: Array<{ txHash: string; nonce?: number }> = [];
    const second = await settled(publish((signal) => { recorded.push(signal); }));

    expect(second.error).toBeUndefined();
    expect(nonces(chain)).toEqual([12, 13]);
    // The write-ahead record is made once and names the transaction that was sent.
    expect(recorded).toEqual([{ txHash: chain.sent[1].hash, nonce: 13 }]);
    expect(second.value).toMatchObject({ hash: chain.sent[1].hash });
    expect(second.tookMs).toBeLessThan(2_000);
  });

  it('does the same for a publish after another write of the wallet, and the other way round', async () => {
    const afterWrite = setup([behindFor(2)]);
    expect((await settled(afterWrite.write())).error).toBeUndefined();
    expect((await settled(afterWrite.publish())).error).toBeUndefined();
    expect(nonces(afterWrite.chain)).toEqual([12, 13]);

    const afterPublish = setup([behindFor(2)]);
    expect((await settled(afterPublish.publish())).error).toBeUndefined();
    expect((await settled(afterPublish.write())).error).toBeUndefined();
    expect(nonces(afterPublish.chain)).toEqual([12, 13]);
  });

  it('counts a write that was mined and reverted: its nonce is used, too', async () => {
    const { chain, write } = setup([behindFor(2)]);
    chain.status = 0;
    expect((await settled(write())).error).toMatchObject({ code: 'CALL_EXCEPTION' });
    chain.status = 1;
    expect((await settled(write())).error).toBeUndefined();
    expect(nonces(chain)).toEqual([12, 13]);
  });

  it('does not compete with an own transaction that is sent but not mined yet', async () => {
    const { chain, publish } = setup([behindFor(2)]);
    chain.mines = false;
    const first = publish();
    first.catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    const second = publish();
    await vi.advanceTimersByTimeAsync(900);
    expect(nonces(chain)).toEqual([12, 13]);
    chain.mines = true;
    expect((await settled(Promise.all([first, second]))).error).toBeUndefined();
  });

  it('asks the next endpoint at once when the first one stays behind', async () => {
    const { chain, publish } = setup([behindFor(1_000), upToDate]);
    await settled(publish());
    const second = await settled(publish());
    expect(second.error).toBeUndefined();
    expect(nonces(chain)).toEqual([12, 13]);
    expect(second.tookMs).toBeLessThanOrEqual(50);
  });

  it('reads the count once per write while the endpoint is up to date', async () => {
    const { chain, publish, write } = setup([upToDate]);
    await settled(publish());
    await settled(write());
    await settled(publish());
    expect(nonces(chain)).toEqual([12, 13, 14]);
    expect(chain.reads).toEqual([3]);
    expect(warnings.filter((line) => line.includes('nonce'))).toEqual([]);
  });

  it('takes a higher count as it is: another program may send from the same wallet', async () => {
    const { chain, publish } = setup([upToDate]);
    await settled(publish());
    chain.next = 20;
    await settled(publish());
    expect(nonces(chain)).toEqual([12, 20]);
    expect(chain.reads).toEqual([2]);
  });

  it('leaves no gap when the transaction is gone from the chain, and waits for it only once', async () => {
    const { chain, publish } = setup([upToDate]);
    await settled(publish());
    await settled(publish());
    chain.next = 5; // a local chain that started over, or a block that was removed
    const after = await settled(publish());
    expect(after.error).toBeUndefined();
    expect(after.tookMs).toBeLessThanOrEqual(RECOUNT_WINDOW_MS + 50);
    const next = await settled(publish());
    expect(next.tookMs).toBeLessThanOrEqual(50);
    expect(nonces(chain)).toEqual([12, 13, 5, 6]);
  });

  it('fails as before, with nothing sent, when no endpoint catches up in time', async () => {
    const { chain, publish } = setup([behindFor(1_000)]);
    await settled(publish());
    const second = await settled(publish());
    expect(second.error).toMatchObject({ code: 'NONCE_EXPIRED' });
    expect(second.tookMs).toBeLessThanOrEqual(RECOUNT_WINDOW_MS + 50);
    expect(nonces(chain)).toEqual([12]);
  });

  it('keeps the last answer when asking again fails', async () => {
    let asked = 0;
    const { chain, publish } = setup([(next) => {
      asked += 1;
      if (asked === 2) return next - 1;
      if (asked === 3) throw Object.assign(new Error('503 service unavailable'), { status: 503 });
      return next;
    }]);
    await settled(publish());
    expect((await settled(publish())).error).toBeUndefined();
    expect(nonces(chain)).toEqual([12, 13]);
  });
});
