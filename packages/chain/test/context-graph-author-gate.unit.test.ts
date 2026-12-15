// SPDX-License-Identifier: Apache-2.0
/**
 * OT-RFC-76 author gate, chain side (ContextGraphs 10.1.0): the absent-view classifier,
 * the bytecode check that confirms a revert without data, the capability guard,
 * `EVMChainAdapter.isAuthorizedAuthor` against a stubbed facade, and decoding of
 * the new revert from the vendored ABI.
 */
import { describe, expect, it, vi } from 'vitest';
import { ethers, Interface } from 'ethers';
import { createRequire } from 'node:module';
import {
  AUTHOR_NOT_CONTEXT_GRAPH_PUBLISHER_ERROR,
  CONTEXT_GRAPHS_PUBLISHER_LIST_METHODS,
  codeHasDispatcherSelector,
  hasContextGraphAuthorGate,
  isAbsentContractViewError,
  isRevertWithoutData,
} from '../src/context-graph-author-gate.js';
import { isChainRpcTransportError } from '../src/chain-rpc-transport-error.js';
import { decodeEvmError, EVMChainAdapter, type EVMAdapterConfig } from '../src/evm-adapter.js';
import { connectable } from './connectable.js';

const require = createRequire(import.meta.url);
const contextGraphsAbi = require('../abi/ContextGraphs.json');

const DEPLOYER_PK = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const AUTHOR = '0x8ba1f109551bd432803012645ac136ddd64dba72';

function minimalConfig(): EVMAdapterConfig {
  return {
    rpcUrl: 'http://127.0.0.1:59998',
    privateKey: DEPLOYER_PK,
    hubAddress: '0x0000000000000000000000000000000000000001',
    chainId: 'evm:31337',
    staticNetwork: false,
  };
}

/** What ethers v6 throws for a call to a selector the contract lacks (no fallback). */
function missingRevertData(): Error {
  return ethers.makeError('missing revert data', 'CALL_EXCEPTION', {
    action: 'call',
    data: null,
    reason: null,
    transaction: { to: '0x0000000000000000000000000000000000000002', data: '0x' },
    invocation: null,
    revert: null,
  });
}

/**
 * What ethers v6 throws for a revert whose data the node returns: `null` when
 * the node sends none (geth), `0x` when it echoes the empty data (Hardhat).
 */
function builtinCallException(data: string | null): Error {
  return ethers.AbiCoder.getBuiltinCallException('call', { to: '0x0000000000000000000000000000000000000002', data: '0x' }, data);
}

const CONTEXT_GRAPHS = '0x00000000000000000000000000000000000000c6';
const contextGraphsInterface = new Interface(contextGraphsAbi);

/** Runtime code whose dispatcher has an entry (PUSH4 selector) for each named method: none is a facade before 10.1.0. */
function runtimeCode(...methods: string[]): string {
  return `0x6080604052${methods.map((name) => `63${contextGraphsInterface.getFunction(name)!.selector.slice(2)}`).join('')}00`;
}

/** What ethers v6 makes of a JSON-RPC error body on `eth_call` (a provider's HTTP-200 rate limit here). */
function jsonRpcErrorOnCall(): Error {
  const provider = new ethers.JsonRpcProvider('http://127.0.0.1:59998', 31337, { staticNetwork: true });
  try {
    return provider.getRpcError(
      { method: 'eth_call', params: [{ to: CONTEXT_GRAPHS, data: '0x1a4a7015' }], id: 1, jsonrpc: '2.0' },
      { id: 1, error: { code: -32005, message: 'rate limit exceeded' } },
    );
  } finally {
    provider.destroy();
  }
}

function adapterWith(contextGraphs: unknown, options: { code?: string; rpcUrls?: string[] } = {}) {
  const adapter = new EVMChainAdapter({ ...minimalConfig(), ...(options.rpcUrls ? { rpcUrls: options.rpcUrls } : {}) });
  const getCode = vi.fn(async () => options.code ?? runtimeCode());
  const readProvider = (adapter as any).readProvider.bind(adapter);
  (adapter as any).readProvider = (label: string, fn: (provider: unknown) => Promise<unknown>, opts?: unknown) =>
    label === 'contextGraphs.getCode' ? fn({ getCode }) : readProvider(label, fn, opts);
  (adapter as any).init = async () => undefined;
  (adapter as any).contracts.contextGraphs = contextGraphs === undefined
    ? undefined
    : connectable(Object.assign(contextGraphs as object, { target: CONTEXT_GRAPHS }));
  return Object.assign(adapter, { codeReads: getCode });
}

