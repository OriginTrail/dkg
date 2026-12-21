// SPDX-License-Identifier: Apache-2.0
/**
 * OT-RFC-76 publisher lists, chain side: the list check, the create call it
 * selects (encoded against the vendored ContextGraphs ABI), the capability
 * probe, `createOnChainContextGraph` with a list on both facades, and reading
 * and changing a list with the wallet that owns the graph.
 */
import { describe, expect, it, vi } from 'vitest';
import { ethers, Interface } from 'ethers';
import { createRequire } from 'node:module';
import {
  ContextGraphOwnerNotHeldError,
  contextGraphCreateCall,
  hasContextGraphPublisherList,
  hasContextGraphPublisherListAdmin,
  InvalidContextGraphPublishersError,
  MAX_CONTEXT_GRAPH_PUBLISHERS,
  normalizeContextGraphPublishers,
} from '../src/context-graph-publisher-list.js';
import { classifyContextGraphRegistrationFailure } from '../src/context-graph-registration-error.js';
import { isChainRpcTransportError } from '../src/chain-rpc-transport-error.js';
import { EVMChainAdapter } from '../src/evm-adapter.js';
import { connectable } from './connectable.js';

const require = createRequire(import.meta.url);
const contextGraphs = new Interface(require('../abi/ContextGraphs.json'));

const DEPLOYER_PK = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const DEPLOYER = new ethers.Wallet(DEPLOYER_PK).address;
const AUTHOR = '0x8ba1f109551bD432803012645Ac136ddd64DBA72';
const OTHER = '0x2546BcD3c84621e976D8185a91A922aE77ECEc30';
const NAME_HASH = ethers.keccak256(ethers.toUtf8Bytes('ot-rfc-76-graph')).toLowerCase();

function addressN(n: number): string {
  return ethers.getAddress(`0x${(n + 1).toString(16).padStart(40, '0')}`);
}

function missingRevertData(): Error {
  return ethers.makeError('missing revert data', 'CALL_EXCEPTION', {
    action: 'call', data: null, reason: null, transaction: { data: '0x' }, invocation: null, revert: null,
  });
}

/** Runtime code whose dispatcher has an entry (PUSH4 selector) for each named method: none is a facade before 10.1.0. */
function runtimeCode(...methods: string[]): string {
  return `0x6080604052${methods.map((name) => `63${contextGraphs.getFunction(name)!.selector.slice(2)}`).join('')}00`;
}

/** What ethers v6 makes of a JSON-RPC error body on `eth_call` or `eth_estimateGas` (a provider's HTTP-200 rate limit here). */
function jsonRpcErrorOn(method: 'eth_call' | 'eth_estimateGas'): Error {
  const provider = new ethers.JsonRpcProvider('http://127.0.0.1:59998', 31337, { staticNetwork: true });
  try {
    return provider.getRpcError(
      { method, params: [{ to: addressN(197), data: '0x' }], id: 1, jsonrpc: '2.0' },
      { id: 1, error: { code: -32005, message: 'rate limit exceeded' } },
    );
  } finally {
    provider.destroy();
  }
}

/** What ethers throws for a view whose eth_call returns no data, as an endpoint without the contract's code answers. */
function emptyResult(): Error {
  try {
    contextGraphs.decodeFunctionResult('isAuthorizedAuthor', '0x');
  } catch (err) {
    return err as Error;
  }
  throw new Error('decoding 0x did not fail');
}

function adapterWith(facade: Record<string, unknown>, code = runtimeCode(), rpcUrls?: string[]): any {
  const adapter: any = new EVMChainAdapter({
    rpcUrl: 'http://127.0.0.1:59998',
    rpcUrls,
    privateKey: DEPLOYER_PK,
    hubAddress: '0x0000000000000000000000000000000000000001',
    chainId: 'evm:31337',
    staticNetwork: false,
  });
  adapter.init = async () => undefined;
  const readProvider = adapter.readProvider.bind(adapter);
  adapter.readProvider = (label: string, fn: (provider: unknown) => Promise<unknown>, opts?: unknown) =>
    label === 'contextGraphs.getCode' ? fn({ getCode: async () => code }) : readProvider(label, fn, opts);
  adapter.contracts.contextGraphs = connectable(Object.assign(facade, { target: addressN(197) }));
  adapter.contracts.contextGraphStorage = {
    interface: { parseLog: () => ({ name: 'ContextGraphCreated', args: { contextGraphId: 9n } }) },
  };
  return adapter;
}

