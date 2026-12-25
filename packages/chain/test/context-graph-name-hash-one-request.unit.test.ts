// SPDX-License-Identifier: Apache-2.0

import { ethers } from 'ethers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EVMChainAdapter } from '../src/evm-adapter.js';
import { MULTICALL3_ADDRESS } from '../src/evm-multicall-wire.js';
import { RpcRequestGovernorQueueFullError } from '../src/rpc-request-governor.js';
import { activeRpcRequestAbortSignal, activeRpcRequestContext, withRpcRequestContext, type RpcRequestContextInput } from '../src/rpc-request-transport.js';
import { MULTICALL3_RUNTIME_CODE } from './fixtures/multicall3-runtime-code.js';
import { deferred, minimalConfig, NAME_HASH, resolverInternals } from './context-graph-name-hash-reverse-resolution.fixtures.js';

const STORAGE = '0x00000000000000000000000000000000000000c6';
const storageInterface = new ethers.Interface([
  'function getNameHash(uint256) view returns (bytes32)',
  'function getLatestContextGraphId() view returns (uint256)',
  'event ContextGraphCreated(uint256 indexed contextGraphId, bytes32 indexed nameHash)',
]);
const nameOf = (id: number | bigint) => ethers.zeroPadValue(ethers.toBeHex(BigInt(id) + 0x10000n), 32);
const timeout = () => Object.assign(new Error('timed out'), { code: 'RPC_TIMEOUT' });

interface Endpoint {
  readonly name: string;
  /** Registry counter, when it differs from the chain's. */
  highWater?: bigint;
  /** Registry counter inside a request for many names, when that one is served by an older block. */
  togetherHighWater?: bigint;
  /** The counter fails inside an answered request. */
  counterReverts?: boolean;
  /** The registry counter at the anchor block cannot be read. */
  failingAnchorCounter?: boolean;
  /** How many registry counter reads fail before the endpoint answers them. */
  failingCounterReads?: number;
  /** What the endpoint answers for one id, when it differs from the chain. */
  readonly names: Map<bigint, string>;
  /** Runs before the endpoint answers a request for many names. */
  onTogether?: (ids: readonly bigint[]) => unknown;
  onSingle?: (id: bigint) => unknown;
  /** The view that reports success without data inside an answered request. */
  malformed?: bigint | 'counter';
  /** Ids whose view fails inside an answered request. */
  readonly reverts: Set<bigint>;
}

/** A chain with `graphs` graphs behind `endpointCount` endpoints, with every request recorded. */
function chain(graphs: number, { endpointCount = 3, code = MULTICALL3_RUNTIME_CODE as string | Error } = {}) {
  const adapter: any = new EVMChainAdapter(minimalConfig());
  adapter.initialized = true;
  adapter.init = vi.fn(async () => {});
  const state = { latestId: BigInt(graphs), head: 100, anchorLatestId: undefined as bigint | undefined, anchorHash: `0x${'11'.repeat(32)}`, code };
  const names = new Map<bigint, string>();
  const endpoints: Endpoint[] = Array.from({ length: endpointCount }, (_, index) => ({
    name: `endpoint-${index}`, names: new Map(), reverts: new Set(),
  }));
  const requests = {
    counter: 0, anchorCounter: 0, block: 0, code: 0,
    together: [] as { endpoint: string; ids: bigint[]; counters: number; signal: AbortSignal | undefined }[],
    single: [] as { endpoint: string; id: bigint }[],
  };
  const answer = (endpoint: Endpoint, id: bigint, counter = endpoint.highWater ?? state.latestId) =>
    endpoint.names.get(id) ?? (id <= counter ? names.get(id) ?? nameOf(id) : ethers.ZeroHash);

  adapter.providers = endpoints;
  adapter.rpcUrls = endpoints.map(({ name }) => `http://${name}.invalid`);
  adapter.validatedRpcEndpoint = (provider: unknown) => ({ providerForRequest: async () => provider });
  adapter.contracts = { contextGraphStorage: { getAddress: async () => STORAGE, interface: storageInterface } };
  adapter.readTipProvider = vi.fn(async () => { requests.block += 1; return { number: state.head, hash: state.anchorHash }; });
  adapter.readProviderRetryingNull = vi.fn(async () => { requests.block += 1; return state.anchorHash; });
  adapter.readProvider = vi.fn(async () => {
    requests.code += 1;
    if (state.code instanceof Error) throw state.code;
    return state.code;
  });
  adapter.rebindContract = (contract: { target?: string }, endpoint: Endpoint) => contract.target === MULTICALL3_ADDRESS
    ? {
        aggregate3: {
          // Like the contract: a failing view without `allowFailure` fails the whole request.
          staticCall: async (calls: { target: string; allowFailure: boolean; callData: string }[]) => {
            const views = calls.map(({ target, allowFailure, callData }) => {
              expect(target).toBe(STORAGE);
              const view = storageInterface.parseTransaction({ data: callData })!;
              return { allowFailure, id: view.name === 'getNameHash' ? view.args[0] as bigint : undefined };
            });
            const ids = views.flatMap(({ id }) => id === undefined ? [] : [id]);
            requests.together.push({
              endpoint: endpoint.name, ids, counters: views.length - ids.length, signal: activeRpcRequestAbortSignal(),
            });
            await endpoint.onTogether?.(ids);
            const counter = endpoint.togetherHighWater ?? endpoint.highWater ?? state.latestId;
            return views.map(({ allowFailure, id }) => {
              if (id === undefined ? endpoint.counterReverts : endpoint.reverts.has(id)) {
                if (!allowFailure) throw Object.assign(new Error('Multicall3: call failed'), { code: 'CALL_EXCEPTION' });
                return { success: false, returnData: '0x' };
              }
              if (endpoint.malformed === (id ?? 'counter')) return { success: true, returnData: '0x' };
              return { success: true, returnData: id === undefined ? ethers.toBeHex(counter, 32) : answer(endpoint, id, counter) };
            });
          },
        },
      }
    : {
        getLatestContextGraphId: async (at?: { blockTag: number }) => {
          if (at !== undefined) {
            expect(at.blockTag).toBe(state.head);
            requests.anchorCounter += 1;
            if (endpoint.failingAnchorCounter) throw timeout();
            return state.anchorLatestId ?? endpoint.highWater ?? state.latestId;
          }
          requests.counter += 1;
          if (endpoint.failingCounterReads) { endpoint.failingCounterReads -= 1; throw timeout(); }
          return endpoint.highWater ?? state.latestId;
        },
        getNameHash: async (id: bigint) => {
          requests.single.push({ endpoint: endpoint.name, id });
          await endpoint.onSingle?.(id);
          return answer(endpoint, id);
        },
      };
  const scan = vi.fn(async () => { throw new Error('log scan'); });
  adapter.resolveContractDeployBlock = scan;
  const total = () => requests.counter + requests.anchorCounter + requests.block + requests.code
    + requests.together.length + requests.single.length;
  return { adapter, endpoints, names, requests, scan, state, total, fence: resolverInternals(adapter).fence };
}