describe('isAbsentContractViewError', () => {
  it('reads a revert without data, an empty result and a selector message as an absent view', () => {
    expect(isAbsentContractViewError(missingRevertData())).toBe(true);
    const emptyResult = ethers.makeError('could not decode result data', 'BAD_DATA', { value: '0x' });
    expect(isAbsentContractViewError(emptyResult)).toBe(true);
    expect(isAbsentContractViewError(new Error('execution reverted: function selector was not recognized'))).toBe(true);
  });

  it('reads both shapes ethers gives a revert without data as an absent view', () => {
    // geth sends no data: "missing revert data". Hardhat echoes `0x`: ethers adds the reason require(false).
    expect(isAbsentContractViewError(builtinCallException(null))).toBe(true);
    const echoed = builtinCallException('0x');
    expect(echoed).toMatchObject({ code: 'CALL_EXCEPTION', data: '0x', reason: 'require(false)' });
    expect(isAbsentContractViewError(echoed)).toBe(true);
  });

  it('never reads a revert that carries data or a reason, or a transport failure, as absent', () => {
    const withData = ethers.makeError('execution reverted', 'CALL_EXCEPTION', {
      action: 'call', data: '0xdeadbeef', reason: null, transaction: { data: '0x' }, invocation: null, revert: null,
    });
    const withReason = ethers.makeError('execution reverted: Paused', 'CALL_EXCEPTION', {
      action: 'call', data: null, reason: 'Paused', transaction: { data: '0x' }, invocation: null, revert: null,
    });
    const transport = Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:8545'), { code: 'ECONNREFUSED' });
    expect(isAbsentContractViewError(withData)).toBe(false);
    expect(isAbsentContractViewError(withReason)).toBe(false);
    expect(isAbsentContractViewError(transport)).toBe(false);
    // A contract's own require(false, "require(false)") carries the reason in its data.
    const ownReason = builtinCallException(
      `0x08c379a0${ethers.AbiCoder.defaultAbiCoder().encode(['string'], ['require(false)']).slice(2)}`,
    );
    expect(ownReason).toMatchObject({ code: 'CALL_EXCEPTION', reason: 'require(false)' });
    expect(isAbsentContractViewError(ownReason)).toBe(false);
    const otherReasonNoData = ethers.makeError('execution reverted: Paused', 'CALL_EXCEPTION', {
      action: 'call', data: '0x', reason: 'Paused', transaction: { data: '0x' }, invocation: null, revert: null,
    });
    expect(isAbsentContractViewError(otherReasonNoData)).toBe(false);
  });

  it('cannot tell a JSON-RPC error on eth_call from an absent view: ethers gives both one shape', () => {
    const coerced = jsonRpcErrorOnCall();
    expect(coerced).toMatchObject({ code: 'CALL_EXCEPTION', action: 'call', data: null, reason: null });
    expect((coerced as { info?: { error?: unknown } }).info?.error).toEqual({ code: -32005, message: 'rate limit exceeded' });
    expect(isAbsentContractViewError(coerced)).toBe(true);
    expect(isRevertWithoutData(coerced)).toBe(true);
    expect(isRevertWithoutData(ethers.makeError('could not decode result data', 'BAD_DATA', { value: '0x' }))).toBe(false);
  });
});

describe('codeHasDispatcherSelector', () => {
  it('finds a selector only as a PUSH4 operand', () => {
    const selector = contextGraphsInterface.getFunction('isAuthorizedAuthor')!.selector;
    expect(codeHasDispatcherSelector(runtimeCode('isAuthorizedAuthor'), selector)).toBe(true);
    expect(codeHasDispatcherSelector(runtimeCode('isAuthorizedAuthor').toUpperCase().replace('0X', '0x'), selector)).toBe(true);
    expect(codeHasDispatcherSelector(runtimeCode('getPublishers'), selector)).toBe(false);
    // The same four bytes behind another opcode are not a dispatcher entry.
    expect(codeHasDispatcherSelector(`0x60${selector.slice(2)}00`, selector)).toBe(false);
  });

  it('checks each method by the signature in the vendored ContextGraphs ABI', () => {
    for (const [name, signature] of Object.entries(CONTEXT_GRAPHS_PUBLISHER_LIST_METHODS)) {
      expect(contextGraphsInterface.getFunction(name)!.format('sighash')).toBe(signature);
      // A selector with a leading zero byte would be pushed with fewer than four bytes.
      expect(contextGraphsInterface.getFunction(name)!.selector.slice(2, 4)).not.toBe('00');
    }
  });
});

describe('hasContextGraphAuthorGate', () => {
  it('accepts only an object with the view', () => {
    expect(hasContextGraphAuthorGate({ isAuthorizedAuthor: async () => true })).toBe(true);
    expect(hasContextGraphAuthorGate({})).toBe(false);
    expect(hasContextGraphAuthorGate(null)).toBe(false);
    expect(hasContextGraphAuthorGate(undefined)).toBe(false);
  });

  it('is implemented by the EVM adapter', () => {
    expect(hasContextGraphAuthorGate(new EVMChainAdapter(minimalConfig()))).toBe(true);
  });
});