describe('normalizeContextGraphPublishers', () => {
  it('checksums the list and keeps its order', () => {
    expect(normalizeContextGraphPublishers([OTHER.toLowerCase(), AUTHOR])).toEqual([OTHER, AUTHOR]);
    expect(normalizeContextGraphPublishers([])).toEqual([]);
  });

  it('refuses what the chain would refuse, and duplicates in any case', () => {
    const refused = (list: unknown) => () => normalizeContextGraphPublishers(list);
    expect(refused('0x01')).toThrow(InvalidContextGraphPublishersError);
    expect(refused(['not-an-address'])).toThrow(/Invalid EVM address in publishers: "not-an-address"/);
    expect(refused([7])).toThrow(/Invalid EVM address/);
    expect(refused([ethers.ZeroAddress])).toThrow(/zero address cannot publish/);
    expect(refused([AUTHOR, AUTHOR.toLowerCase()])).toThrow(`Duplicate EVM address in publishers: "${AUTHOR}"`);
    const tooMany = Array.from({ length: MAX_CONTEXT_GRAPH_PUBLISHERS + 1 }, (_, i) => addressN(i));
    expect(refused(tooMany)).toThrow(/more than 64/);
    expect(normalizeContextGraphPublishers(tooMany.slice(1))).toHaveLength(MAX_CONTEXT_GRAPH_PUBLISHERS);
  });

  it('gives the refusal a stable code', () => {
    let refusal: unknown;
    try {
      normalizeContextGraphPublishers([ethers.ZeroAddress]);
    } catch (err) {
      refusal = err;
    }
    expect(refusal).toMatchObject({ code: 'INVALID_CONTEXT_GRAPH_PUBLISHERS', name: 'InvalidContextGraphPublishersError' });
  });
});

describe('contextGraphCreateCall', () => {
  it('keeps the old seven-argument create without a list', () => {
    const call = contextGraphCreateCall({ accessPolicy: 1, publishPolicy: 0, publishAuthority: AUTHOR, publishAuthorityAccountId: 3n });
    expect(call.method).toBe('createContextGraph');
    expect(call.args).toEqual([[], 0n, 1, 0, AUTHOR, 3n, ethers.ZeroHash]);
    expect(() => contextGraphs.encodeFunctionData(call.method, call.args)).not.toThrow();
  });

  it('creates with the list, the roster and the PCA as sponsor, encodable against the ABI', () => {
    const call = contextGraphCreateCall({
      accessPolicy: 1,
      publishPolicy: 0,
      participantAgents: [OTHER],
      publishers: [AUTHOR.toLowerCase()],
      publishAuthorityAccountId: 5n,
      nameHash: NAME_HASH,
    });
    expect(call.method).toBe('createContextGraphWithPublishers');
    expect(call.args).toEqual([{
      participantAgents: [OTHER],
      publishers: [AUTHOR],
      metadataBatchId: 0n,
      accessPolicy: 1,
      publishPolicy: 0,
      sponsorAccountId: 5n,
      nameHash: NAME_HASH,
    }]);
    const decoded = contextGraphs.decodeFunctionData(call.method, contextGraphs.encodeFunctionData(call.method, call.args));
    expect(decoded[0].publishers).toEqual([AUTHOR]);
    expect(decoded[0].sponsorAccountId).toBe(5n);
  });

  it('refuses a curator label with a list, and a list the chain would refuse', () => {
    expect(() => contextGraphCreateCall({ accessPolicy: 1, publishPolicy: 0, publishers: [AUTHOR], publishAuthority: OTHER }))
      .toThrow(/publishAuthority cannot be combined with publishers/);
    expect(() => contextGraphCreateCall({ accessPolicy: 1, publishPolicy: 0, publishers: [ethers.ZeroAddress] }))
      .toThrow(InvalidContextGraphPublishersError);
  });
});

