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
  /** How many registry counter reads fail before the endpoint answers them. */
  failingCounterReads?: number;
  /** What the endpoint answers for one id, when it differs from the chain. */
  readonly names: Map<bigint, string>;
  /** Runs before the endpoint answers a request for many names. */
  onTogether?: (ids: readonly bigint[]) => unknown;
  onSingle?: (id: bigint) => unknown;
  /** Ids whose view fails inside an answered request. */
  readonly reverts: Set<bigint>;
}

/** A chain with `graphs` graphs behind `endpointCount` endpoints, with every request recorded. */
function chain(graphs: number, { endpointCount = 3, code = MULTICALL3_RUNTIME_CODE as string | Error } = {}) {
  const adapter: any = new EVMChainAdapter(minimalConfig());
  adapter.initialized = true;
  adapter.init = vi.fn(async () => {});
  const state = { latestId: BigInt(graphs), anchorHash: `0x${'11'.repeat(32)}`, code };
  const names = new Map<bigint, string>();
  const endpoints: Endpoint[] = Array.from({ length: endpointCount }, (_, index) => ({
    name: `endpoint-${index}`, names: new Map(), reverts: new Set(),
  }));
  const requests = {
    counter: 0, block: 0, code: 0,
    together: [] as { endpoint: string; ids: bigint[]; counters: number; signal: AbortSignal | undefined }[],
    single: [] as { endpoint: string; id: bigint }[],
  };
  const answer = (endpoint: Endpoint, id: bigint, counter = endpoint.highWater ?? state.latestId) =>
    endpoint.names.get(id) ?? (id <= counter ? names.get(id) ?? nameOf(id) : ethers.ZeroHash);

  adapter.providers = endpoints;
  adapter.rpcUrls = endpoints.map(({ name }) => `http://${name}.invalid`);
  adapter.validatedRpcEndpoint = (provider: unknown) => ({ providerForRequest: async () => provider });
  adapter.contracts = { contextGraphStorage: { getAddress: async () => STORAGE, interface: storageInterface } };
  adapter.readTipProvider = vi.fn(async () => { requests.block += 1; return { number: 100, hash: state.anchorHash }; });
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
              return { success: true, returnData: id === undefined ? ethers.toBeHex(counter, 32) : answer(endpoint, id, counter) };
            });
          },
        },
      }
    : {
        getLatestContextGraphId: async () => {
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
  const total = () => requests.counter + requests.block + requests.code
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
    // Two counter reads per endpoint, the anchor and its check, the bytecode check, the names.
    expect(c.total()).toBe(6 + 2 + 1 + 3);

    await expect(c.adapter.resolveContextGraphIdByNameHash(nameOf(75))).resolves.toBe(75n);
    // The live check of the one name that was found.
    expect(c.requests.together.slice(3).map(({ ids }) => ids)).toEqual([[75n], [75n], [75n]]);
    expect(c.requests.single).toEqual([]);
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
    expect(c.total()).toBe(9 + 3 + 1 + 6);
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
    const c = chain(75);
    c.endpoints[0]!.names.set(40n, ethers.ZeroHash);
    for (const endpoint of c.endpoints.slice(1)) endpoint.failingCounterReads = 1;

    // One of three is no majority, whatever the counters say later.
    await expect(c.adapter.resolveContextGraphIdByNameHash(nameOf(40))).rejects.toThrow('log scan');
    expect(c.requests.together.map(({ endpoint }) => endpoint)).toEqual(['endpoint-0']);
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

    await expect(c.adapter.resolveContextGraphIdByNameHash(NAME_HASH))
      .rejects.toThrow(new RegExp(`the registry went back below current slot ${graphs}, or an RPC backend is behind`));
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

  describe('a caller that stops waiting', () => {
    /** Cancel the first bulk lookup when `id` is about to be asked for. */
    async function cancelledAt(c: ReturnType<typeof chain>, id: bigint) {
      const controller = new AbortController();
      const endpoint = c.endpoints[0]!;
      endpoint.onTogether = (ids) => { if (ids.includes(id)) controller.abort(new Error('caller left')); };
      await expect(c.adapter.resolveContextGraphIdsByNameHashes([NAME_HASH], { signal: controller.signal }))
        .rejects.toThrow('caller left');
      endpoint.onTogether = undefined;
      c.requests.together.length = 0;
    }

    it('leaves the names it had read to the next lookup, which still checks everything', async () => {
      const c = chain(1200, { endpointCount: 1 });
      await cancelledAt(c, 1200n);
      expect(c.fence.currentSlotRevision).toBe(0);
      const before = { ...c.requests };

      await expect(c.adapter.resolveContextGraphIdsByNameHashes([NAME_HASH])).resolves.toEqual(new Map([[NAME_HASH, null]]));

      expect(c.requests.together.map(({ ids }) => [ids[0], ids.length])).toEqual([[1001n, 200]]);
      expect(c.requests.counter - before.counter).toBe(3);
      expect(c.fence.currentSlotRevision).toBe(1);
    });

    it('leaves nothing when the binding is invalidated while the last request is still out', async () => {
      const c = chain(1200, { endpointCount: 1 });
      const lastRequest = deferred<void>();
      c.endpoints[0]!.onTogether = (ids) => {
        if (!ids.includes(1200n)) return undefined;
        lastRequest.resolve(undefined);
        return new Promise(() => {});
      };
      const controller = new AbortController();
      const lookup = c.adapter.resolveContextGraphIdsByNameHashes([NAME_HASH], { signal: controller.signal });
      await lastRequest.promise;
      expect(c.requests.together).toHaveLength(3);
      c.fence.invalidate();
      controller.abort(new Error('caller left'));
      await expect(lookup).rejects.toThrow('caller left');
      c.endpoints[0]!.onTogether = undefined;
      c.requests.together.length = 0;

      await expect(c.adapter.resolveContextGraphIdsByNameHashes([NAME_HASH])).resolves.toEqual(new Map([[NAME_HASH, null]]));
      expect(c.requests.together.map(({ ids }) => ids[0])).toEqual([1n, 501n, 1001n]);
    });

    it('keeps graphs without a name, also at the end of a request', async () => {
      const c = chain(1200, { endpointCount: 1 });
      for (const id of [3n, 700n, 1000n]) c.names.set(id, ethers.ZeroHash);
      await cancelledAt(c, 1200n);

      await expect(c.adapter.resolveContextGraphIdByNameHash(nameOf(1200))).resolves.toBe(1200n);
      expect(c.requests.together.map(({ ids }) => ids[0])).toEqual([1001n, 1200n]);
    });

    it.each([
      ['', false],
      [', also when later names were read after it grew again', true],
    ])('does not keep a single read beyond the end of a registry that was rolled back%s', async (_name, growsBefore) => {
      const c = chain(12, { endpointCount: 1, code: '0x' });
      const readTip = c.adapter.readTipProvider;
      // The counter said 12; by the time the anchor is read, three graphs are gone.
      c.adapter.readTipProvider = vi.fn(async () => { c.state.latestId = 9n; return readTip(); });
      const grow = () => { c.state.latestId = 12n; c.names.set(10n, NAME_HASH); };
      const controller = new AbortController();
      c.endpoints[0]!.onSingle = async (id) => {
        if (id !== 12n) return;
        await new Promise((resolve) => setImmediate(resolve));
        if (growsBefore) grow();
      };
      const readAnchor = c.adapter.readProviderRetryingNull;
      c.adapter.readProviderRetryingNull = vi.fn(async () => { controller.abort(new Error('caller left')); return readAnchor(); });
      await expect(c.adapter.resolveContextGraphIdsByNameHashes([nameOf(1)], { signal: controller.signal }))
        .rejects.toThrow('caller left');
      Object.assign(c.adapter, { readTipProvider: readTip, readProviderRetryingNull: readAnchor });
      c.endpoints[0]!.onSingle = undefined;
      expect(c.requests.single.map(({ id }) => id)).toEqual(range(1, 12));
      c.requests.single.length = 0;
      grow();

      await expect(c.adapter.resolveContextGraphIdByNameHash(NAME_HASH)).resolves.toBe(10n);
      expect(c.requests.single.map(({ id }) => id)).toEqual([10n, 11n, 12n, 10n]);
    });

    it('reads an id again that was still out while later ones had answered', async () => {
      const c = chain(5, { endpointCount: 1, code: '0x' });
      c.names.set(2n, NAME_HASH);
      const controller = new AbortController();
      c.endpoints[0]!.onSingle = (id) => {
        if (id === 5n) setImmediate(() => controller.abort(new Error('caller left')));
        return id === 2n ? new Promise(() => {}) : undefined;
      };
      await expect(c.adapter.resolveContextGraphIdsByNameHashes([NAME_HASH], { signal: controller.signal }))
        .rejects.toThrow('caller left');
      expect(c.requests.single.map(({ id }) => id)).toEqual(range(1, 5));
      c.endpoints[0]!.onSingle = undefined;
      c.requests.single.length = 0;

      await expect(c.adapter.resolveContextGraphIdsByNameHashes([NAME_HASH])).resolves.toEqual(new Map([[NAME_HASH, 2n]]));
      // From the gap on, and the live check of the name that was found.
      expect(c.requests.single.map(({ id }) => id)).toEqual([...range(2, 5), 2n]);
    });

    it('commits kept names even when no id is left to read', async () => {
      const c = chain(75);
      const controller = new AbortController();
      const readAnchor = c.adapter.readProviderRetryingNull;
      c.adapter.readProviderRetryingNull = vi.fn(async () => {
        controller.abort(new Error('caller left'));
        return c.state.anchorHash;
      });
      await expect(c.adapter.resolveContextGraphIdsByNameHashes([NAME_HASH], { signal: controller.signal }))
        .rejects.toThrow('caller left');
      c.adapter.readProviderRetryingNull = readAnchor;
      expect(c.fence.currentSlotRevision).toBe(0);

      await expect(c.adapter.resolveContextGraphIdByNameHash(nameOf(75))).resolves.toBe(75n);
      expect(c.requests.together.slice(3).map(({ ids }) => ids)).toEqual([[75n], [75n], [75n]]);
      expect(c.fence.currentSlotRevision).toBe(1);
    });

    it.each([
      ['the anchor block moved', (c: ReturnType<typeof chain>) => { c.state.anchorHash = `0x${'22'.repeat(32)}`; }],
      ['the binding was invalidated', (c: ReturnType<typeof chain>) => { c.fence.invalidate(); }],
      ['the endpoints changed', (c: ReturnType<typeof chain>) => { c.adapter.rpcUrls = ['http://other.invalid']; }],
    ])('leaves nothing once %s', async (_name, change) => {
      const c = chain(1200, { endpointCount: 1 });
      await cancelledAt(c, 1200n);
      change(c);

      await expect(c.adapter.resolveContextGraphIdsByNameHashes([NAME_HASH])).resolves.toEqual(new Map([[NAME_HASH, null]]));
      expect(c.requests.together.map(({ ids }) => ids[0])).toEqual([1n, 501n, 1001n]);
    });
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
