// SPDX-License-Identifier: Apache-2.0
/**
 * A write is prepared only by an endpoint that has seen the wallet's last transaction.
 *
 * The adapter runs for real, from the allowance check to the receipt. What stands in: the endpoints
 * are provider objects without HTTP, they share one simulated chain (a nonce, a TRAC allowance and
 * a fixed gas estimate), and the clock is a fake one. An endpoint that is behind answers everything,
 * count, allowance and estimate, from the state before the last transactions.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { EVMChainAdapter } from '../src/evm-adapter.js';
import { NONCE_WAIT_MS } from '../src/sent-nonces.js';

const PRIVATE_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const KA = `0x${'aa'.repeat(20)}`;
const TOKEN = `0x${'bb'.repeat(20)}`;
const BLOCK_HASH = `0x${'cd'.repeat(32)}`;
const COST = 5n;
const kaInterface = new ethers.Interface(['function publish(uint256 id)', 'function other(uint256 id)']);
const tokenInterface = new ethers.Interface([
  'function approve(address spender, uint256 amount)',
  'function allowance(address owner, address spender) view returns (uint256)',
]);

interface State { next: number; allowance: bigint }

/** One endpoint: how many transactions it is behind, and what a test makes it do. */
interface Endpoint {
  behind: number;
  asked: { count: number; estimate: number; sends: number };
  onCount?: () => Promise<void> | void;
  onEstimate?: () => void;
}

function methodOf(data: string): string {
  return (kaInterface.parseTransaction({ data }) ?? tokenInterface.parseTransaction({ data }))!.name;
}

/** The state after `data`, or undefined when it reverts. */
function execute(state: State, data: string): State | undefined {
  const next = state.next + 1;
  const method = methodOf(data);
  if (method === 'approve') return { next, allowance: tokenInterface.parseTransaction({ data })!.args.amount as bigint };
  if (method === 'publish') return state.allowance < COST ? undefined : { next, allowance: state.allowance - COST };
  return { next, allowance: state.allowance };
}

function setup(endpointCount = 1) {
  const chain = {
    history: [{ next: 12, allowance: 0n }] as State[],
    mines: true,
    revertNext: false,
    sent: [] as Array<{ nonce: number; method: string; hash: string }>,
    receipts: new Map<string, number>(),
  };
  const tip = () => chain.history[chain.history.length - 1];
  const endpoints: Endpoint[] = Array.from({ length: endpointCount }, () => ({
    behind: 0, asked: { count: 0, estimate: 0, sends: 0 },
  }));
  const providers = endpoints.map((endpoint) => {
    const view = () => chain.history[Math.max(0, chain.history.length - 1 - endpoint.behind)];
    return {
      _isProvider: true,
      getNetwork: async () => ({ chainId: 100n, name: 'stub' }),
      resolveName: async (name: string) => name,
      getBlockNumber: async () => 200,
      getBlock: async (tag: string | number) => (tag === 'latest'
        ? { number: 200, hash: `0x${'ee'.repeat(32)}`, baseFeePerGas: 100n }
        : { number: tag, hash: BLOCK_HASH }),
      send: async (method: string) => {
        if (method === 'eth_chainId' || method === 'eth_maxPriorityFeePerGas') return '0x64';
        throw new Error(`unexpected ${method}`);
      },
      call: async () => tokenInterface.encodeFunctionResult('allowance', [view().allowance]),
      getTransactionCount: async () => {
        endpoint.asked.count += 1;
        await endpoint.onCount?.();
        return view().next;
      },
      estimateGas: async (tx: { data: string }) => {
        endpoint.asked.estimate += 1;
        const reverts = execute(view(), tx.data) === undefined;
        endpoint.onEstimate?.();
        if (reverts) throw Object.assign(new Error('execution reverted: TooLowAllowance'), { code: 'CALL_EXCEPTION' });
        return 100_000n;
      },
      broadcastTransaction: async (signedTx: string) => {
        endpoint.asked.sends += 1;
        const tx = ethers.Transaction.from(signedTx);
        const { next } = tip();
        if (tx.nonce < next) {
          throw Object.assign(
            new Error(`nonce has already been used: nonce too low: next nonce ${next}, tx nonce ${tx.nonce}`),
            { code: 'NONCE_EXPIRED' },
          );
        }
        if (tx.nonce > next) throw new Error(`gap: next nonce ${next}, tx nonce ${tx.nonce}`);
        const after = chain.revertNext ? undefined : execute(tip(), tx.data);
        chain.revertNext = false;
        chain.receipts.set(tx.hash!, after ? 1 : 0);
        chain.history.push(after ?? { ...tip(), next: next + 1 });
        chain.sent.push({ nonce: tx.nonce, method: methodOf(tx.data), hash: tx.hash! });
        return tx;
      },
      getTransactionReceipt: async (hash: string) => (chain.mines && chain.receipts.has(hash)
        ? { hash, blockNumber: 100, blockHash: BLOCK_HASH, index: 0, status: chain.receipts.get(hash), logs: [] }
        : null),
    };
  });
  const urls = endpoints.map((_, i) => `http://127.0.0.1:${59_990 + i}`);
  const adapter: any = new EVMChainAdapter({
    rpcUrl: urls[0],
    rpcUrls: urls,
    privateKey: PRIVATE_KEY,
    hubAddress: '0x0000000000000000000000000000000000000001',
    chainId: 'gnosis:100',
    receiptTimeoutMs: 20_000,
  });
  adapter.providers = providers;
  adapter.validatedRpcEndpoint = (provider: unknown) => ({
    rpcUrl: urls[providers.indexOf(provider as never)],
    providerForRequest: async () => provider,
  });
  const signer = new ethers.Wallet(PRIVATE_KEY);
  adapter.contracts.token = new ethers.Contract(TOKEN, tokenInterface);
  const ka = new ethers.Contract(KA, kaInterface);
  let id = 0;
  /** The publish path as `createKnowledgeAssets` runs it: approve if needed, prepare, record, send. */
  const publish = (onBroadcast?: (signal: { txHash: string; nonce?: number }) => void) =>
    adapter.dispatchSerializedV10Write(signer, 'publish', onBroadcast, async (ctx: any) => {
      await adapter.ensureV10ApproveTrac(signer, KA, COST, 'approve', false, ctx.sendContractTransaction);
      return adapter.signPreparedTransaction(await adapter.prepareV10WithAllowanceRecovery(
        signer, ka, 'publish', id += 1, KA, COST, 'approve again', ctx.sendContractTransaction,
      ));
    }, () => { throw new Error('null receipt'); });
  /** Any other contract write of the wallet. */
  const write = () => adapter.sendContractTransaction(ka, 'other', [id += 1], signer, 'other write');
  return { chain, endpoints, publish, write };
}