describe('EVMChainAdapter.isAuthorizedAuthor', () => {
  it('returns the facade answer for the checksummed author', async () => {
    const calls: Array<[bigint, string]> = [];
    const adapter = adapterWith({
      isAuthorizedAuthor: async (cgId: bigint, author: string) => {
        calls.push([cgId, author]);
        return author === ethers.getAddress(AUTHOR) && cgId === 7n;
      },
    });
    await expect(adapter.isAuthorizedAuthor(7n, AUTHOR)).resolves.toBe(true);
    await expect(adapter.isAuthorizedAuthor(8n, AUTHOR)).resolves.toBe(false);
    expect(calls).toEqual([[7n, ethers.getAddress(AUTHOR)], [8n, ethers.getAddress(AUTHOR)]]);
  });

  it('resolves undefined, after one call, on a facade without the view (< 10.1.0)', async () => {
    for (const absent of [missingRevertData, () => builtinCallException('0x'), jsonRpcErrorOnCall]) {
      let calls = 0;
      const adapter = adapterWith({
        isAuthorizedAuthor: async () => {
          calls += 1;
          throw absent();
        },
      });
      await expect(adapter.isAuthorizedAuthor(7n, AUTHOR)).resolves.toBeUndefined();
      expect(calls).toBe(1);
      // The bytecode settles a revert without data, once per adapter.
      await expect(adapter.isAuthorizedAuthor(8n, AUTHOR)).resolves.toBeUndefined();
      expect(adapter.codeReads).toHaveBeenCalledTimes(1);
    }
  });

  it('rejects retryably when a call without revert data fails on a facade that has the view (10.1.0)', async () => {
    const coerced = jsonRpcErrorOnCall();
    const adapter = adapterWith(
      { isAuthorizedAuthor: async () => { throw coerced; } },
      { code: runtimeCode('isAuthorizedAuthor', 'getPublishers') },
    );
    const failure = await adapter.isAuthorizedAuthor(7n, AUTHOR).catch((err: unknown) => err);
    expect(isChainRpcTransportError(failure)).toBe(true);
    expect(failure).toMatchObject({ code: 'RPC_ENDPOINTS_EXHAUSTED', cause: coerced });
    // The capability probe that registration and create ask fails the same way, never "before 10.1.0".
    await expect(adapter.supportsContextGraphPublisherList()).rejects.toMatchObject({ code: 'RPC_ENDPOINTS_EXHAUSTED' });
    expect(adapter.codeReads).toHaveBeenCalledTimes(1);
  });

  it('asks the other endpoints before it answers no, since an endpoint behind the chain says no', async () => {
    const answers = [false, true];
    const lagging = vi.fn(async () => answers.shift() ?? false);
    const adapter = adapterWith({ isAuthorizedAuthor: lagging }, { rpcUrls: ['http://127.0.0.1:59997'] });
    await expect(adapter.isAuthorizedAuthor(7n, AUTHOR)).resolves.toBe(true);
    expect(lagging).toHaveBeenCalledTimes(2);

    const refused = vi.fn(async () => false);
    const both = adapterWith({ isAuthorizedAuthor: refused }, { rpcUrls: ['http://127.0.0.1:59997'] });
    await expect(both.isAuthorizedAuthor(7n, AUTHOR)).resolves.toBe(false);
    expect(refused).toHaveBeenCalledTimes(2);
    // The capability probe takes the first answer: 10.1.0 says no to the zero address on every endpoint.
    await expect(both.supportsContextGraphPublisherList()).resolves.toBe(true);
    expect(refused).toHaveBeenCalledTimes(3);
  });

  it('resolves undefined without a ContextGraphs binding', async () => {
    await expect(adapterWith(undefined).isAuthorizedAuthor(7n, AUTHOR)).resolves.toBeUndefined();
  });

  it('rejects when the read fails for any other reason', async () => {
    const adapter = adapterWith({
      isAuthorizedAuthor: async () => {
        throw Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:59998'), { code: 'ECONNREFUSED' });
      },
    });
    await expect(adapter.isAuthorizedAuthor(7n, AUTHOR)).rejects.toThrow();
  });
});

describe('AuthorNotContextGraphPublisher revert', () => {
  it('decodes from the vendored ContextGraphs ABI', () => {
    const data = new Interface(contextGraphsAbi).encodeErrorResult(AUTHOR_NOT_CONTEXT_GRAPH_PUBLISHER_ERROR, [
      7n,
      ethers.getAddress(AUTHOR),
    ]);
    const decoded = decodeEvmError(data);
    expect(decoded?.name).toBe(AUTHOR_NOT_CONTEXT_GRAPH_PUBLISHER_ERROR);
    expect(decoded?.args[0]).toBe(7n);
    expect(decoded?.args[1]).toBe(ethers.getAddress(AUTHOR));
  });
});