describe('supportsContextGraphPublisherList', () => {
  it('is a capability only of an adapter with the probe', () => {
    expect(hasContextGraphPublisherList({ supportsContextGraphPublisherList: async () => true })).toBe(true);
    expect(hasContextGraphPublisherList({})).toBe(false);
    expect(hasContextGraphPublisherList(undefined)).toBe(false);
  });

  it('answers true on 10.1.0, which answers the gate for the zero address', async () => {
    const isAuthorizedAuthor = vi.fn(async () => false);
    await expect(adapterWith({ isAuthorizedAuthor }).supportsContextGraphPublisherList()).resolves.toBe(true);
    expect(isAuthorizedAuthor).toHaveBeenCalledWith(0n, ethers.ZeroAddress);
  });

  it('answers false on a facade without the gate, whichever empty revert the node sends', async () => {
    const echoedEmptyRevert = () => ethers.AbiCoder.getBuiltinCallException('call', { data: '0x' }, '0x');
    for (const absent of [missingRevertData, echoedEmptyRevert]) {
      const isAuthorizedAuthor = vi.fn(async () => { throw absent(); });
      await expect(adapterWith({ isAuthorizedAuthor }).supportsContextGraphPublisherList()).resolves.toBe(false);
      expect(isAuthorizedAuthor).toHaveBeenCalledTimes(1);
    }
  });

  it('rejects when the chain cannot be read', async () => {
    const isAuthorizedAuthor = vi.fn(async () => {
      throw ethers.makeError('execution reverted: Paused', 'CALL_EXCEPTION', {
        action: 'call', data: null, reason: 'Paused', transaction: { data: '0x' }, invocation: null, revert: null,
      });
    });
    await expect(adapterWith({ isAuthorizedAuthor }).supportsContextGraphPublisherList()).rejects.toThrow(/Paused/);
  });
});

describe('createOnChainContextGraph with a publisher list', () => {
  const RECEIPT = { hash: '0xabc', blockNumber: 1, index: 0, status: 1, logs: [{ topics: [], data: '0x' }] };

  it('sends createContextGraphWithPublishers and reads the new id', async () => {
    const adapter = adapterWith({});
    const sent = vi.fn(async () => RECEIPT);
    adapter.sendContractTransaction = sent;
    await expect(adapter.createOnChainContextGraph({
      accessPolicy: 1, publishPolicy: 0, publishers: [AUTHOR], nameHash: NAME_HASH,
    })).resolves.toMatchObject({ success: true, contextGraphId: 9n });
    expect(sent).toHaveBeenCalledTimes(1);
    const [, method, args] = sent.mock.calls[0] as unknown as [unknown, string, unknown[]];
    expect(method).toBe('createContextGraphWithPublishers');
    expect(args).toEqual([expect.objectContaining({ publishers: [AUTHOR], sponsorAccountId: 0n, nameHash: NAME_HASH })]);
  });

  it('refuses the list on a facade before 10.1.0, as a definitive registration failure', async () => {
    const adapter = adapterWith({});
    adapter.sendContractTransaction = vi.fn(async () => { throw missingRevertData(); });
    const error = await adapter.createOnChainContextGraph({ accessPolicy: 1, publishPolicy: 0, publishers: [AUTHOR] })
      .catch((err: unknown) => err);
    expect(error).toBeInstanceOf(InvalidContextGraphPublishersError);
    expect((error as Error).message).toMatch(/older than 10\.1\.0/);
    expect(classifyContextGraphRegistrationFailure(error)).toBe('definitive-failure');
  });

  it('fails retryably, as not sent, when the gas estimate fails without revert data on 10.1.0', async () => {
    const adapter = adapterWith({}, runtimeCode('createContextGraphWithPublishers', 'isAuthorizedAuthor'));
    const estimate = jsonRpcErrorOn('eth_estimateGas');
    adapter.sendContractTransaction = vi.fn(async () => { throw estimate; });
    const error = await adapter.createOnChainContextGraph({ accessPolicy: 1, publishPolicy: 0, publishers: [AUTHOR] })
      .catch((err: unknown) => err);
    expect(error).not.toBeInstanceOf(InvalidContextGraphPublishersError);
    expect(isChainRpcTransportError(error)).toBe(true);
    expect(error).toMatchObject({ code: 'RPC_ENDPOINTS_EXHAUSTED', cause: estimate, contextGraphRegistrationSubmitted: false });
    expect(classifyContextGraphRegistrationFailure(error)).toBe('definitive-failure');
  });

  it('refuses an invalid list before anything is sent', async () => {
    const adapter = adapterWith({});
    const sent = vi.fn(async () => RECEIPT);
    adapter.sendContractTransaction = sent;
    const error = await adapter.createOnChainContextGraph({ accessPolicy: 1, publishPolicy: 0, publishers: [AUTHOR, AUTHOR] })
      .catch((err: unknown) => err);
    expect(error).toBeInstanceOf(InvalidContextGraphPublishersError);
    expect(classifyContextGraphRegistrationFailure(error)).toBe('definitive-failure');
    expect(sent).not.toHaveBeenCalled();
  });

  it('keeps the old create, and its errors, without a list', async () => {
    const adapter = adapterWith({});
    const sent = vi.fn(async () => { throw missingRevertData(); });
    adapter.sendContractTransaction = sent;
    const error = await adapter.createOnChainContextGraph({ accessPolicy: 1, publishPolicy: 0 }).catch((err: unknown) => err);
    expect(error).not.toBeInstanceOf(InvalidContextGraphPublishersError);
    expect((sent.mock.calls[0] as unknown as [unknown, string])[1]).toBe('createContextGraph');
  });
});

