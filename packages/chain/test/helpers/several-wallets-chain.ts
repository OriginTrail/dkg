// SPDX-License-Identifier: Apache-2.0
/**
 * One simulated chain with several wallets of one node, each with its own gas money, TRAC, allowance and
 * nonce, behind a provider object without HTTP. The adapter runs for real, from the choice of the
 * wallet to the receipt.
 *
 * As on a real endpoint, a gas estimate with a fee fails without a reason when the balance does not
 * cover it, and a send is refused in the endpoint's own words. Each write costs its whole gas limit.
 * The contracts are two allowances and a list, so nothing here proves what the real ones do.
 */
import { ethers } from 'ethers';
import { EVMChainAdapter } from '../../src/evm-adapter.js';
import type { V10PublishParams } from '../../src/chain-adapter.js';
import type { EVMAdapterConfig } from '../../src/evm-adapter-types.js';

const KA = `0x${'aa'.repeat(20)}`;
const TOKEN = `0x${'bb'.repeat(20)}`;
const GRAPHS = `0x${'cc'.repeat(20)}`;
const ASK = `0x${'dd'.repeat(20)}`;
const STORAGE = `0x${'ee'.repeat(20)}`;
const BLOCK_HASH = `0x${'cd'.repeat(32)}`;
const AUTHOR = `0x${'12'.repeat(20)}`;
export const EPOCHS = 12;
export const TRAC = 1_000n;
const GAS: Record<string, bigint> = { approve: 40_000n, publish: 100_000n, update: 100_000n, other: 50_000n };

const abi = new ethers.Interface([
  'function approve(address spender, uint256 amount)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function balanceOf(address owner) view returns (uint256)',
  'function isAuthorizedPublisher(uint256 graph, address wallet) view returns (bool)',
  'function getStakeWeightedAverageAsk() view returns (uint256)',
  'function publish(tuple(uint256 reservedKaId, uint256 epochs, uint256 tokenAmount) p)',
  'function update(uint256 id)',
  'function other(uint256 id)',
]);

export interface SimulatedWallet {
  readonly address: string;
  native: bigint;
  trac: bigint;
  allowance: bigint;
  nonce: number;
  authorized: boolean;
}

/** What a write of `gas` costs at the price every transaction here gets. */
export const costOf = (gas: bigint): bigint => gas * FEE;
/** The least the adapter offers on this chain, far above the base fee here. */
const FEE = 2_000_000_000n;
/** The publish's gas limit has a quarter on top of the estimate. */
export const PUBLISH_COST = costOf(125_000n);
export const APPROVAL_COST = costOf(GAS.approve!);
export const PLENTY = PUBLISH_COST * 1_000n;

/** The endpoint's answer to a transaction its wallet can't pay for, as ethers passes it on. */
export function refusedByEndpoint(have: bigint, want: bigint): Error {
  return ethers.makeError('insufficient funds for intrinsic transaction cost', 'INSUFFICIENT_FUNDS', {
    transaction: {} as never,
    info: { error: { code: -32003, message: `insufficient funds for gas * price + value: have ${have} want ${want}` } },
  });
}

