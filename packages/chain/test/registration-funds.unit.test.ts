// SPDX-License-Identifier: Apache-2.0

/**
 * A Context Graph registration by a wallet that cannot pay, over the real preparation, signing and
 * sending, against a small node that answers as go-ethereum does. Every raw transaction the node
 * gets is counted: a publish that waits for the registration calls this again and again.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { Contract, Interface, Transaction, ethers } from 'ethers';
import { EVMChainAdapter } from '../src/evm-adapter.js';
import { enrichEvmError } from '../src/evm-adapter-errors.js';
import { loadAbi } from '../src/evm-adapter-abi.js';
import { classifyContextGraphRegistrationFailure } from '../src/context-graph-registration-error.js';
import { CHAIN_ID_HEX, createLoopbackJsonRpcTestHarness, sendJsonRpcError, sendJsonRpcResult } from './loopback-rpc-harness.js';

// Well-known Hardhat development account.
const PAYER_KEY = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
const PAYER = new ethers.Wallet(PAYER_KEY).address;
const address = (byte: string) => ethers.getAddress(`0x${byte.repeat(20)}`);
const TOKEN = address('a1');
const FACADE = address('a2');
const STORAGE = address('a3');
const PARAMETERS = address('a4');
const facade = new Interface(loadAbi('ContextGraphs'));
const storage = new Interface(loadAbi('ContextGraphStorage'));
const token = new Interface(['function allowance(address,address) view returns (uint256)', 'function approve(address,uint256) returns (bool)']);
const parameters = new Interface(['function contextGraphRegistrationDeposit() view returns (uint96)']);
const GAS_USED = 100_000n;
const FEE = 3_001n;
const BLOCK_GAS_LIMIT = 30_000_000n;
const TRAC = 10n ** 18n;
const ONE_ETHER = 10n ** 18n;
const BLOCK_HASH = `0x${'bb'.repeat(32)}`;
const PARAMS = { accessPolicy: 0, publishPolicy: 1 } as const;
const hex = (value: bigint | number) => ethers.toQuantity(value);

const harness = createLoopbackJsonRpcTestHarness();
const adapters: Array<{ destroy: () => void }> = [];
afterEach(async () => {
  while (adapters.length > 0) adapters.pop()!.destroy();
  await harness.stopAll();
});

async function chain(options: { deposit: bigint; secondEndpoint?: boolean; maxFeePerGasWei?: bigint }) {
  const state = { native: 0n, trac: 0n, allowance: 0n, baseFeeAtEstimate: 1_000n, burnsAllGas: false, losesAnswer: false };
  /** The functions of the transactions the node took, in order. */
  const mined: string[] = [];
  const receipts = new Map<string, unknown>();
  const nameOf = (data: string) => (facade.parseTransaction({ data }) ?? token.parseTransaction({ data }))!.name;
  const revertOf = (data: string) => {
    if (nameOf(data) !== 'createContextGraph' || options.deposit === 0n) return undefined;
    if (state.allowance < options.deposit) return facade.encodeErrorResult('TooLowAllowance', [TOKEN, state.allowance, options.deposit]);
    if (state.trac < options.deposit) return facade.encodeErrorResult('TooLowBalance', [TOKEN, state.trac, options.deposit]);
    return undefined;
  };
  const block = {
    number: '0x10', hash: BLOCK_HASH, parentHash: `0x${'cc'.repeat(32)}`, timestamp: '0x1', nonce: '0x0000000000000000', difficulty: '0x0',
    gasLimit: hex(BLOCK_GAS_LIMIT), gasUsed: '0x0', miner: PAYER, extraData: '0x', baseFeePerGas: hex(1_000), transactions: [],
  };
  /** Both endpoints see the same chain. One that simulates sends refuses a transaction that would revert now. */
  const endpoint = (simulatesSends: boolean) => harness.start((call, response) => {
    const answer = (result: unknown) => sendJsonRpcResult(response, call, result);
    const refuse = (message: string, data?: string) => sendJsonRpcError(response, call, data === undefined ? -32_000 : 3, message, data);
    switch (call.method) {
      case 'eth_chainId': return answer(CHAIN_ID_HEX);
      case 'eth_blockNumber': return answer(block.number);
      case 'eth_getBlockByNumber': return answer(block);
      case 'eth_maxPriorityFeePerGas': return answer(hex(1));
      case 'eth_getTransactionCount': return answer(hex(mined.length));
      case 'eth_getBalance': return answer(hex(state.native));
      case 'eth_getTransactionReceipt': return answer(receipts.get(String(call.params[0])) ?? null);
      case 'eth_call': {
        const { data } = call.params[0] as { data: string };
        return answer(data.startsWith(token.getFunction('allowance')!.selector)
          ? token.encodeFunctionResult('allowance', [state.allowance])
          : parameters.encodeFunctionResult('contextGraphRegistrationDeposit', [options.deposit]));
      }
      case 'eth_estimateGas': {
        // What the balance buys at the offered fee caps the gas the call is run with. The words are
        // those of a default Base endpoint, which says `allowance` only below the base cost.
        const request = call.params[0] as { data: string; maxFeePerGas?: string };
        const fee = BigInt(request.maxFeePerGas ?? 0);
        if (fee !== 0n && fee < state.baseFeeAtEstimate) return refuse(`max fee per gas less than block base fee: maxFeePerGas: ${fee}, baseFee: ${state.baseFeeAtEstimate}`);
        const affordable = fee === 0n ? BLOCK_GAS_LIMIT : state.native / fee;
        const limit = affordable < BLOCK_GAS_LIMIT ? affordable : BLOCK_GAS_LIMIT;
        if (limit < 21_000n) return refuse(`gas required exceeds allowance (${limit})`);
        if (state.burnsAllGas || limit < GAS_USED / 2n) return refuse(`out of gas: gas required exceeds: ${limit}`);
        if (limit < GAS_USED) return refuse('execution reverted');
        const revert = revertOf(request.data);
        return revert ? refuse('execution reverted', revert) : answer(hex(GAS_USED));
      }
      case 'eth_sendRawTransaction': {
        const tx = Transaction.from(String(call.params[0]));
        const cost = tx.gasLimit * tx.maxFeePerGas!;
        if (state.native < cost) return refuse(`insufficient funds for gas * price + value: balance ${state.native}, tx cost ${cost}, overshot ${cost - state.native}`);
        const revert = simulatesSends ? revertOf(tx.data) : undefined;
        if (revert) return refuse('execution reverted', revert);
        const name = nameOf(tx.data);
        mined.push(name);
        if (name === 'createContextGraph') {
          state.trac -= options.deposit;
          state.allowance -= options.deposit;
        }
        if (name === 'approve') state.allowance = token.parseTransaction({ data: tx.data })!.args[1] as bigint;
        const logs = name !== 'createContextGraph' ? [] : [{
          ...storage.encodeEventLog('ContextGraphCreated', createdArgs()), address: STORAGE, blockNumber: block.number, blockHash: BLOCK_HASH,
          transactionHash: tx.hash, transactionIndex: '0x0', logIndex: '0x0', removed: false,
        }];
        receipts.set(tx.hash!, {
          transactionHash: tx.hash, blockHash: BLOCK_HASH, blockNumber: block.number, transactionIndex: '0x0', from: tx.from, to: tx.to, contractAddress: null,
          cumulativeGasUsed: hex(GAS_USED), gasUsed: hex(GAS_USED), effectiveGasPrice: hex(1_000), logsBloom: `0x${'00'.repeat(256)}`, type: '0x2', status: '0x1', logs,
        });
        if (state.losesAnswer && !simulatesSends) {
          state.losesAnswer = false;
          response.destroy();
          return undefined;
        }
        return answer(tx.hash);
      }
      default: return refuse(`unexpected ${call.method}`);
    }
  });
  const urls = [(await endpoint(false)).url];
  if (options.secondEndpoint) urls.push((await endpoint(true)).url);
  const adapter: any = new EVMChainAdapter({
    rpcUrl: urls[0]!, rpcUrls: urls, privateKey: PAYER_KEY, hubAddress: address('d4'), chainId: 'evm:31337', allowNoAdminSigner: true,
    maxFeePerGasWei: options.maxFeePerGasWei,
  });
  adapters.push(adapter);
  adapter.initialized = true;
  adapter.init = async () => {};
  adapter.contracts = {
    token: new Contract(TOKEN, token, adapter.signer),
    contextGraphs: new Contract(FACADE, facade, adapter.signer),
    contextGraphStorage: new Contract(STORAGE, storage, adapter.signer),
    parametersStorage: new Contract(PARAMETERS, parameters, adapter.signer),
  };
  return {
    state,
    mined,
    register: () => adapter.createOnChainContextGraph(PARAMS),
    refused: () => adapter.createOnChainContextGraph(PARAMS).then(() => { throw new Error('it went through'); }, (error: unknown) => error),
  };
}