describe('reading and changing a publisher list', () => {
  const RECEIPT = { hash: '0xdef', blockNumber: 7, index: 2, status: 1, logs: [] };

  function ownedBy(owner: string | (() => Promise<string>), facade: Record<string, unknown> = {}, code?: string): any {
    const adapter = adapterWith(facade, code);
    const getContextGraphOwner = vi.fn(typeof owner === 'string' ? async () => owner : owner);
    adapter.contracts.contextGraphStorage = connectable({ getContextGraphOwner });
    return adapter;
  }

  it('is a capability only of an adapter with both calls', () => {
    expect(hasContextGraphPublisherListAdmin(adapterWith({}))).toBe(true);
    expect(hasContextGraphPublisherListAdmin({ getContextGraphPublishers: async () => [] })).toBe(false);
    expect(hasContextGraphPublisherListAdmin(undefined)).toBe(false);
  });

  it('reads the list checksummed, and answers undefined on a facade before 10.1.0', async () => {
    const getPublishers = vi.fn(async () => [AUTHOR.toLowerCase(), OTHER]);
    await expect(adapterWith({ getPublishers }).getContextGraphPublishers(9n)).resolves.toEqual([AUTHOR, OTHER]);
    expect(getPublishers).toHaveBeenCalledWith(9n);
    await adapterWith({ getPublishers }).getContextGraphPublishers(9n, 7);
    expect(getPublishers).toHaveBeenLastCalledWith(9n, { blockTag: 7 });
    const absent = vi.fn(async () => { throw missingRevertData(); });
    await expect(adapterWith({ getPublishers: absent }).getContextGraphPublishers(9n)).resolves.toBeUndefined();
    // On 10.1.0 the same shape is a failed read, which the caller may retry.
    await expect(adapterWith({ getPublishers: absent }, runtimeCode('getPublishers')).getContextGraphPublishers(9n))
      .rejects.toMatchObject({ code: 'RPC_ENDPOINTS_EXHAUSTED' });
  });

  it('passes other read failures on, and needs a ContextGraphs contract', async () => {
    const down = vi.fn(async () => { throw new Error('rpc down'); });
    await expect(adapterWith({ getPublishers: down }).getContextGraphPublishers(9n)).rejects.toThrow('rpc down');
    const bare = adapterWith({});
    bare.contracts.contextGraphs = undefined;
    await expect(bare.getContextGraphPublishers(9n)).resolves.toBeUndefined();
    await expect(bare.changeContextGraphPublishers(9n, 'add', [AUTHOR])).rejects.toThrow('ContextGraphs contract not deployed.');
  });

  it('sends each change with the pool wallet that owns the graph', async () => {
    const adapter = ownedBy(DEPLOYER.toLowerCase());
    const sent = vi.fn(async () => RECEIPT);
    adapter.sendContractTransaction = sent;
    await expect(adapter.changeContextGraphPublishers(9n, 'add', [AUTHOR.toLowerCase()]))
      .resolves.toEqual({ hash: '0xdef', blockNumber: 7, txIndex: 2, success: true, changed: [] });
    await adapter.changeContextGraphPublishers(9n, 'remove', [OTHER]);
    const calls = sent.mock.calls as unknown as [unknown, string, unknown[], { address: string }, string][];
    expect(calls.map(([, method, args, signer, label]) => [method, args, signer.address, label])).toEqual([
      ['addPublishers', [9n, [AUTHOR]], DEPLOYER, 'add context graph publishers'],
      ['removePublishers', [9n, [OTHER]], DEPLOYER, 'remove context graph publishers'],
    ]);
  });

  it('counts only the requested keys whose graph and operation match the receipt', async () => {
    const adapter = ownedBy(DEPLOYER);
    const log = (op: string, id: bigint, key: string) => ({
      topics: [ethers.id(`ContextGraphPublisher${op}(uint256,address)`), ethers.toBeHex(id, 32), ethers.zeroPadValue(key, 32)],
      data: '0x',
    });
    adapter.sendContractTransaction = vi.fn(async () => ({
      ...RECEIPT,
      logs: [log('Added', 9n, DEPLOYER), log('Added', 9n, AUTHOR), log('Removed', 9n, OTHER), log('Added', 8n, OTHER)],
    }));
    await expect(adapter.changeContextGraphPublishers(9n, 'add', [AUTHOR, OTHER])).resolves.toMatchObject({ changed: [AUTHOR] });
    await expect(adapter.changeContextGraphPublishers(9n, 'remove', [AUTHOR, OTHER])).resolves.toMatchObject({ changed: [OTHER] });
  });

  it('maps the on-chain capacity refusal for this graph to an input error', async () => {
    const adapter = ownedBy(DEPLOYER);
    const storage = new ethers.Interface(['error TooManyPublishers(uint256,uint256)']);
    const failure = { code: 'CALL_EXCEPTION', action: 'estimateGas', data: storage.encodeErrorResult('TooManyPublishers', [9n, 64]) };
    adapter.sendContractTransaction = vi.fn(async () => { throw failure; });
    await expect(adapter.changeContextGraphPublishers(9n, 'add', [AUTHOR])).rejects.toMatchObject({
      code: 'INVALID_CONTEXT_GRAPH_PUBLISHERS',
    });
    await expect(adapter.changeContextGraphPublishers(8n, 'add', [AUTHOR])).rejects.toBe(failure);
  });

  it('refuses, before sending, an empty or invalid list and a graph whose owner the node does not hold', async () => {
    const adapter = ownedBy(OTHER);
    const sent = vi.fn(async () => RECEIPT);
    adapter.sendContractTransaction = sent;
    await expect(adapter.changeContextGraphPublishers(9n, 'add', [])).rejects.toThrow(/at least one address/);
    await expect(adapter.changeContextGraphPublishers(9n, 'add', [ethers.ZeroAddress]))
      .rejects.toBeInstanceOf(InvalidContextGraphPublishersError);
    const refusal = await adapter.changeContextGraphPublishers(9n, 'remove', [AUTHOR]).catch((err: unknown) => err);
    expect(refusal).toBeInstanceOf(ContextGraphOwnerNotHeldError);
    expect(refusal).toMatchObject({ code: 'CONTEXT_GRAPH_OWNER_NOT_HELD', contextGraphId: 9n, owner: OTHER });
    expect((refusal as Error).message).toContain(OTHER);
    expect(sent).not.toHaveBeenCalled();
  });

  it('names a graph that does not exist, and passes other read failures on', async () => {
    const nonexistent = ethers.makeError('execution reverted', 'CALL_EXCEPTION', {
      action: 'call', data: null, reason: null, transaction: { data: '0x' }, invocation: null,
      revert: { name: 'ERC721NonexistentToken', signature: 'ERC721NonexistentToken(uint256)', args: [9n] },
    });
    await expect(ownedBy(async () => { throw nonexistent; }).changeContextGraphPublishers(9n, 'add', [AUTHOR]))
      .rejects.toThrow('Context graph 9 does not exist on chain.');
    await expect(ownedBy(async () => { throw new Error('rpc down'); }).changeContextGraphPublishers(9n, 'add', [AUTHOR]))
      .rejects.toThrow('rpc down');
  });

  it('answers that a facade before 10.1.0 keeps no lists, and passes other send failures on', async () => {
    const adapter = ownedBy(DEPLOYER);
    adapter.sendContractTransaction = vi.fn(async () => { throw missingRevertData(); });
    await expect(adapter.changeContextGraphPublishers(9n, 'add', [AUTHOR])).rejects.toThrow(/older than 10\.1\.0/);
    adapter.sendContractTransaction = vi.fn(async () => { throw new Error('nonce too low'); });
    await expect(adapter.changeContextGraphPublishers(9n, 'add', [AUTHOR])).rejects.toThrow('nonce too low');
  });

  it('fails a change retryably when its gas estimate fails without revert data on 10.1.0', async () => {
    const adapter = ownedBy(DEPLOYER, {}, runtimeCode('addPublishers', 'removePublishers'));
    const estimate = jsonRpcErrorOn('eth_estimateGas');
    adapter.sendContractTransaction = vi.fn(async () => { throw estimate; });
    await expect(adapter.changeContextGraphPublishers(9n, 'remove', [AUTHOR]))
      .rejects.toMatchObject({ code: 'RPC_ENDPOINTS_EXHAUSTED', cause: estimate });
  });
});