const range = (first: number, last: number) =>
  Array.from({ length: last - first + 1 }, (_, index) => BigInt(first + index));

describe('Context Graph names read in one request', () => {
  let warn: ReturnType<typeof vi.spyOn>;
  beforeEach(() => { warn = vi.spyOn(console, 'warn').mockImplementation(() => {}); });
  afterEach(() => { warn.mockRestore(); });

  it('answers a free and a taken name above 64 graphs without a log scan', async () => {
    const c = chain(75);

    await expect(c.adapter.resolveContextGraphIdByNameHash(NAME_HASH)).resolves.toBeNull();
    expect(c.requests.together.map(({ endpoint, ids }) => [endpoint, ids])).toEqual(
      c.endpoints.map(({ name }) => [name, range(1, 75)]),
    );
    // The counter travels with the names.
    expect(c.requests.together.map(({ counters }) => counters)).toEqual([1, 1, 1]);
    expect(c.requests.single).toEqual([]);
    // Two counter reads per endpoint, the anchor and its two checks, the bytecode check, the names, the counter at the anchor.
    expect(c.total()).toBe(6 + 3 + 1 + 3 + 3);

    await expect(c.adapter.resolveContextGraphIdByNameHash(nameOf(75))).resolves.toBe(75n);
    // The live check of the one name that was found.
    expect(c.requests.together.slice(3).map(({ ids }) => ids)).toEqual([[75n], [75n], [75n]]);
    expect(c.requests.single).toEqual([]);
    expect(c.requests.anchorCounter).toBe(3);
    expect(c.requests.code).toBe(1);
    expect(c.scan).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });

  it('answers a bulk lookup, and checks the names it found, in one request per endpoint each', async () => {
    const c = chain(75);
    const taken = range(1, 70).map(nameOf);

    const result = await c.adapter.resolveContextGraphIdsByNameHashes([...taken, NAME_HASH]);

    expect(result.size).toBe(71);
    expect(result.get(nameOf(70))).toBe(70n);
    expect(result.get(NAME_HASH)).toBeNull();
    expect(c.requests.together.map(({ ids }) => ids.length)).toEqual([75, 75, 75, 70, 70, 70]);
    expect(c.requests.single).toEqual([]);
    expect(c.total()).toBe(9 + 3 + 1 + 6 + 3);
    expect(c.scan).not.toHaveBeenCalled();
  });

  it('splits a long registry into requests of 500 names', async () => {
    const c = chain(1200, { endpointCount: 1 });

    await expect(c.adapter.resolveContextGraphIdByNameHash(nameOf(1200))).resolves.toBe(1200n);

    expect(c.requests.together.map(({ ids }) => [ids[0], ids.length]))
      .toEqual([[1n, 500], [501n, 500], [1001n, 200], [1200n, 1]]);
  });

  it('still scans the creation logs above 10,000 graphs', async () => {
    const c = chain(10_001);

    await expect(c.adapter.resolveContextGraphIdByNameHash(NAME_HASH)).rejects.toThrow('log scan');
    expect(c.requests.together).toEqual([]);
  });

  it('uses the shared request for a small registry as well', async () => {
    const c = chain(36);

    await expect(c.adapter.resolveContextGraphIdByNameHash(NAME_HASH)).resolves.toBeNull();
    expect(c.requests.together).toHaveLength(3);
    expect(c.requests.single).toEqual([]);
  });

  it('reads only the new ids on a later lookup, also when there is only one', async () => {
    const c = chain(75);
    await c.adapter.resolveContextGraphIdByNameHash(NAME_HASH);

    c.state.latestId = 78n;
    await expect(c.adapter.resolveContextGraphIdByNameHash(nameOf(500))).resolves.toBeNull();
    expect(c.requests.together.slice(3).map(({ ids }) => ids)).toEqual([range(76, 78), range(76, 78), range(76, 78)]);

    c.state.latestId = 79n;
    await expect(c.adapter.resolveContextGraphIdByNameHash(nameOf(501))).resolves.toBeNull();
    expect(c.requests.together.slice(6).map(({ ids }) => ids)).toEqual([[79n], [79n], [79n]]);
    expect(c.requests.single).toEqual([]);
  });

  it('fails when endpoints disagree on one id inside the request', async () => {
    const c = chain(75);
    c.endpoints[1]!.names.set(40n, NAME_HASH);

    await expect(c.adapter.resolveContextGraphIdByNameHash(nameOf(3)))
      .rejects.toThrow(/RPC backends disagree on current slot 40/);
    expect(c.fence.currentSlotRevision).toBe(0);
    expect(c.requests.single).toEqual([]);
    expect(c.scan).not.toHaveBeenCalled();
  });

  it('fails when one view inside an answered request fails, whatever the others say', async () => {
    const c = chain(75);
    c.endpoints[2]!.reverts.add(12n);

    await expect(c.adapter.resolveContextGraphIdByNameHash(nameOf(3)))
      .rejects.toThrow(/1 of 3 covering RPC backends returned a non-retryable failure for current slot 12/);
    expect(c.scan).not.toHaveBeenCalled();
  });

  it('fails when the counter inside an answered request fails, whatever the others say', async () => {
    const c = chain(75);
    c.endpoints[2]!.counterReverts = true;

    await expect(c.adapter.resolveContextGraphIdByNameHash(nameOf(3)))
      .rejects.toThrow(/1 of 3 covering RPC backends returned a non-retryable failure for current slot 1$/);
    expect(c.scan).not.toHaveBeenCalled();
  });

  it.each([
    ['a name', 12n, 12],
    ['the counter', 'counter', 1],
  ] as const)('fails when an endpoint reports success without data for %s, whatever the others say', async (_name, view, slot) => {
    const c = chain(75);
    c.endpoints[2]!.malformed = view;

    await expect(c.adapter.resolveContextGraphIdByNameHash(nameOf(3)))
      .rejects.toThrow(new RegExp(`1 of 3 covering RPC backends returned a non-retryable failure for current slot ${slot}$`));
    expect(c.requests.single).toEqual([]);
    expect(c.scan).not.toHaveBeenCalled();
    expect(c.fence.currentSlotRevision).toBe(0);
  });

  it.each([
    ['two answers for one id differ', (c: ReturnType<typeof chain>) => { c.endpoints[3]!.names.set(40n, NAME_HASH); },
      /RPC backends disagree on current slot 40/],
    ['one view fails', (c: ReturnType<typeof chain>) => { c.endpoints[3]!.reverts.add(40n); },
      /non-retryable failure for current slot 40/],
  ])('fails instead of scanning the logs when too few endpoints answer and %s', async (_name, contradict, message) => {
    const c = chain(75, { endpointCount: 4 });
    for (const endpoint of c.endpoints.slice(0, 2)) endpoint.onTogether = () => { throw timeout(); };
    contradict(c);

    await expect(c.adapter.resolveContextGraphIdByNameHash(NAME_HASH)).rejects.toThrow(message);
    expect(c.scan).not.toHaveBeenCalled();
    expect(c.fence.currentSlotRevision).toBe(0);
  });

  it('counts endpoints whose registry counter was missing at first, also when it is there at the end', async () => {
    const c = chain(75, { endpointCount: 5 });
    for (const endpoint of c.endpoints.slice(0, 2)) endpoint.names.set(40n, ethers.ZeroHash);
    c.endpoints[2]!.onTogether = () => { throw timeout(); };
    for (const endpoint of c.endpoints.slice(3)) endpoint.failingCounterReads = 1;

    // Two of five is no majority, whatever the counters say later.
    await expect(c.adapter.resolveContextGraphIdByNameHash(nameOf(40))).rejects.toThrow('log scan');
    expect(c.requests.together.map(({ endpoint }) => endpoint)).toEqual(['endpoint-0', 'endpoint-1', 'endpoint-2']);
    expect(c.requests.single).toEqual([]);
    expect(c.fence.currentSlotRevision).toBe(0);
  });

  it('fails when a found name changes before the second check', async () => {
    const c = chain(75);
    c.endpoints[0]!.onTogether = (ids) => { if (ids.length === 2) c.names.set(7n, NAME_HASH); };

    await expect(c.adapter.resolveContextGraphIdsByNameHashes([nameOf(3), nameOf(7)]))
      .rejects.toThrow(/indexed slot 7 currently commits/);
    expect(c.requests.together.map(({ ids }) => ids.length)).toEqual([75, 75, 75, 2, 2, 2]);
    expect(c.fence.currentSlotRevision).toBe(0);
  });

  it('finds a duplicate name inside the request', async () => {
    const c = chain(75);
    c.names.set(70n, nameOf(3));

    await expect(c.adapter.resolveContextGraphIdByNameHash(nameOf(3))).rejects.toThrow(/ambiguous.*2 numeric ids/);
  });

  it('asks an endpoint that is behind only for the ids it knows', async () => {
    const c = chain(75);
    c.endpoints[0]!.highWater = 73n;

    await expect(c.adapter.resolveContextGraphIdByNameHash(nameOf(75))).resolves.toBe(75n);
    expect(c.requests.together.map(({ ids }) => ids.length)).toEqual([73, 75, 75, 1, 1]);
  });

  it('finds a graph that was just registered while one of three endpoints is a block behind', async () => {
    const c = chain(76);
    // Its first counter came from a newer block than its names do.
    c.endpoints[0]!.togetherHighWater = 75n;

    await expect(c.adapter.resolveContextGraphIdByNameHash(nameOf(76))).resolves.toBe(76n);
    expect(c.requests.single).toEqual([]);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([12, 75])('fails without another way of reading when too few endpoints know a graph (%i graphs)', async (graphs) => {
    const c = chain(graphs);
    for (const endpoint of c.endpoints.slice(0, 2)) endpoint.togetherHighWater = BigInt(graphs - 1);

    await expect(c.adapter.resolveContextGraphIdByNameHash(NAME_HASH)).rejects.toMatchObject({
      code: 'CONTEXT_GRAPH_NAME_HASH_OVERTAKEN',
      message: expect.stringMatching(new RegExp(`the registry went back below current slot ${graphs}, or an RPC backend is behind`)),
    });
    expect(c.requests.single).toEqual([]);
    expect(c.scan).not.toHaveBeenCalled();
    expect(c.fence.currentSlotRevision).toBe(0);
  });

  it.each([1200, 501])('leaves no false answer when the registry goes back and grows again during the lookup (%i graphs)', async (graphs) => {
    const c = chain(graphs);
    const last = BigInt(graphs);
    const reused = graphs === 1200 ? 950n : last;
    const grow = () => { c.state.latestId = last; c.names.set(reused, NAME_HASH); };
    // The request that covers the reused id is answered while the graph is gone.
    for (const endpoint of c.endpoints) {
      endpoint.onTogether = (ids) => { if (ids.includes(reused)) c.state.latestId = reused - 50n; else if (ids[0]! > reused) grow(); };
    }
    const readAnchor = c.adapter.readProviderRetryingNull;
    c.adapter.readProviderRetryingNull = vi.fn(async () => { grow(); return readAnchor(); });

    await expect(c.adapter.resolveContextGraphIdByNameHash(NAME_HASH)).rejects.toThrow(/the registry went back below/);
    expect(c.fence.currentSlotRevision).toBe(0);

    for (const endpoint of c.endpoints) endpoint.onTogether = undefined;
    grow();
    await expect(c.adapter.resolveContextGraphIdByNameHash(NAME_HASH)).resolves.toBe(reused);
  });

  it('leaves no false answer about the one graph that is new since the last lookup', async () => {
    const c = chain(75);
    await c.adapter.resolveContextGraphIdByNameHash(NAME_HASH);
    c.state.latestId = 76n;
    c.names.set(76n, NAME_HASH);
    for (const endpoint of c.endpoints) endpoint.togetherHighWater = 75n;

    await expect(c.adapter.resolveContextGraphIdsByNameHashes([NAME_HASH])).rejects.toThrow(/went back below current slot 76/);
    for (const endpoint of c.endpoints) endpoint.togetherHighWater = undefined;
    await expect(c.adapter.resolveContextGraphIdsByNameHashes([NAME_HASH])).resolves.toEqual(new Map([[NAME_HASH, 76n]]));
  });

  it.each([
    ['times out', timeout],
    ['refuses the call like a revert', () => Object.assign(new Error('missing revert data'), { code: 'CALL_EXCEPTION' })],
  ])('needs a strict majority when one endpoint %s', async (_name, failure) => {
    const c = chain(75);
    c.endpoints[0]!.onTogether = () => { throw failure(); };
    await expect(c.adapter.resolveContextGraphIdByNameHash(NAME_HASH)).resolves.toBeNull();
    expect(c.requests.single).toEqual([]);

    // Two of two have to answer: one of two is no majority.
    const two = chain(75, { endpointCount: 2 });
    two.endpoints[0]!.onTogether = () => { throw failure(); };
    await expect(two.adapter.resolveContextGraphIdByNameHash(NAME_HASH)).rejects.toThrow('log scan');
    expect(two.requests.single).toEqual([]);
    expect(two.fence.currentSlotRevision).toBe(0);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/scanning the creation logs: .*1 of 2 backends responded, need 2/));
  });

  it('reads up to 64 names one by one when the request fails', async () => {
    const c = chain(64);
    for (const endpoint of c.endpoints) endpoint.onTogether = () => { throw timeout(); };

    await expect(c.adapter.resolveContextGraphIdByNameHash(NAME_HASH)).resolves.toBeNull();
    expect(c.requests.single).toHaveLength(64 * 3);
    expect(c.scan).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('reading them one by one'));
  });

  it.each([501, 550])('scans the logs when the last request fails, without single reads for the rest (%i graphs)', async (graphs) => {
    const c = chain(graphs);
    for (const endpoint of c.endpoints) {
      endpoint.onTogether = (ids) => { if (ids.includes(BigInt(graphs))) throw timeout(); };
      // A single read would be answered by a block before the registration.
      endpoint.names.set(BigInt(graphs), ethers.ZeroHash);
    }

    await expect(c.adapter.resolveContextGraphIdByNameHash(nameOf(graphs))).rejects.toThrow('log scan');
    expect(c.requests.together.map(({ ids }) => ids.length)).toEqual([500, 500, 500, graphs - 500, graphs - 500, graphs - 500]);
    expect(c.requests.single).toEqual([]);
    expect(c.fence.currentSlotRevision).toBe(0);
  });

  it('scans the logs above 64 graphs also when only a few are new', async () => {
    const c = chain(75);
    await c.adapter.resolveContextGraphIdByNameHash(NAME_HASH);
    c.state.latestId = 78n;
    for (const endpoint of c.endpoints) endpoint.onTogether = () => { throw timeout(); };

    await expect(c.adapter.resolveContextGraphIdByNameHash(nameOf(78))).rejects.toThrow('log scan');
    expect(c.requests.single).toEqual([]);
    expect(c.fence.currentSlotRevision).toBe(1);
  });

  it.each([
    ['accepts two unchanged names', false],
    ['fails when one of two names changed', true],
  ])('%s in single reads after the shared check of found names failed', async (_name, changed) => {
    const c = chain(75);
    for (const endpoint of c.endpoints) {
      endpoint.onTogether = (ids) => {
        if (ids.length !== 2) return;
        if (changed) c.names.set(7n, NAME_HASH);
        throw timeout();
      };
    }
    const lookup = c.adapter.resolveContextGraphIdsByNameHashes([nameOf(3), nameOf(7)]);

    if (changed) await expect(lookup).rejects.toThrow(/indexed slot 7 currently commits/);
    else await expect(lookup).resolves.toEqual(new Map([[nameOf(3), 3n], [nameOf(7), 7n]]));
    expect(new Set(c.requests.single.map(({ id }) => id))).toEqual(new Set([3n, 7n]));
    expect(c.requests.single).toHaveLength(2 * 3);
    expect(c.scan).not.toHaveBeenCalled();
    expect(c.fence.currentSlotRevision).toBe(changed ? 0 : 1);
  });

  it('fails when a second graph takes the name while the found one is read on its own', async () => {
    const c = chain(75);
    // The anchor block stays at 75, so that no other check can end this lookup.
    c.state.anchorLatestId = 75n;
    c.names.set(3n, NAME_HASH);
    for (const endpoint of c.endpoints) {
      endpoint.onTogether = (ids) => { if (ids.length === 1) throw timeout(); };
      endpoint.onSingle = () => { c.state.latestId = 76n; c.names.set(76n, NAME_HASH); };
    }

    await expect(c.adapter.resolveContextGraphIdByNameHash(NAME_HASH)).rejects.toThrow(/registry advanced from 75 to 76/);
    expect(c.requests.single.map(({ id }) => id)).toEqual([3n, 3n, 3n]);
    expect(c.fence.currentSlotRevision).toBe(0);
  });

  it.each([
    ['one endpoint already has', 0, 1],
    ['one endpoint already has', 74, 75],
    ['all endpoints already have', 0, 1],
    ['all endpoints already have', 74, 75],
  ])('keeps no name from a graph that %s but the anchor block has not (%i graphs kept before)', async (who, kept, firstId) => {
    const c = chain(74);
    if (kept > 0) await c.adapter.resolveContextGraphIdByNameHash(NAME_HASH);
    if (who.startsWith('one')) c.endpoints[0]!.highWater = 75n;
    else Object.assign(c.state, { latestId: 75n, anchorLatestId: 74n });
    await expect(c.adapter.resolveContextGraphIdByNameHash(nameOf(75))).resolves.toBe(75n);

    // The newer block is replaced: same old anchor block, same counter, another name.
    Object.assign(c.state, { latestId: 75n, anchorLatestId: undefined, head: 101 });
    c.endpoints[0]!.highWater = undefined;
    c.names.set(75n, NAME_HASH);
    c.requests.together.length = 0;
    await expect(c.adapter.resolveContextGraphIdsByNameHashes([NAME_HASH])).resolves.toEqual(new Map([[NAME_HASH, 75n]]));
    expect(c.requests.together[0]!.ids).toEqual(range(firstId, 75));

    // Now the anchor block has it.
    c.requests.together.length = 0;
    await expect(c.adapter.resolveContextGraphIdByNameHash(nameOf(500))).resolves.toBeNull();
    expect(c.requests.together).toEqual([]);
  });

  it('ends an older cached miss when it sees the new graph, also when it cannot keep it', async () => {
    const c = chain(36);
    await expect(c.adapter.resolveContextGraphIdByNameHash(NAME_HASH)).resolves.toBeNull();
    Object.assign(c.state, { latestId: 37n, anchorLatestId: 36n });
    c.names.set(37n, NAME_HASH);

    await expect(c.adapter.resolveContextGraphIdByNameHash(nameOf(500))).resolves.toBeNull();
    await expect(c.adapter.resolveContextGraphIdByNameHash(NAME_HASH)).resolves.toBe(37n);
  });

  it('fails when the anchor block has more graphs than the lookup read', async () => {
    const c = chain(75);
    c.state.anchorLatestId = 76n;
    await expect(c.adapter.resolveContextGraphIdByNameHash(nameOf(76))).rejects.toThrow(/registry advanced from 75 to 76/);
    expect(c.fence.currentSlotRevision).toBe(0);

    Object.assign(c.state, { latestId: 76n, anchorLatestId: undefined });
    await expect(c.adapter.resolveContextGraphIdByNameHash(nameOf(76))).resolves.toBe(76n);
  });

  it.each(['verifyCurrentBindings', 'anchorHasAllGraphs'])('fails when the anchor block is replaced during %s', async (step) => {
    const c = chain(75);
    c.names.set(3n, NAME_HASH);
    const run = c.fence[step].bind(c.fence);
    c.fence[step] = async (...args: unknown[]) => {
      const result = await run(...args);
      // Graph 75 is another one now, with the same name. The counter stays the same.
      c.state.anchorHash = `0x${'22'.repeat(32)}`;
      c.names.set(75n, NAME_HASH);
      return result;
    };

    await expect(c.adapter.resolveContextGraphIdByNameHash(NAME_HASH)).rejects.toThrow(/canonical chain anchor changed/);
    expect(c.fence.currentSlotRevision).toBe(0);
  });

  it.each([[1, 3], [3, 6]])('answers when the counter at the anchor cannot be read from %i of three endpoints', async (failing, nextRequests) => {
    const c = chain(75);
    for (const endpoint of c.endpoints.slice(0, failing)) endpoint.failingAnchorCounter = true;

    await expect(c.adapter.resolveContextGraphIdByNameHash(nameOf(75))).resolves.toBe(75n);
    c.requests.together.length = 0;
    await expect(c.adapter.resolveContextGraphIdByNameHash(nameOf(74))).resolves.toBe(74n);
    // Kept: only the found name is checked. Not kept: all names are read first.
    expect(c.requests.together).toHaveLength(nextRequests);
  });

  it('ends as cancelled while the counter at the anchor is read', async () => {
    const c = chain(75);
    const controller = new AbortController();
    const check = c.fence.anchorHasAllGraphs.bind(c.fence);
    c.fence.anchorHasAllGraphs = (...args: unknown[]) => { controller.abort(new Error('caller left')); return check(...args); };

    await expect(c.adapter.resolveContextGraphIdsByNameHashes([nameOf(75)], { signal: controller.signal })).rejects.toThrow('caller left');
    expect(c.fence.currentSlotRevision).toBe(0);
  });

  it('answers from the log scan after a later request failed, and keeps nothing', async () => {
    const c = chain(501);
    for (const endpoint of c.endpoints) endpoint.onTogether = (ids) => { if (ids.includes(501n)) throw timeout(); };
    const provider = Object.assign(c.endpoints[0]!, { getBlock: async (number: number) => ({ number, hash: c.state.anchorHash }) });
    c.adapter.contracts.contextGraphStorage.filters = { ContextGraphCreated: () => ({}) };
    c.adapter.resolveContractDeployBlock = async () => ({ fromBlock: 100, head: 100, scanProviders: [{ provider, backendHead: 100 }] });
    c.adapter.queryEventLogsPage = async () => ({
      logs: range(1, 501).map((id) => storageInterface.encodeEventLog('ContextGraphCreated', [id, nameOf(id)])),
      provider,
    });

    await expect(c.adapter.resolveContextGraphIdsByNameHashes([nameOf(501), NAME_HASH]))
      .resolves.toEqual(new Map([[nameOf(501), 501n], [NAME_HASH, null]]));
    expect(c.requests.together.map(({ ids }) => ids.length)).toEqual([500, 500, 500, 1, 1, 1]);
    // The live check of the name that the logs gave.
    expect(c.requests.single.map(({ id }) => id)).toEqual([501n, 501n, 501n]);
    expect(c.fence.currentSlotRevision).toBe(0);
  });

  it('accepts a graph without a name in the shared request', async () => {
    const c = chain(75);
    c.names.set(75n, ethers.ZeroHash);
    await expect(c.adapter.resolveContextGraphIdByNameHash(NAME_HASH)).resolves.toBeNull();
    expect(c.requests.single).toEqual([]);
    expect(c.fence.currentSlotRevision).toBe(1);
  });

  it('fails when a second graph takes the name while the found one is checked', async () => {
    const c = chain(75);
    // The anchor block stays at 75, so that no other check can end this lookup.
    c.state.anchorLatestId = 75n;
    c.names.set(3n, NAME_HASH);
    for (const endpoint of c.endpoints) {
      endpoint.onTogether = (ids) => { if (ids.length === 1) { c.state.latestId = 76n; c.names.set(76n, NAME_HASH); } };
    }

    await expect(c.adapter.resolveContextGraphIdByNameHash(NAME_HASH)).rejects.toThrow(/registry advanced from 75 to 76/);
    expect(c.requests.together.at(-1)!.ids).toEqual([3n]);
    expect(c.fence.currentSlotRevision).toBe(0);
    await expect(c.adapter.resolveContextGraphIdByNameHash(NAME_HASH)).rejects.toThrow(/ambiguous.*2 numeric ids/);
  });

  it('compares both names of one graph that are checked in the same request', async () => {
    const c = chain(75);
    const boundary = await c.fence.loadProviderHighWaters();
    const multicall3 = await c.adapter.backgroundReadBatching.checkedMulticall3();
    const check = (names: string[]) =>
      c.fence.verifyCurrentBindings(new Map(names.map((name) => [name, 42n])), boundary, multicall3);

    await expect(check([nameOf(42)])).resolves.toBe(true);
    for (const names of [[NAME_HASH, nameOf(42)], [nameOf(42), NAME_HASH]]) {
      await expect(check(names)).rejects.toThrow(new RegExp(`indexed slot 42 currently commits .*, expected ${NAME_HASH}`));
    }
    expect(c.requests.together.at(-1)!.ids).toEqual([42n, 42n]);
    expect(c.requests.single).toEqual([]);
  });

  it('does not check hundreds of found names one by one when that request fails', async () => {
    const c = chain(75);
    await c.adapter.resolveContextGraphIdByNameHash(NAME_HASH);
    for (const endpoint of c.endpoints) endpoint.onTogether = () => { throw timeout(); };

    await expect(c.adapter.resolveContextGraphIdsByNameHashes(range(1, 75).map(nameOf)))
      .rejects.toThrow(/insufficient covering RPC quorum/);
    expect(c.requests.single).toEqual([]);
  });

  it('does not ask again id by id when the node itself refused the request', async () => {
    const c = chain(30);
    for (const endpoint of c.endpoints) endpoint.onTogether = () => { throw new RpcRequestGovernorQueueFullError(256); };

    await expect(c.adapter.resolveContextGraphIdByNameHash(NAME_HASH))
      .rejects.toBeInstanceOf(RpcRequestGovernorQueueFullError);
    expect(c.requests.single).toEqual([]);
  });

  it.each([
    ['no Multicall3', '0x'],
    ['something else at its address', '0x60006000'],
    ['a bytecode check that fails', new Error('endpoint unavailable')],
  ])('with %s reads one by one up to 64 graphs and scans above', async (_name, code) => {
    const small = chain(64, { code });
    await expect(small.adapter.resolveContextGraphIdByNameHash(nameOf(64))).resolves.toBe(64n);
    expect(small.requests.single).toHaveLength(65 * 3);
    expect(small.requests.anchorCounter).toBe(0);
    // The anchor and one check of it, as without shared requests.
    expect(small.requests.block).toBe(2);
    expect(small.scan).not.toHaveBeenCalled();

    const large = chain(65, { code });
    await expect(large.adapter.resolveContextGraphIdByNameHash(nameOf(65))).rejects.toThrow('log scan');
    expect(large.requests.single).toEqual([]);
    expect(large.requests.together).toEqual([]);
  });

  it('does not wait for the bytecode check where many names cannot be read together', async () => {
    const one = chain(1);
    const tooMany = chain(10_001);
    for (const c of [one, tooMany]) c.adapter.readProvider.mockImplementation(() => new Promise(() => {}));
    const signal = AbortSignal.timeout(1_000);

    await expect(one.adapter.resolveContextGraphIdByNameHash(nameOf(1), { signal })).resolves.toBe(1n);
    await expect(tooMany.adapter.resolveContextGraphIdByNameHash(nameOf(1), { signal })).rejects.toThrow('log scan');
  });

  describe('with a bytecode check that does not answer', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });

    function unanswered(graphs: number) {
      const c = chain(graphs);
      const check = deferred<string>();
      c.adapter.readProvider.mockImplementation(() => check.promise);
      const controller = new AbortController();
      const settled = vi.fn();
      const lookup = c.adapter.resolveContextGraphIdsByNameHashes([nameOf(graphs)], { signal: controller.signal });
      lookup.then(settled, settled);
      return { c, check, controller, settled, lookup };
    }

    it('reads a small registry one by one after a second, and together once the check has answered', async () => {
      const { c, check, settled, lookup } = unanswered(2);
      await vi.advanceTimersByTimeAsync(999);
      expect(settled).not.toHaveBeenCalled();
      expect(c.requests.single).toEqual([]);

      await vi.advanceTimersByTimeAsync(1);
      await expect(lookup).resolves.toEqual(new Map([[nameOf(2), 2n]]));
      expect(c.requests.together).toEqual([]);

      check.resolve(MULTICALL3_RUNTIME_CODE);
      await vi.advanceTimersByTimeAsync(0);
      c.requests.single.length = 0;
      await expect(c.adapter.resolveContextGraphIdsByNameHashes([nameOf(1)])).resolves.toEqual(new Map([[nameOf(1), 1n]]));
      expect(c.requests.single).toEqual([]);
      expect(c.adapter.readProvider).toHaveBeenCalledTimes(1);
      // No timer is left behind once the check has answered in time.
      expect(vi.getTimerCount()).toBe(0);
    });

    it('waits for it from 65 graphs on', async () => {
      const { c, check, settled, lookup } = unanswered(65);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(settled).not.toHaveBeenCalled();

      check.resolve(MULTICALL3_RUNTIME_CODE);
      await expect(lookup).resolves.toEqual(new Map([[nameOf(65), 65n]]));
      expect(c.requests.single).toEqual([]);
    });

    it('lets a small lookup go when its caller stops waiting', async () => {
      const { controller, lookup, c } = unanswered(2);
      await vi.advanceTimersByTimeAsync(500);
      controller.abort(new Error('caller left'));

      await expect(lookup).rejects.toThrow('caller left');
      expect(c.requests.single).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it('honours the read batching switch', async () => {
    vi.stubEnv('DKG_DISABLE_RPC_READ_BATCHING', '1');
    try {
      const c = chain(36);
      await expect(c.adapter.resolveContextGraphIdByNameHash(NAME_HASH)).resolves.toBeNull();
      expect(c.requests.together).toEqual([]);
      expect(c.requests.code).toBe(0);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('rebuilds when the anchor block moved', async () => {
    const c = chain(75);
    await c.adapter.resolveContextGraphIdByNameHash(NAME_HASH);
    c.state.anchorHash = `0x${'22'.repeat(32)}`;
    c.names.set(20n, NAME_HASH);

    await expect(c.adapter.resolveContextGraphIdsByNameHashes([NAME_HASH])).resolves.toEqual(new Map([[NAME_HASH, 20n]]));
    expect(c.requests.together.map(({ ids }) => ids.length)).toEqual([75, 75, 75, 75, 75, 75, 1, 1, 1]);
  });

  it('stops the reads of a cancelled caller', async () => {
    const c = chain(1200, { endpointCount: 1 });
    const started = deferred<void>();
    c.endpoints[0]!.onTogether = () => { started.resolve(undefined); return new Promise(() => {}); };
    const controller = new AbortController();

    const lookup = c.adapter.resolveContextGraphIdByNameHash(NAME_HASH, { signal: controller.signal });
    await started.promise;
    controller.abort(new Error('caller left'));

    await expect(lookup).rejects.toThrow('caller left');
    await vi.waitFor(() => expect(c.requests.together[0]!.signal?.aborted).toBe(true));
    expect(c.requests.together).toHaveLength(1);
    expect(c.requests.single).toEqual([]);
    expect(c.scan).not.toHaveBeenCalled();
  });

  it('reads every name again after a cancelled lookup', async () => {
    const c = chain(1200, { endpointCount: 1 });
    const controller = new AbortController();
    c.endpoints[0]!.onTogether = (ids) => { if (ids.includes(1200n)) controller.abort(new Error('caller left')); };
    await expect(c.adapter.resolveContextGraphIdsByNameHashes([NAME_HASH], { signal: controller.signal }))
      .rejects.toThrow('caller left');
    expect(c.requests.together).toHaveLength(3);
    expect(c.fence.currentSlotRevision).toBe(0);
    c.endpoints[0]!.onTogether = undefined;
    c.requests.together.length = 0;

    // A newer block was replaced: same counter, same anchor block, another name.
    c.names.set(2n, NAME_HASH);
    await expect(c.adapter.resolveContextGraphIdsByNameHashes([NAME_HASH])).resolves.toEqual(new Map([[NAME_HASH, 2n]]));
    expect(c.requests.together.map(({ ids }) => [ids[0], ids.length])).toEqual([[1n, 500], [501n, 500], [1001n, 200], [2n, 1]]);
  });

  it.each<[string, RpcRequestContextInput]>([
    ['a foreground caller', { requestClass: 'foreground' }],
    ['a background caller with authority priority', { requestClass: 'background', admissionPriority: 'authority' }],
  ])('does not hold %s behind the bytecode check of a background caller', async (_name, context) => {
    const c = chain(75);
    const held = deferred<string>();
    // As at start: background requests wait, foreground ones are sent.
    c.adapter.readProvider.mockImplementation(async () =>
      activeRpcRequestContext().requestClass === 'background' ? held.promise : MULTICALL3_RUNTIME_CODE);
    const settled = vi.fn();
    const background = withRpcRequestContext(
      { requestClass: 'background' },
      () => c.adapter.resolveContextGraphIdsByNameHashes([NAME_HASH]),
    );
    background.then(settled, settled);
    await vi.waitFor(() => expect(c.adapter.readProvider).toHaveBeenCalledTimes(1));

    await expect(withRpcRequestContext(context, () =>
      c.adapter.resolveContextGraphIdsByNameHashes([nameOf(75)], { signal: AbortSignal.timeout(2_000) })))
      .resolves.toEqual(new Map([[nameOf(75), 75n]]));
    expect(settled).not.toHaveBeenCalled();

    held.resolve(MULTICALL3_RUNTIME_CODE);
    await expect(background).resolves.toEqual(new Map([[NAME_HASH, null]]));
  });
});