/** Arguments for the event, by type: only the id matters here. */
function createdArgs(): unknown[] {
  return storage.getEvent('ContextGraphCreated')!.inputs.map((input) => (
    input.name === 'contextGraphId' ? 7n
      : input.type.endsWith('[]') ? []
        : input.type === 'address' ? PAYER
          : input.type === 'bytes32' ? ethers.ZeroHash
            : input.type === 'bool' ? false : 0n
  ));
}

describe('a registration its wallet cannot pay for', () => {
  it('names an empty wallet the endpoint answers with "gas required exceeds allowance", and is sent once after a top-up', async () => {
    const node = await chain({ deposit: 0n });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const error = await node.refused();
      expect(error).toMatchObject({ code: 'INSUFFICIENT_FUNDS', refusedWalletAddress: PAYER });
      expect((error as Error).message).toMatch(/^The node's primary wallet cannot pay for registering the Context Graph: insufficient funds for gas/);
      expect(classifyContextGraphRegistrationFailure(error)).toBe('definitive-failure');
    }
    expect(node.mined).toEqual([]);

    node.state.native = ONE_ETHER;
    await expect(node.register()).resolves.toMatchObject({ success: true, contextGraphId: 7n });
    expect(node.mined).toEqual(['createContextGraph']);
  });

  // The adapter signs with three times the base fee of 1,000 wei plus a tip of 1.
  it.each([
    ['30,000 gas ("out of gas")', 30_000n],
    ['60,000 gas ("execution reverted")', 60_000n],
    ['99,999 gas ("execution reverted")', 99_999n],
  ])('names a wallet that pays for %s, with the cost, and is sent once after a top-up', async (_name, affordable) => {
    const node = await chain({ deposit: 0n });
    node.state.native = affordable * FEE;
    const error = await node.refused();
    expect(error).toMatchObject({ code: 'INSUFFICIENT_FUNDS', refusedWalletAddress: PAYER });
    expect((error as Error).message).toBe('The node\'s primary wallet cannot pay for registering the Context Graph: '
      + `insufficient funds for gas: balance ${affordable * FEE}, tx cost ${GAS_USED * FEE}`);
    expect(classifyContextGraphRegistrationFailure(error)).toBe('definitive-failure');
    expect(node.mined).toEqual([]);

    node.state.native = GAS_USED * FEE;
    await expect(node.register()).resolves.toMatchObject({ success: true, contextGraphId: 7n });
    expect(node.mined).toEqual(['createContextGraph']);
  });

  it('sends nothing when the base fee rises above the fee cap between pricing and estimate', async () => {
    const node = await chain({ deposit: 0n, maxFeePerGasWei: 1_050n });
    Object.assign(node.state, { native: ONE_ETHER, baseFeeAtEstimate: 1_120n });
    const error = await node.refused();
    expect(error).toMatchObject({ code: 'CALL_EXCEPTION' });
    expect((error as Error).message).not.toMatch(/insufficient funds|primary wallet/);
    expect(node.mined).toEqual([]);

    node.state.baseFeeAtEstimate = 1_000n;
    await expect(node.register()).resolves.toMatchObject({ success: true, contextGraphId: 7n });
  });

  it('says that TRAC is missing when the wallet is short of gas money as well', async () => {
    const node = await chain({ deposit: 100n * TRAC });
    Object.assign(node.state, { native: 60_000n * FEE, trac: 3n * TRAC, allowance: 100n * TRAC });
    const error = await node.refused();
    expect(error).toMatchObject({ code: 'INSUFFICIENT_FUNDS', refusedWalletAddress: PAYER, refusedForDeposit: true });
    expect(enrichEvmError(error)).toBe('TooLowBalance');
    expect(node.mined).toEqual([]);
  });

  it('leaves the same answer alone when the wallet has gas and the call is what fails', async () => {
    const node = await chain({ deposit: 0n });
    node.state.native = ONE_ETHER;
    node.state.burnsAllGas = true;
    const error = await node.refused();
    expect(error).toMatchObject({ code: 'CALL_EXCEPTION' });
    expect((error as { refusedWalletAddress?: string }).refusedWalletAddress).toBeUndefined();
    expect((error as Error).message).not.toMatch(/insufficient funds|primary wallet/);
    expect(node.mined).toEqual([]);
  });

  it('says that TRAC is missing for the deposit, approves it once over all attempts, and is sent once after a top-up', async () => {
    const node = await chain({ deposit: 100n * TRAC });
    node.state.native = ONE_ETHER;
    node.state.trac = 3n * TRAC;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const error = await node.refused();
      expect(error).toMatchObject({ code: 'INSUFFICIENT_FUNDS', refusedWalletAddress: PAYER, refusedForDeposit: true });
      expect((error as Error).message).toBe('The node\'s primary wallet cannot pay for registering the Context Graph: '
        + 'insufficient funds, TRAC is missing. The registration deposit is 100.0 TRAC, and the wallet holds 3.0 TRAC.');
      expect(Object.keys(error as object)).toEqual(['code']);
      expect(classifyContextGraphRegistrationFailure(error)).toBe('definitive-failure');
      // The contract's own error is still readable from it.
      expect(enrichEvmError(error)).toBe('TooLowBalance');
    }
    expect(node.mined).toEqual(['approve']);

    node.state.trac = 100n * TRAC;
    await expect(node.register()).resolves.toMatchObject({ success: true, contextGraphId: 7n });
    expect(node.mined).toEqual(['approve', 'createContextGraph']);
  });

  it.each([
    // The registration itself used up what the second endpoint then misses.
    ['TRAC', 'TooLowBalance', 100n, 500n],
    ['allowance', 'TooLowAllowance', 500n, 100n],
  ])('sends no second registration when the first was taken without an answer and the next endpoint misses %s', async (_name, refusal, trac, allowance) => {
    const node = await chain({ deposit: 100n * TRAC, secondEndpoint: true });
    Object.assign(node.state, { native: ONE_ETHER, trac: trac * TRAC, allowance: allowance * TRAC, losesAnswer: true });
    const error = await node.refused();
    expect(node.mined).toEqual(['createContextGraph']);
    expect(enrichEvmError(error)).toBe(refusal);
    // Nobody may read this as "nothing was sent": the graph stays pending until the chain answers.
    expect(classifyContextGraphRegistrationFailure(error)).toBe('outcome-ambiguous');
    expect((error as Error).message).not.toMatch(/insufficient funds|primary wallet/);
    expect((error as { refusedWalletAddress?: string }).refusedWalletAddress).toBeUndefined();
  });
});