describe('a read that one endpoint fails without revert data', () => {
  const ENDPOINTS = ['http://127.0.0.1:59998', 'http://127.0.0.1:59997'];
  const CURRENT = runtimeCode('isAuthorizedAuthor', 'getPublishers');
  const views = {
    isAuthorizedAuthor: async (_id: bigint, author: string) => author === AUTHOR,
    getPublishers: async () => [AUTHOR.toLowerCase()],
  };

  /** Two endpoints: the first fails every call with `failure`, the second answers with `views`. */
  function failingFirstEndpoint(code: string, failure: () => Error = () => jsonRpcErrorOn('eth_call')) {
    const failing = { isAuthorizedAuthor: vi.fn(async () => { throw failure(); }), getPublishers: vi.fn(async () => { throw failure(); }) };
    const answering = { isAuthorizedAuthor: vi.fn(views.isAuthorizedAuthor), getPublishers: vi.fn(views.getPublishers) };
    const adapter = adapterWith({ connect: (runner: unknown) => (runner === adapter.providers[0] ? failing : answering) }, code, ENDPOINTS);
    return { adapter, failing, answering };
  }

  it('asks the other endpoints on 10.1.0, where the bytecode shows the method is there', async () => {
    // A rate limit on eth_call, as ethers reads it: a revert without data.
    const probe = failingFirstEndpoint(CURRENT);
    await expect(probe.adapter.supportsContextGraphPublisherList()).resolves.toBe(true);
    expect(probe.answering.isAuthorizedAuthor).toHaveBeenCalledWith(0n, ethers.ZeroAddress);
    const gate = failingFirstEndpoint(CURRENT);
    await expect(gate.adapter.isAuthorizedAuthor(9n, AUTHOR)).resolves.toBe(true);
    // A `false` stands only when every endpoint answers it.
    await expect(gate.adapter.isAuthorizedAuthor(9n, OTHER)).rejects.toMatchObject({ code: 'RPC_ENDPOINTS_EXHAUSTED' });
    const list = failingFirstEndpoint(CURRENT);
    await expect(list.adapter.getContextGraphPublishers(9n)).resolves.toEqual([AUTHOR]);
    expect(list.answering.getPublishers).toHaveBeenCalledWith(9n);
  });

  it('fails retryably when every endpoint fails the call', async () => {
    const down = failingFirstEndpoint(CURRENT);
    down.answering.getPublishers.mockImplementation(async () => { throw jsonRpcErrorOn('eth_call'); });
    await expect(down.adapter.getContextGraphPublishers(9n)).rejects.toMatchObject({ code: 'RPC_ENDPOINTS_EXHAUSTED' });
    expect(down.answering.getPublishers).toHaveBeenCalledTimes(1);
  });

  it('answers at the first endpoint on a facade before 10.1.0, whose revert every endpoint would send', async () => {
    const legacy = failingFirstEndpoint(runtimeCode(), missingRevertData);
    await expect(legacy.adapter.supportsContextGraphPublisherList()).resolves.toBe(false);
    await expect(legacy.adapter.getContextGraphPublishers(9n)).resolves.toBeUndefined();
    expect(legacy.failing.isAuthorizedAuthor).toHaveBeenCalledTimes(1);
    expect(legacy.failing.getPublishers).toHaveBeenCalledTimes(1);
    expect(legacy.answering.isAuthorizedAuthor).not.toHaveBeenCalled();
    expect(legacy.answering.getPublishers).not.toHaveBeenCalled();
  });
});