/** `balances`: the gas money of each wallet, in the order of the node's pool. All of them have TRAC. */
export function severalWalletsChain(balances: bigint[], config: Partial<EVMAdapterConfig> = {}) {
  const keys = balances.map((_, i) => `0x${String(i + 1).repeat(64)}`);
  const wallets: SimulatedWallet[] = balances.map((native, i) => ({
    address: new ethers.Wallet(keys[i]!).address, native, trac: 1_000_000n, allowance: 0n, nonce: 7, authorized: true,
  }));
  const walletOf = (address: unknown) => wallets.find((w) => w.address.toLowerCase() === String(address).toLowerCase())!;
  const chain = {
    sent: [] as Array<{ from: string; method: string; nonce: number; hash: string }>,
    asked: { balance: 0, estimate: 0, sends: 0, trac: 0 },
    /** Runs before the endpoint looks at a send; what it throws is the endpoint's answer. */
    onSend: undefined as ((method: string, from: SimulatedWallet) => void) | undefined,
    onBalance: undefined as (() => void) | undefined,
    /** How long a transaction takes to be mined. */
    blockMs: 0,
    receipts: new Map<string, { minedAt: number; from: string; id: bigint }>(),
  };
  const costOfTx = (tx: { gasLimit?: unknown; maxFeePerGas?: unknown }) =>
    BigInt(tx.gasLimit as bigint) * BigInt(tx.maxFeePerGas as bigint);
  const provider = {
    _isProvider: true,
    getNetwork: async () => ({ chainId: 100n, name: 'stub' }),
    resolveName: async (name: string) => name,
    getBlockNumber: async () => 200,
    getBlock: async (tag: string | number) => (tag === 'latest'
      ? { number: 200, hash: `0x${'ef'.repeat(32)}`, baseFeePerGas: 100n, timestamp: 1 }
      : { number: tag, hash: BLOCK_HASH, timestamp: 1 }),
    send: async (method: string) => {
      if (method === 'eth_chainId' || method === 'eth_maxPriorityFeePerGas') return '0x64';
      throw new Error(`unexpected ${method}`);
    },
    getBalance: async (address: string) => {
      chain.asked.balance += 1;
      chain.onBalance?.();
      return walletOf(address).native;
    },
    call: async (tx: { data: string }) => {
      const { name, args } = abi.parseTransaction({ data: tx.data })!;
      if (name === 'balanceOf') chain.asked.trac += 1;
      const result = name === 'allowance' ? walletOf(args[0]).allowance
        : name === 'balanceOf' ? walletOf(args[0]).trac
          : name === 'isAuthorizedPublisher' ? walletOf(args[1]).authorized : 1_024n;
      return abi.encodeFunctionResult(name, [result]);
    },
    getTransactionCount: async (address: string) => walletOf(address).nonce,
    estimateGas: async (tx: { from: string; data: string; maxFeePerGas?: bigint }) => {
      chain.asked.estimate += 1;
      const wallet = walletOf(tx.from);
      const gas = GAS[abi.parseTransaction({ data: tx.data })!.name]!;
      if (tx.maxFeePerGas != null && wallet.native < gas * BigInt(tx.maxFeePerGas)) {
        throw ethers.makeError('missing revert data', 'CALL_EXCEPTION', {
          action: 'estimateGas', data: null, reason: null, transaction: { to: null, data: '0x' }, invocation: null, revert: null,
        });
      }
      return gas;
    },
    broadcastTransaction: async (signedTx: string) => {
      chain.asked.sends += 1;
      const tx = ethers.Transaction.from(signedTx);
      const { name, args } = abi.parseTransaction({ data: tx.data })!;
      const wallet = walletOf(tx.from);
      chain.onSend?.(name, wallet);
      if (tx.nonce !== wallet.nonce) throw new Error(`expected nonce ${wallet.nonce}, got ${tx.nonce}`);
      if (wallet.native < costOfTx(tx)) throw refusedByEndpoint(wallet.native, costOfTx(tx));
      wallet.nonce += 1;
      wallet.native -= costOfTx(tx);
      if (name === 'approve') wallet.allowance = args.amount as bigint;
      if (name === 'publish') {
        wallet.allowance -= args.p.tokenAmount as bigint;
        wallet.trac -= args.p.tokenAmount as bigint;
      }
      chain.sent.push({ from: wallet.address, method: name, nonce: tx.nonce, hash: tx.hash! });
      chain.receipts.set(tx.hash!, {
        minedAt: Date.now() + chain.blockMs, from: wallet.address, id: name === 'publish' ? args.p.reservedKaId as bigint : 0n,
      });
      return tx;
    },
    getTransaction: async () => null,
    getTransactionReceipt: async (hash: string) => {
      const receipt = chain.receipts.get(hash);
      return receipt && receipt.minedAt <= Date.now() ? {
        hash, blockNumber: 100, blockHash: BLOCK_HASH, index: 0, status: 1,
        logs: [{ address: STORAGE, topics: [], data: ethers.toBeHex(receipt.id, 32) }],
      } : null;
    },
  };
  const url = 'http://127.0.0.1:59990';
  const adapter: any = new EVMChainAdapter({
    rpcUrl: url, rpcUrls: [url], privateKey: keys[0]!, additionalKeys: keys.slice(1),
    hubAddress: '0x0000000000000000000000000000000000000001', chainId: 'gnosis:100', receiptTimeoutMs: 20_000, ...config,
  });
  adapter.providers = [provider];
  adapter.provider = provider;
  adapter.validatedRpcEndpoint = () => ({ rpcUrl: url, providerForRequest: async () => provider });
  adapter.init = async () => {};
  adapter.getFinalizedBlockTimestamp = async () => 1;
  adapter.contracts.token = new ethers.Contract(TOKEN, abi);
  adapter.contracts.contextGraphs = new ethers.Contract(GRAPHS, abi);
  adapter.contracts.askStorage = new ethers.Contract(ASK, abi);
  adapter.contracts.knowledgeAssetsLifecycle = new ethers.Contract(KA, abi);
  adapter.contracts.knowledgeAssetStorage = {
    target: STORAGE,
    interface: { parseLog: ({ data }: { data: string }) => ({ name: 'KnowledgeAssetCreated', args: { id: BigInt(data), author: AUTHOR } }) },
  };
  for (const { address } of wallets) adapter.registeredOperationalAddresses.add(address.toLowerCase());
  adapter.refreshIdentityIdForAddress = async () => 5n;
  adapter.getIdentityId = async () => 5n;

  const recorded: string[] = [];
  let number = 0n;
  /** A publish as the node's publisher asks for it, once the storage nodes have confirmed it. */
  const publish = (over: Partial<V10PublishParams> = {}) => adapter.createKnowledgeAssets({
    publishOperationId: ethers.id('publish'), contextGraphId: 7n, merkleRoot: ethers.getBytes(ethers.id('root')),
    knowledgeAssetsAmount: 1, byteSize: 100n, epochs: EPOCHS, tokenAmount: TRAC, isImmutable: false, merkleLeafCount: 1,
    reservedKaId: (BigInt(AUTHOR) << 96n) | (number += 1n), publisherNodeIdentityId: 5n,
    author: { address: AUTHOR, signature: { r: new Uint8Array(32), vs: new Uint8Array(32) }, schemeVersion: 1 },
    ackSignatures: [], onBroadcast: ({ txHash }) => { recorded.push(txHash); }, ...over,
  });
  return {
    adapter, chain, wallets, publish,
    /** The hashes the publisher recorded before a send. */
    recorded,
    /** The publish through the address the node's own resolver proposes, as the agent runs it. */
    publishSuggested: async (over: Partial<V10PublishParams> = {}) => publish({
      publisherAddress: await adapter.getAuthorizedPublisherAddress(7n), publisherAddressIsSuggestion: true, ...over,
    }),
    /** Any other write of one wallet, in its lane. */
    write: (index: number) => adapter.sendContractTransaction(
      new ethers.Contract(KA, abi), 'other', [1n], adapter.signerPool[index], 'other write'),
    sent: () => chain.sent.map(({ from, method, nonce }) => `${wallets.findIndex((w) => w.address === from)} ${method} ${nonce}`),
    /** Wallets that have an allowance already, so that a publish needs no approval. */
    allowAll: () => { for (const wallet of wallets) wallet.allowance = 1_000_000n; },
  };
}
