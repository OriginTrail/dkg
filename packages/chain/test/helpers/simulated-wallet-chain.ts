// SPDX-License-Identifier: Apache-2.0
/**
 * One simulated chain behind provider objects without HTTP, for tests of what a wallet's writes do
 * to each other. The adapter runs for real, from the allowance check to the receipt.
 *
 * As on a real endpoint, the pending count includes a transaction from the moment it is accepted,
 * while allowances and gas estimates come from the last mined state. An endpoint that is `behind`
 * answers all three from before the last transactions. The gas estimate is a fixed number and the
 * contracts are two allowances, so nothing here proves what the real contracts do. Use fake timers.
 */
import { vi } from 'vitest';
import { ethers } from 'ethers';
import { EVMChainAdapter } from '../../src/evm-adapter.js';
import type { ApprovalPolicy } from '../../src/chain-adapter.js';

const PRIVATE_KEY = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const KA = `0x${'aa'.repeat(20)}`;
const TOKEN = `0x${'bb'.repeat(20)}`;
const GRAPHS = `0x${'cc'.repeat(20)}`;
const BLOCK_HASH = `0x${'cd'.repeat(32)}`;
export const COST = 5n;
export const DEPOSIT = 7n;
const contracts = new ethers.Interface([
  'function approve(address spender, uint256 amount)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function publish(uint256 id)',
  'function update(uint256 id)',
  'function other(uint256 id)',
  'function createContextGraph(address[] agents, uint256 batch, uint8 access, uint8 publish, address authority, uint256 account, bytes32 nameHash)',
]);

/** The chain after a transaction. `minedAt` is when its receipt appears and its effect can be read. */
interface State { next: number; allowance: Record<string, bigint>; minedAt: number }

/** One endpoint: how many transactions it is behind, and what a test makes it do. */
export interface SimulatedEndpoint {
  behind: number;
  /** It accepts transactions, but its answers to the sends are lost. */
  losesAnswers: boolean;
  asked: { count: number; estimate: number; sends: number; allowance: number };
  onCount?: () => Promise<void> | void;
  onEstimate?: () => void;
}

/** The allowances after a call, or undefined when it reverts. */
function execute(allowance: State['allowance'], to: string, data: string): State['allowance'] | undefined {
  const { name, args } = contracts.parseTransaction({ data })!;
  if (name === 'approve') return { ...allowance, [String(args.spender).toLowerCase()]: args.amount as bigint };
  if (name === 'other') return allowance;
  const left = (allowance[to.toLowerCase()] ?? 0n) - (name === 'createContextGraph' ? DEPOSIT : COST);
  return left < 0n ? undefined : { ...allowance, [to.toLowerCase()]: left };
}