describe('an empty result, which an endpoint without the contract code answers', () => {
  const ENDPOINTS = ['http://127.0.0.1:59998', 'http://127.0.0.1:59997'];
  const CURRENT = runtimeCode('isAuthorizedAuthor', 'getPublishers');
  const empty = () => { throw emptyResult(); };

  it('is not taken for a facade before 10.1.0 when the code has the method, so legacy registration is never picked', async () => {
    expect(emptyResult()).toMatchObject({ code: 'BAD_DATA', value: '0x' });
    const adapter = adapterWith({ isAuthorizedAuthor: vi.fn(async () => empty()), getPublishers: vi.fn(async () => empty()) }, CURRENT);
    // `false` here makes the agent register with the legacy create, which on 10.1.0 lists the roster.
    await expect(adapter.supportsContextGraphPublisherList()).rejects.toMatchObject({ code: 'RPC_ENDPOINTS_EXHAUSTED' });
    await expect(adapter.isAuthorizedAuthor(9n, AUTHOR)).rejects.toMatchObject({ code: 'RPC_ENDPOINTS_EXHAUSTED' });
    await expect(adapter.getContextGraphPublishers(9n)).rejects.toMatchObject({ code: 'RPC_ENDPOINTS_EXHAUSTED' });
  });

  it('asks the other endpoints, for the call and for the code', async () => {
    const isAuthorizedAuthor = vi.fn(async (_id: bigint, author: string) => author === AUTHOR);
    let adapter: any;
    adapter = adapterWith({
      connect: (runner: unknown) => (runner === adapter.providers[0]
        ? { isAuthorizedAuthor: async () => empty(), getPublishers: async () => empty() }
        : { isAuthorizedAuthor, getPublishers: async () => [AUTHOR] }),
    }, CURRENT, ENDPOINTS);
    // The real code read: the first endpoint has not seen the deployment either.
    delete adapter.readProvider;
    adapter.providers[0].getCode = vi.fn(async () => '0x');
    adapter.providers[1].getCode = vi.fn(async () => CURRENT);
    await expect(adapter.supportsContextGraphPublisherList()).resolves.toBe(true);
    await expect(adapter.isAuthorizedAuthor(9n, AUTHOR)).resolves.toBe(true);
    await expect(adapter.getContextGraphPublishers(9n)).resolves.toEqual([AUTHOR]);
    expect(adapter.providers[1].getCode).toHaveBeenCalled();
  });

  it('still answers that a facade without the method is older', async () => {
    const adapter = adapterWith({ isAuthorizedAuthor: vi.fn(async () => empty()), getPublishers: vi.fn(async () => empty()) });
    await expect(adapter.supportsContextGraphPublisherList()).resolves.toBe(false);
    await expect(adapter.getContextGraphPublishers(9n)).resolves.toBeUndefined();
  });

  it('fails retryably, and checks again next time, when no endpoint shows code at the address', async () => {
    const adapter = adapterWith({ isAuthorizedAuthor: vi.fn(async () => empty()) }, '0x');
    const getCode = vi.fn(async () => '0x');
    adapter.readProvider = (label: string, fn: (provider: unknown) => Promise<unknown>) => fn({ getCode });
    await expect(adapter.supportsContextGraphPublisherList()).rejects.toMatchObject({ code: 'RPC_ENDPOINTS_EXHAUSTED' });
    await expect(adapter.supportsContextGraphPublisherList()).rejects.toMatchObject({ code: 'RPC_ENDPOINTS_EXHAUSTED' });
    expect(getCode).toHaveBeenCalledTimes(2);
  });
});