type Chain = ReturnType<typeof setup>['chain'];
const sent = (chain: Chain) => chain.sent.map((tx) => `${tx.nonce} ${tx.method}`);
const reverted = (chain: Chain) => [...chain.receipts.values()].filter((status) => status === 0).length;
const catchesUpAfter = (endpoint: Endpoint, ms: number, behind = 1) => {
  endpoint.behind = behind;
  setTimeout(() => { endpoint.behind = 0; }, ms);
};

describe('a write after a transaction of this node', () => {
  let warnings: string[];

  beforeEach(() => {
    vi.useFakeTimers({ now: 0 });
    warnings = [];
    vi.spyOn(console, 'warn').mockImplementation((message: unknown) => { warnings.push(String(message)); });
    vi.spyOn(console, 'log').mockImplementation(() => {});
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
    for (let i = 0; i < 2_000 && !outcome; i += 1) await vi.advanceTimersByTimeAsync(50);
    if (!outcome) throw new Error('did not settle');
    return outcome;
  }

  it('waits for the endpoint and approves again, when it still shows the allowance the last publish used up', async () => {
    const { chain, endpoints, publish } = setup();
    expect((await settled(publish())).error).toBeUndefined();
    catchesUpAfter(endpoints[0], 3_000);
    const recorded: Array<{ txHash: string; nonce?: number }> = [];
    const second = await settled(publish((signal) => { recorded.push(signal); }));

    expect(second.error).toBeUndefined();
    expect(sent(chain)).toEqual(['12 approve', '13 publish', '14 approve', '15 publish']);
    expect(reverted(chain)).toBe(0);
    // The write-ahead record is made once and names the publish that was sent.
    expect(recorded).toEqual([{ txHash: chain.sent[3].hash, nonce: 15 }]);
  });

  it('never pairs an estimate from before the last transaction with the nonce after it', async () => {
    const { chain, endpoints, publish } = setup();
    await settled(publish());
    // The endpoint catches up right after its next estimate, which would be the outdated one.
    const [endpoint] = endpoints;
    endpoint.behind = 1;
    endpoint.onEstimate = () => { endpoint.behind = 0; };
    setTimeout(() => { endpoint.behind = 0; }, 3_000);

    expect((await settled(publish())).error).toBeUndefined();
    expect(sent(chain)).toEqual(['12 approve', '13 publish', '14 approve', '15 publish']);
    expect(reverted(chain)).toBe(0);
  });

  it('passes over the endpoint that is behind: it neither prepares nor gets the send first', async () => {
    const { chain, endpoints, publish } = setup(2);
    await settled(publish());
    const [first, second] = endpoints;
    first.behind = 1;
    first.asked = { count: 0, estimate: 0, sends: 0 };
    const outcome = await settled(publish());

    expect(outcome.error).toBeUndefined();
    expect(outcome.tookMs).toBeLessThanOrEqual(50);
    expect(sent(chain)).toEqual(['12 approve', '13 publish', '14 approve', '15 publish']);
    expect(reverted(chain)).toBe(0);
    expect(first.asked).toMatchObject({ estimate: 0, sends: 0 });
    expect(second.asked.sends).toBe(2);
  });

  it('covers other contract writes of the wallet, before and after a publish', async () => {
    const { chain, endpoints, publish, write } = setup();
    for (const next of [write, publish, write]) {
      catchesUpAfter(endpoints[0], 1_500);
      expect((await settled(next())).error).toBeUndefined();
    }
    expect(sent(chain)).toEqual(['12 other', '13 approve', '14 publish', '15 other']);
  });

  it('counts a write that was mined and reverted: its nonce is used, too', async () => {
    const { chain, endpoints, write } = setup();
    chain.revertNext = true;
    expect((await settled(write())).error).toMatchObject({ code: 'CALL_EXCEPTION' });
    catchesUpAfter(endpoints[0], 1_500);
    expect((await settled(write())).error).toBeUndefined();
    expect(sent(chain)).toEqual(['12 other', '13 other']);
  });

  it('does not compete with an own transaction that is sent but not mined yet', async () => {
    const { chain, endpoints, publish } = setup();
    await settled(publish());
    chain.history[chain.history.length - 1].allowance = COST;
    chain.mines = false;
    const first = publish();
    first.catch(() => {});
    await vi.advanceTimersByTimeAsync(0);
    chain.history[chain.history.length - 1].allowance = COST;
    catchesUpAfter(endpoints[0], 1_500);
    const second = publish();
    await vi.advanceTimersByTimeAsync(3_000);
    chain.mines = true;
    expect((await settled(Promise.all([first, second]))).error).toBeUndefined();
    expect(sent(chain)).toEqual(['12 approve', '13 publish', '14 publish', '15 publish']);
  });

  it('asks for the count once per write while the endpoint is up to date', async () => {
    const { chain, endpoints, write } = setup();
    for (let i = 0; i < 3; i += 1) expect((await settled(write())).tookMs).toBeLessThanOrEqual(50);
    expect(sent(chain)).toEqual(['12 other', '13 other', '14 other']);
    expect(endpoints[0].asked).toEqual({ count: 3, estimate: 3, sends: 3 });
    expect(warnings).toEqual([]);
  });

  it('takes a higher count as it is: another program may send from the same wallet', async () => {
    const { chain, write } = setup();
    await settled(write());
    chain.history.push({ next: 20, allowance: 0n });
    await settled(write());
    expect(sent(chain)).toEqual(['12 other', '20 other']);
  });

  it('leaves no gap when the transaction is gone from the chain, and waits for it only once', async () => {
    const { chain, write } = setup();
    await settled(write());
    await settled(write());
    chain.history = [{ next: 5, allowance: 0n }]; // a local chain that started over, or a removed block
    const after = await settled(write());
    expect(after.error).toBeUndefined();
    expect(after.tookMs).toBeLessThanOrEqual(NONCE_WAIT_MS + 50);
    expect((await settled(write())).tookMs).toBeLessThanOrEqual(50);
    expect(sent(chain)).toEqual(['12 other', '13 other', '5 other', '6 other']);
  });

  it('fails as before, with nothing sent, when no endpoint catches up in time', async () => {
    const { chain, endpoints, publish } = setup();
    await settled(publish());
    endpoints[0].behind = 1;
    const second = await settled(publish());
    expect(second.error).toMatchObject({ code: 'NONCE_EXPIRED' });
    expect(second.tookMs).toBeLessThanOrEqual(NONCE_WAIT_MS + 50);
    expect(sent(chain)).toEqual(['12 approve', '13 publish']);
  });

  it('goes on waiting when an endpoint fails in between', async () => {
    const { chain, endpoints, write } = setup();
    await settled(write());
    const [endpoint] = endpoints;
    catchesUpAfter(endpoint, 1_500);
    endpoint.onCount = () => {
      if (endpoint.asked.count === 3) throw Object.assign(new Error('503 service unavailable'), { status: 503 });
    };
    expect((await settled(write())).error).toBeUndefined();
    expect(sent(chain)).toEqual(['12 other', '13 other']);
  });

  it('keeps to its limit when the other endpoint hangs', async () => {
    const { chain, endpoints, write } = setup(2);
    await settled(write());
    const [first, second] = endpoints;
    first.behind = 1;
    second.onCount = () => new Promise<void>(() => {});
    const outcome = await settled(write());
    // Behind on one, silent on the other: the wait ends, and the write is refused at the used nonce.
    expect(outcome.error).toMatchObject({ code: 'NONCE_EXPIRED' });
    expect(outcome.tookMs).toBeLessThanOrEqual(NONCE_WAIT_MS + 100);
    expect(sent(chain)).toEqual(['12 other']);
  });
});