export function simulatedWalletChain(options: { endpoints?: number; approvalPolicy?: ApprovalPolicy } = {}) {
  const chain = {
    states: [{ next: 12, allowance: {}, minedAt: 0 }] as State[],
    /** How long a transaction sent from now on takes to be mined; never before an earlier one. */
    blockMs: 0,
    revertNext: false,
    sent: [] as Array<{ nonce: number; method: string; hash: string }>,
    receipts: new Map<string, { status: number; minedAt: number }>(),
    depositReads: 0,
  };
  const tip = () => chain.states[chain.states.length - 1];
  const endpoints: SimulatedEndpoint[] = Array.from({ length: options.endpoints ?? 1 }, () => ({
    behind: 0, losesAnswers: false, asked: { count: 0, estimate: 0, sends: 0, allowance: 0 },
  }));
  const providers = endpoints.map((endpoint) => {
    const known = () => chain.states.slice(0, Math.max(1, chain.states.length - endpoint.behind));
    const mined = () => known().filter((state) => state.minedAt <= Date.now()).pop()!;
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
      call: async (tx: { data: string }) => {
        endpoint.asked.allowance += 1;
        const spender = String(contracts.decodeFunctionData('allowance', tx.data)[1]).toLowerCase();
        return contracts.encodeFunctionResult('allowance', [mined().allowance[spender] ?? 0n]);
      },
      getTransactionCount: async () => {
        endpoint.asked.count += 1;
        await endpoint.onCount?.();
        return known().pop()!.next;
      },
      estimateGas: async (tx: { to: string; data: string }) => {
        endpoint.asked.estimate += 1;
        const reverts = execute(mined().allowance, tx.to, tx.data) === undefined;
        endpoint.onEstimate?.();
        if (reverts) throw Object.assign(new Error('execution reverted: TooLowAllowance'), { code: 'CALL_EXCEPTION' });
        return 100_000n;
      },
      broadcastTransaction: async (signedTx: string) => {
        endpoint.asked.sends += 1;
        const tx = ethers.Transaction.from(signedTx);
        const { next, allowance, minedAt: before } = tip();
        if (tx.nonce < next) {
          throw Object.assign(
            new Error(`nonce has already been used: nonce too low: next nonce ${next}, tx nonce ${tx.nonce}`),
            { code: 'NONCE_EXPIRED' },
          );
        }
        if (tx.nonce > next) throw new Error(`gap: next nonce ${next}, tx nonce ${tx.nonce}`);
        const after = chain.revertNext ? undefined : execute(allowance, tx.to!, tx.data);
        chain.revertNext = false;
        const minedAt = Math.max(before, Date.now() + chain.blockMs);
        chain.receipts.set(tx.hash!, { status: after ? 1 : 0, minedAt });
        chain.states.push({ next: next + 1, allowance: after ?? allowance, minedAt });
        chain.sent.push({ nonce: tx.nonce, method: contracts.parseTransaction({ data: tx.data })!.name, hash: tx.hash! });
        if (endpoint.losesAnswers) throw Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });
        return tx;
      },
      getTransaction: async () => null,
      getTransactionReceipt: async (hash: string) => {
        const receipt = chain.receipts.get(hash);
        return receipt && receipt.minedAt <= Date.now()
          ? { hash, blockNumber: 100, blockHash: BLOCK_HASH, index: 0, status: receipt.status, logs: [{ topics: [], data: '0x' }] }
          : null;
      },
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
    ...(options.approvalPolicy ? { approvalPolicy: options.approvalPolicy } : {}),
  });
  adapter.providers = providers;
  adapter.validatedRpcEndpoint = (provider: unknown) => ({
    rpcUrl: urls[providers.indexOf(provider as never)],
    providerForRequest: async () => provider,
  });
  adapter.init = async () => {};
  const { signer } = adapter;
  adapter.contracts.token = new ethers.Contract(TOKEN, contracts);
  adapter.contracts.contextGraphs = new ethers.Contract(GRAPHS, contracts);
  adapter.contracts.contextGraphStorage = {
    interface: { parseLog: () => ({ name: 'ContextGraphCreated', args: { contextGraphId: 7n } }) },
  };
  const parameters = {
    connect: () => parameters,
    contextGraphRegistrationDeposit: async () => { chain.depositReads += 1; return DEPOSIT; },
  };
  adapter.contracts.parametersStorage = parameters;
  const ka = new ethers.Contract(KA, contracts);
  let id = 0;
  /** The publish and update path as the adapter's callers run it: approve if needed, prepare, record, send. */
  const publish = (onBroadcast?: (signal: { txHash: string; nonce?: number }) => void, method = 'publish') =>
    adapter.dispatchSerializedV10Write(signer, method, onBroadcast, async (ctx: any) => {
      await adapter.ensureV10ApproveTrac(signer, KA, COST, 'approve', false, ctx.sendContractTransaction);
      return adapter.signPreparedTransaction(await adapter.prepareV10WithAllowanceRecovery(
        signer, ka, method, id += 1, KA, COST, 'approve again', ctx.sendContractTransaction,
      ));
    }, () => { throw new Error('null receipt'); });
  return {
    chain,
    endpoints,
    publish,
    update: () => publish(undefined, 'update'),
    register: () => adapter.createOnChainContextGraph({ accessPolicy: 1, publishPolicy: 0 }),
    /** Any other contract write of the wallet. */
    write: () => adapter.sendContractTransaction(ka, 'other', [id += 1], signer, 'other write'),
    /** The last write didn't take its TRAC, for example because a Conviction Account paid. */
    leaveAllowance: () => { tip().allowance = { ...chain.states[1].allowance }; },
    sent: () => chain.sent.map((tx) => `${tx.nonce} ${tx.method}`),
    reverted: () => [...chain.receipts.values()].filter((receipt) => receipt.status === 0).length,
  };
}

/** Fake timers and a quiet console; returns the warnings. */
export function fakeClock(): string[] {
  const warnings: string[] = [];
  vi.useFakeTimers({ now: 0 });
  vi.spyOn(console, 'warn').mockImplementation((message: unknown) => { warnings.push(String(message)); });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  return warnings;
}

/** The outcome of `work` with every pause it makes elapsed, and how long it took. */
export async function settled<T>(work: Promise<T>): Promise<{ value?: T; error?: any; tookMs: number }> {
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