describe('roster changes from the wallet that owns the graph', () => {
  const SECOND_PK = '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d';
  const SECOND = new ethers.Wallet(SECOND_PK).address;
  const RECEIPT = { hash: '0xbeef', blockNumber: 3, index: 0, status: 1, logs: [] };

  /**
   * `native`: wallet balances (1 ETH when not given). `facade`: the ContextGraphs a change asks whether it
   * keeps publisher lists, which happens only when the owner wallet has no gas and the primary signer has some.
   */
  function pool(
    additionalKeys: string[],
    owner: () => Promise<string>,
    native: Record<string, bigint | null> = {},
    facade: 'before 10.1.0' | '10.1.0' | 'unreadable' = '10.1.0',
  ): any {
    const adapter: any = new EVMChainAdapter({
      rpcUrl: 'http://127.0.0.1:59998',
      privateKey: DEPLOYER_PK,
      additionalKeys,
      hubAddress: '0x0000000000000000000000000000000000000001',
      chainId: 'evm:31337',
      staticNetwork: false,
    });
    adapter.init = async () => undefined;
    const isAuthorizedAuthor = vi.fn(async () => {
      if (facade === 'before 10.1.0') throw missingRevertData();
      if (facade === 'unreadable') throw jsonRpcErrorOn('eth_call');
      return false;
    });
    const code = facade === 'before 10.1.0' ? runtimeCode() : runtimeCode('isAuthorizedAuthor');
    const readProvider = adapter.readProvider.bind(adapter);
    adapter.readProvider = (label: string, fn: (provider: unknown) => Promise<unknown>, opts?: unknown) =>
      label === 'contextGraphs.getCode' ? fn({ getCode: async () => code }) : readProvider(label, fn, opts);
    adapter.contracts.contextGraphs = connectable({ isAuthorizedAuthor, target: addressN(197) });
    adapter.contracts.contextGraphStorage = connectable({ getContextGraphOwner: vi.fn(owner) });
    adapter.sendContractTransaction = vi.fn(async () => RECEIPT);
    adapter.getWalletFunding = vi.fn(async (address: string) => ({
      native: address in native ? native[address] : 10n ** 18n,
      trac: null,
    }));
    return adapter;
  }

  const senders = (adapter: any) =>
    (adapter.sendContractTransaction.mock.calls as [unknown, string, unknown[], { address: string }][])
      .map(([, method, , signer]) => [method, signer.address]);

  it('sends from the only wallet without reading the owner', async () => {
    const adapter = pool([], async () => OTHER);
    await adapter.addContextGraphParticipantAgent(9n, AUTHOR);
    expect(senders(adapter)).toEqual([['addParticipantAgent', DEPLOYER]]);
    expect(adapter.contracts.contextGraphStorage.getContextGraphOwner).not.toHaveBeenCalled();
  });

  it('sends from the pool wallet that owns the graph', async () => {
    const adapter = pool([SECOND_PK], async () => SECOND.toLowerCase());
    await adapter.addContextGraphParticipantAgent(9n, AUTHOR);
    await adapter.removeContextGraphParticipantAgent(9n, AUTHOR);
    expect(senders(adapter)).toEqual([['addParticipantAgent', SECOND], ['removeParticipantAgent', SECOND]]);
  });

  it('sends from the primary wallet when no pool wallet owns the graph, or the owner cannot be read', async () => {
    const foreign = pool([SECOND_PK], async () => OTHER);
    await foreign.addContextGraphParticipantAgent(9n, AUTHOR);
    const unreadable = pool([SECOND_PK], async () => { throw new Error('rpc down'); });
    await unreadable.removeContextGraphParticipantAgent(9n, AUTHOR);
    expect([...senders(foreign), ...senders(unreadable)]).toEqual([
      ['addParticipantAgent', DEPLOYER],
      ['removeParticipantAgent', DEPLOYER],
    ]);
  });

  it('sends from the primary wallet when the owner wallet has no gas and the primary has some, only before 10.1.0', async () => {
    // Before 10.1.0 a curator may change the roster too.
    const legacy = pool([SECOND_PK], async () => SECOND, { [SECOND]: 0n }, 'before 10.1.0');
    await legacy.addContextGraphParticipantAgent(9n, AUTHOR);
    // On 10.1.0 only the owner may, so the owner wallet's "insufficient funds" is the accurate answer. So it
    // stays when a failed RPC call leaves the facade unknown (a revert without data on a facade with the view).
    const current = pool([SECOND_PK], async () => SECOND, { [SECOND]: 0n }, '10.1.0');
    await current.addContextGraphParticipantAgent(9n, AUTHOR);
    const unknownFacade = pool([SECOND_PK], async () => SECOND, { [SECOND]: 0n }, 'unreadable');
    await unknownFacade.removeContextGraphParticipantAgent(9n, AUTHOR);
    // Both drained, or a balance that cannot be read: the owner wallet, as before.
    const bothDrained = pool([SECOND_PK], async () => SECOND, { [SECOND]: 0n, [DEPLOYER]: 0n }, 'before 10.1.0');
    await bothDrained.addContextGraphParticipantAgent(9n, AUTHOR);
    const unknownBalance = pool([SECOND_PK], async () => SECOND, { [SECOND]: null }, 'before 10.1.0');
    await unknownBalance.removeContextGraphParticipantAgent(9n, AUTHOR);
    expect([
      ...senders(legacy), ...senders(current), ...senders(unknownFacade), ...senders(bothDrained), ...senders(unknownBalance),
    ]).toEqual([
      ['addParticipantAgent', DEPLOYER],
      ['addParticipantAgent', SECOND],
      ['removeParticipantAgent', SECOND],
      ['addParticipantAgent', SECOND],
      ['removeParticipantAgent', SECOND],
    ]);
    expect(legacy.getWalletFunding).toHaveBeenCalledWith(SECOND, { metrics: 'native-only' });
    // The facade is asked only when the owner wallet has no gas and the primary signer has some.
    expect(current.contracts.contextGraphs.isAuthorizedAuthor).toHaveBeenCalledWith(0n, ethers.ZeroAddress);
    expect(unknownFacade.contracts.contextGraphs.isAuthorizedAuthor).toHaveBeenCalledTimes(1);
    expect(bothDrained.contracts.contextGraphs.isAuthorizedAuthor).not.toHaveBeenCalled();
    expect(unknownBalance.contracts.contextGraphs.isAuthorizedAuthor).not.toHaveBeenCalled();
  });
});
