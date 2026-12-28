// SPDX-License-Identifier: Apache-2.0

/**
 * The name lookup while some of the configured RPC endpoints give no answer.
 * Real HTTP servers and real ethers providers: how a refusal is judged depends
 * on the errors ethers makes of it.
 */

import type { ServerResponse } from 'node:http';
import { Contract, ethers } from 'ethers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EVMChainAdapter } from '../src/evm-adapter.js';
import { createMulticall3, MULTICALL3_ADDRESS } from '../src/evm-multicall-wire.js';
import { _resetRpcFailoverStatsForTest, _setRpcFailoverClockForTest } from '../src/rpc-failover-log.js';
import { withRpcRequestContext } from '../src/rpc-request-transport.js';
import { isTransientRpcTransportFailureWithoutTransaction } from '../src/chain-rpc-transport-error.js';
import { MULTICALL3_RUNTIME_CODE } from './fixtures/multicall3-runtime-code.js';
import {
  CHAIN_ID_HEX, createLoopbackJsonRpcTestHarness, sendJsonRpcError, sendJsonRpcResult, type LoopbackJsonRpcRequest,
} from './loopback-rpc-harness.js';
import { minimalConfig, NAME_HASH, resolverInternals } from './context-graph-name-hash-reverse-resolution.fixtures.js';

// Half a second instead of four for the endpoints that never answer.
vi.mock('../src/evm-adapter-constants.js', async (original) => ({
  ...await original<typeof import('../src/evm-adapter-constants.js')>(),
  CONTEXT_GRAPH_NAME_HASH_LATE_COUNTER_WAIT_MS: 500,
}));

const STORAGE = '0x00000000000000000000000000000000000000c6';
const HEAD = 100;
const storageInterface = new ethers.Interface([
  'function getNameHash(uint256) view returns (bytes32)',
  'function getLatestContextGraphId() view returns (uint256)',
  'event ContextGraphCreated(uint256 indexed contextGraphId, address indexed owner, bytes32 indexed nameHash)',
]);
const COUNTER = storageInterface.encodeFunctionData('getLatestContextGraphId');
const multicallInterface = createMulticall3().interface;
const nameOf = (id: number | bigint) => ethers.zeroPadValue(ethers.toBeHex(BigInt(id) + 0x10000n), 32);

type Refusal = (response: ServerResponse, call: LoopbackJsonRpcRequest) => void;
interface Endpoint {
  url: string;
  /** How many graphs this endpoint knows, when it is a block behind the chain. */
  graphs?: number;
  /** Set while the endpoint gives no usable answer. */
  refuse?: Refusal;
  /** It answers everything but the request for all names. */
  refuseTogether?: boolean;
  /** So many reads of one name come from a server behind this address that is a block behind and lacks the newest graph. */
  laggingNameReads?: number;
  /** Those servers also answer the reads of a given block, which they don't have yet. */
  lagsInGivenBlocks?: boolean;
  /** It leaves the creation events of these graphs out of its logs, without an error. */
  withoutEventsOf?: readonly number[];
  /** It goes down when its counter is read for the n-th time. */
  diesAtCounter?: number;
}

const down: Refusal = (response) => { response.socket!.destroy(); };
const http = (status: number, body: string): Refusal => (response) => {
  response.writeHead(status, { 'content-type': 'text/plain' });
  response.end(body);
};
const rpcError = (code: number, message: string, data?: string): Refusal => (response, call) =>
  sendJsonRpcError(response, call, code, message, data);

const harness = createLoopbackJsonRpcTestHarness();
const adapters: EVMChainAdapter[] = [];
let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  _resetRpcFailoverStatsForTest();
  warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(async () => {
  for (const adapter of adapters.splice(0)) adapter.destroy();
  await harness.stopAll();
  vi.restoreAllMocks();
  _resetRpcFailoverStatsForTest();
});

/** A registry with `graphs` graphs, read through `count` endpoints. */
async function registry(graphs: number, count = 3, { multicall3 = true, headBlock = HEAD } = {}) {
  const chain = { graphs, names: new Map<number, string>(), logScans: 0, afterNames: undefined as (() => void) | undefined };
  const endpoints: Endpoint[] = [];
  const word = (value: bigint | number) => ethers.toBeHex(value, 32);
  const known = (endpoint: Endpoint) => endpoint.graphs ?? chain.graphs;
  const nameAt = (endpoint: Endpoint, id: bigint) =>
    id > BigInt(known(endpoint)) ? ethers.ZeroHash : chain.names.get(Number(id)) ?? nameOf(id);
  const view = (endpoint: Endpoint, data: string) => {
    const parsed = storageInterface.parseTransaction({ data })!;
    if (parsed.name === 'getNameHash') return nameAt(endpoint, parsed.args[0] as bigint);
    return word(known(endpoint));
  };
  for (let index = 0; index < count; index += 1) {
    const endpoint: Endpoint = { url: '' };
    let counterReads = 0;
    endpoint.url = (await harness.start((call, response) => {
      const answer = (result: unknown) => sendJsonRpcResult(response, call, result);
      const [first, second] = call.params as [any, any];
      const head = endpoint.graphs === undefined ? headBlock : headBlock - 1;
      if (first?.data === COUNTER && second === 'latest' && ++counterReads === endpoint.diesAtCounter) endpoint.refuse = down;
      if (endpoint.refuse) return endpoint.refuse(response, call);
      if (chain.afterNames && ((call.method === 'eth_getLogs' && Number(first.toBlock) >= 95) || (call.method === 'eth_call' && first.data !== COUNTER))) {
        response.once('finish', chain.afterNames);
      }
      switch (call.method) {
        case 'eth_chainId': return answer(CHAIN_ID_HEX);
        case 'eth_blockNumber': return answer(ethers.toQuantity(head));
        case 'eth_getCode':
          return answer(first.toLowerCase() === MULTICALL3_ADDRESS.toLowerCase()
            ? multicall3 ? MULTICALL3_RUNTIME_CODE : '0x'
            : second === 'latest' || Number(second) >= 90 ? '0x1234' : '0x');
        case 'eth_getBlockByNumber': {
          const number = first === 'latest' ? head : Number(first);
          if (number > head) return answer(null);
          return answer({
            number: ethers.toQuantity(number), hash: word(number + 1), parentHash: word(number), timestamp: '0x1',
            nonce: '0x0000000000000000', difficulty: '0x0', gasLimit: '0x1', gasUsed: '0x0',
            miner: ethers.ZeroAddress, extraData: '0x', transactions: [],
          });
        }
        case 'eth_call': {
          if (first.to.toLowerCase() === STORAGE) {
            if (first.data !== COUNTER && endpoint.laggingNameReads && (second === 'latest' || endpoint.lagsInGivenBlocks)) {
              endpoint.laggingNameReads -= 1;
              if (second !== 'latest') return sendJsonRpcError(response, call, -32000, 'header not found');
              return answer(view({ ...endpoint, graphs: chain.graphs - 1 }, first.data));
            }
            return answer(view(endpoint, first.data));
          }
          if (endpoint.refuseTogether) return down(response, call);
          const [calls] = multicallInterface.decodeFunctionData('aggregate3', first.data);
          return answer(multicallInterface.encodeFunctionResult('aggregate3', [
            calls.map((inner: { callData: string }) => [true, view(endpoint, inner.callData)]),
          ]));
        }
        case 'eth_getLogs': {
          chain.logScans += 1;
          const [topic, , , name] = first.topics as (string | null)[];
          if (Number(first.fromBlock) > 95 || Number(first.toBlock) < 95) return answer([]);
          return answer(Array.from({ length: known(endpoint) }, (_, at) => BigInt(at + 1))
            .filter((id) => !endpoint.withoutEventsOf?.includes(Number(id)) && (name == null || nameAt(endpoint, id) === name))
            .map((id) => ({
              address: STORAGE, topics: [topic, word(id), word(1), nameAt(endpoint, id)], data: '0x',
              blockNumber: '0x5f', blockHash: word(96), transactionHash: word(id), transactionIndex: '0x0',
              logIndex: ethers.toQuantity(id), removed: false,
            })));
        }
        default: throw new Error(`unexpected ${call.method}`);
      }
    })).url;
    endpoints.push(endpoint);
  }
  const adapter: any = new EVMChainAdapter({
    ...minimalConfig(), staticNetwork: undefined, rpcUrl: endpoints[0]!.url, rpcUrls: endpoints.map(({ url }) => url),
  });
  adapters.push(adapter);
  adapter.initialized = true;
  adapter.init = async () => {};
  adapter.contracts = { contextGraphStorage: new Contract(STORAGE, storageInterface, adapter.providers[0]) };
  const { fence } = resolverInternals(adapter);
  const lookup = (name: string) => adapter.resolveContextGraphIdByNameHash(name) as Promise<bigint | null>;
  const lookupMany = (names: string[]) =>
    adapter.resolveContextGraphIdsByNameHashes(names) as Promise<ReadonlyMap<string, bigint | null>>;
  return { adapter, chain, endpoints, fence, lookup, lookupMany };
}

type Registry = Awaited<ReturnType<typeof registry>>;

const LANES = [
  ['names read one by one', 5, { multicall3: false }, false],
  ['names read together', 75, { multicall3: true }, false],
  ['the log scan', 75, { multicall3: false }, true],
] as const;

describe('Context Graph name lookup without an answer from every endpoint', () => {
  describe.each(LANES)('%s', (_lane, graphs, options, scans) => {
    it.each([0, 2])('answers from two of three endpoints when endpoint %i is down', async (index) => {
      const r = await registry(graphs, 3, options);
      r.endpoints[index]!.refuse = down;

      await expect(r.lookup(nameOf(graphs))).resolves.toBe(BigInt(graphs));
      await expect(r.lookup(NAME_HASH)).resolves.toBeNull();
      await expect(r.lookupMany([nameOf(3), nameOf(4), NAME_HASH]))
        .resolves.toEqual(new Map([[nameOf(3), 3n], [nameOf(4), 4n], [NAME_HASH, null]]));
      expect(r.chain.logScans > 0).toBe(scans);
    });

    it('answers from two of three endpoints when the third takes requests and never answers', async () => {
      const r = await registry(graphs, 3, options);
      r.endpoints[2]!.refuse = (response, call) => {
        if (call.method === 'eth_chainId') sendJsonRpcResult(response, call, CHAIN_ID_HEX);
      };

      await expect(r.lookupMany([nameOf(graphs), NAME_HASH]))
        .resolves.toEqual(new Map([[nameOf(graphs), BigInt(graphs)], [NAME_HASH, null]]));
    }, 20_000);

    it.each(['lookup', 'lookupMany'] as const)('names every graph with the name or gives no answer, when one is added during the %s', async (how) => {
      const last = graphs + 1;
      const r = await registry(last, 1, options);
      for (const id of [last - 1, last, last + 1]) r.chain.names.set(id, NAME_HASH);
      const ask = (): Promise<unknown> => how === 'lookup' ? r.lookup(NAME_HASH) : r.lookupMany([NAME_HASH]);
      const several = (...ids: number[]) => ({ code: 'CONTEXT_GRAPH_NAME_HASH_AMBIGUOUS', contextGraphIds: ids.map(String) });
      await expect(ask()).rejects.toMatchObject(several(last - 1, last));

      r.fence.invalidate();
      r.chain.afterNames = () => { r.chain.graphs = last + 1; };
      const error = await ask().catch((reason: unknown) => reason) as Error;
      expect(error.message).toMatch(new RegExp(`from ${last} to ${last + 1}`));
      expect(error).not.toHaveProperty('contextGraphIds');

      await expect(ask()).rejects.toMatchObject(several(last - 1, last, last + 1));
    });

    it('gives no answer from one of three, one of two or none of one', async () => {
      for (const [count, silent, message] of [
        [3, 2, /1 of 3 backends responded, need 2/],
        [2, 1, /1 of 2 backends responded, need 2/],
        [1, 1, /0 of 1 backends responded, need 1/],
      ] as const) {
        const r = await registry(graphs, count, options);
        for (const endpoint of r.endpoints.slice(0, silent)) endpoint.refuse = http(404, 'not found');
        for (const name of [nameOf(3), NAME_HASH]) {
          const error = await r.lookup(name).catch((cause: unknown) => cause);
          expect(error).toMatchObject({ code: 'RPC_ENDPOINT_MAJORITY_UNAVAILABLE', message: expect.stringMatching(message) });
          await expect(r.lookupMany([name, nameOf(4)])).rejects.toMatchObject({ code: 'RPC_ENDPOINT_MAJORITY_UNAVAILABLE' });
        }
        expect(r.fence.currentSlotRevision).toBe(0);
      }
    });

    it('answers from one of one and two of two', async () => {
      for (const count of [1, 2]) {
        const r = await registry(graphs, count, options);
        await expect(r.lookup(nameOf(3))).resolves.toBe(3n);
        await expect(r.lookup(NAME_HASH)).resolves.toBeNull();
      }
    });

    it('gives no answer when only one of the two that answer knows the newest graph', async () => {
      const r = await registry(graphs + 1, 3, options);
      r.endpoints[0]!.graphs = graphs;
      r.endpoints[2]!.refuse = down;

      for (const name of [nameOf(graphs + 1), NAME_HASH]) {
        await expect(r.lookup(name)).rejects.toMatchObject({
          code: 'RPC_ENDPOINT_MAJORITY_UNAVAILABLE', message: expect.stringMatching(/1 of 2 backends responded, need 2/),
        });
        await expect(r.lookupMany([name, nameOf(3)])).rejects.toMatchObject({ code: 'RPC_ENDPOINT_MAJORITY_UNAVAILABLE' });
      }
    });

    it.each([
      ['a lookup of one name', 2, (r: Registry) => r.lookup(NAME_HASH).then((id) => [id])],
      ['a lookup of several', 3, (r: Registry) => r.lookupMany([nameOf(3), NAME_HASH]).then((ids) => [...ids.values()])],
    ])('counts endpoints that die before the last read of the counter in %s', async (_name, lastRead, lookup) => {
      const one = await registry(graphs, 3, options);
      one.endpoints[2]!.diesAtCounter = lastRead;
      expect((await lookup(one)).at(-1)).toBeNull();
      expect(one.endpoints[2]!.refuse).toBe(down);

      const two = await registry(graphs, 3, options);
      for (const endpoint of two.endpoints.slice(1)) endpoint.diesAtCounter = lastRead;
      await expect(lookup(two)).rejects.toThrow(/incomplete registry high-water coverage .*1 of 3 backends responded, need 2/);
      expect(two.fence.currentSlotRevision).toBe(0);
    });
  });

  it('gives no answer from the log scan when an endpoint that knows the newest graph dies before the last read', async () => {
    const r = await registry(76, 3, { multicall3: false });
    r.endpoints[0]!.graphs = 75;
    r.endpoints[2]!.diesAtCounter = 3;

    await expect(r.lookupMany([nameOf(3), NAME_HASH]))
      .rejects.toThrow(/incomplete registry high-water coverage during historical scan; 1 of 2 backends responded, need 2/);
  });

  it.each([
    ['one of several graphs with the name', [70, 71, 72]],
    ['the only graph with the name', [72]],
    ['a graph with another name', [70]],
  ])('gives no answer from logs that lack %s', async (_case, named) => {
    const r = await registry(75, 1, { multicall3: false });
    for (const id of named) r.chain.names.set(id, NAME_HASH);
    r.endpoints[0]!.withoutEventsOf = [72];

    const error = await r.lookupMany([NAME_HASH]).catch((reason: unknown) => reason);
    expect(error).toMatchObject({ message: expect.stringMatching(/has 75 Context Graphs, but the creation events of only 74 came back/) });
    expect(error).not.toHaveProperty('contextGraphIds');

    r.endpoints[0]!.withoutEventsOf = undefined;
    const answer = r.lookupMany([NAME_HASH]);
    if (named.length > 1) await expect(answer).rejects.toMatchObject({ contextGraphIds: named.map(String) });
    else await expect(answer).resolves.toEqual(new Map([[NAME_HASH, BigInt(named[0]!)]]));
  });

  describe('on a chain with more blocks than the log scan may read', () => {
    const headBlock = 100_000_000;
    const tooFew = async (r: Registry, message: RegExp) => {
      for (const lookup of [() => r.lookup(NAME_HASH), () => r.lookupMany([nameOf(3), NAME_HASH])]) {
        const error = await lookup().catch((cause: unknown) => cause) as Error;
        expect(error).toMatchObject({ code: 'RPC_ENDPOINT_MAJORITY_UNAVAILABLE', message: expect.stringMatching(message) });
        expect(isTransientRpcTransportFailureWithoutTransaction(error)).toBe(true);
      }
    };

    it.each([
      [3, true, /1 of 3 backends responded, need 2/], [3, false, /1 of 3 backends responded, need 2/],
      [2, true, /1 of 2 backends responded, need 2/], [2, false, /1 of 2 backends responded, need 2/],
    ])('says that endpoints are down when one of %i gives its counter (Multicall3: %s)', async (count, multicall3, message) => {
      const r = await registry(75, count, { multicall3, headBlock });
      for (const endpoint of r.endpoints.slice(1)) endpoint.refuse = down;
      await tooFew(r, message);
      // It ends there: neither the names nor the logs are asked for.
      expect(warn.mock.calls.flat().join()).not.toContain('scanning the creation logs');
    });

    it('says that endpoints are down when all give their counter but only one the names', async () => {
      const r = await registry(75, 3, { headBlock });
      for (const endpoint of r.endpoints.slice(1)) endpoint.refuseTogether = true;
      await tooFew(r, /insufficient covering RPC quorum for current slot 1; 1 of 3 backends responded, need 2/);
    });

    it.each([
      ['a web page', http(200, '<html><body>Sign in</body></html>')],
      ['method not found', rpcError(-32601, 'the method eth_getCode does not exist/is not available')],
    ])('needs no scan when the first endpoint refuses the Multicall3 check too (%s)', async (_name, refuse) => {
      const r = await registry(75, 3, { headBlock });
      r.endpoints[0]!.refuse = refuse;
      await expect(r.lookup(nameOf(75))).resolves.toBe(75n);
      await expect(r.lookup(NAME_HASH)).resolves.toBeNull();
    });

    it('still says that the scan is too long when every endpoint answers', async () => {
      const r = await registry(75, 3, { multicall3: false, headBlock });
      await expect(withRpcRequestContext({ requestClass: 'background' }, () => r.lookup(NAME_HASH)))
        .rejects.toThrow(/historical ContextGraphCreated scan would need \d+ eth_getLogs calls/);
      // Somebody who waits for the answer gets it from single reads.
      await expect(r.lookup(NAME_HASH)).resolves.toBeNull();
    });
  });

  it('scans the logs when the names cannot be read together and the scan is short enough', async () => {
    const r = await registry(75);
    for (const endpoint of r.endpoints.slice(1)) endpoint.refuseTogether = true;
    await expect(r.lookup(nameOf(75))).resolves.toBe(75n);
    await expect(r.lookup(NAME_HASH)).resolves.toBeNull();
    expect(r.chain.logScans).toBeGreaterThan(0);
  });

  it('answers for a registry without any graph from two of three endpoints', async () => {
    const r = await registry(0);
    r.endpoints[1]!.refuse = down;
    await expect(r.lookup(NAME_HASH)).resolves.toBeNull();

    r.endpoints[2]!.refuse = down;
    await expect(r.lookupMany([NAME_HASH])).rejects.toThrow(/1 of 3 backends responded, need 2/);
  });

  describe.each([
    ['HTTP 401', http(401, 'invalid argument: api key')],
    ['HTTP 402', http(402, 'insufficient funds')],
    ['HTTP 403', http(403, 'invalid argument: origin')],
    ['HTTP 404', http(404, 'invalid argument: path')],
    ['HTTP 429', http(429, 'quota used up')],
    ['a web page', http(200, '<html><body>Sign in</body></html>')],
    ['method not found', rpcError(-32601, 'Method not found')],
    ['method not found, as geth says it', rpcError(-32601, 'the method eth_call does not exist/is not available')],
    ['method not supported', rpcError(-32004, 'method not supported')],
    ['a used-up quota in the body', rpcError(-32005, 'daily request count exceeded')],
    ['a JSON body that answers no request', http(200, '{"jsonrpc":"2.0","id":null,"error":{"code":-32000,"message":"Unauthorized"}}')],
  ])('an endpoint that refuses with %s', (_name, refuse) => {
    it.each([
      [0, 'every request'], [0, 'the reads after its chain id'], [2, 'every request'], [2, 'the reads after its chain id'],
    ])('counts as one without an answer (endpoint %i, %s)', async (index, refused) => {
      for (const [, graphs, options] of LANES) {
        const r = await registry(graphs, 3, options);
        r.endpoints[index]!.refuse = (response, call) => refused !== 'every request' && call.method === 'eth_chainId'
          ? sendJsonRpcResult(response, call, CHAIN_ID_HEX) : refuse(response, call);
        await expect(r.lookup(nameOf(graphs))).resolves.toBe(BigInt(graphs));
        await expect(r.lookup(NAME_HASH)).resolves.toBeNull();
      }
    });
  });
  it.each([
    ['a revert with data', rpcError(3, 'execution reverted', '0x08c379a0')],
    ['a revert without data', rpcError(-32000, 'execution reverted')],
    ['a result that cannot be decoded', (response, call) => sendJsonRpcResult(response, call, '0x')],
  ] as [string, Refusal][])('still fails when an endpoint answers the counter with %s, whatever the others say', async (_name, refuse) => {
    const r = await registry(5);
    r.endpoints[2]!.refuse = (response, call) => call.method === 'eth_chainId'
      ? sendJsonRpcResult(response, call, CHAIN_ID_HEX) : refuse(response, call);
    await expect(r.lookup(NAME_HASH)).rejects.toThrow(/1 of 3 RPC backends returned a non-retryable registry high-water failure/);
  });

  it('still fails when an endpoint is on another chain, whatever the others say', async () => {
    const r = await registry(5);
    r.endpoints[2]!.refuse = (response, call) => sendJsonRpcResult(response, call, '0x1');
    await expect(r.lookup(NAME_HASH)).rejects.toThrow(/non-retryable registry high-water failure/);
  });

  it.each(LANES)('does not take back a graph when the only endpoint that is not behind goes down (%s)', async (_lane, graphs, options) => {
    const r = await registry(graphs, 3, options);
    await expect(r.lookupMany([NAME_HASH])).resolves.toEqual(new Map([[NAME_HASH, null]]));
    r.chain.graphs += 1;
    r.chain.names.set(graphs + 1, NAME_HASH);
    for (const endpoint of r.endpoints.slice(0, 2)) endpoint.graphs = graphs;
    const found = new Map([[NAME_HASH, BigInt(graphs + 1)]]);
    await expect(r.lookupMany([NAME_HASH])).resolves.toEqual(found);

    r.endpoints[2]!.refuse = down;
    await expect(r.lookupMany([NAME_HASH])).rejects.toMatchObject({ code: 'RPC_ENDPOINT_MAJORITY_UNAVAILABLE' });
    for (const endpoint of r.endpoints.slice(0, 2)) endpoint.graphs = undefined;
    await expect(r.lookupMany([NAME_HASH])).resolves.toEqual(found);

    // All endpoints answer: fewer graphs than before is a reorg.
    r.endpoints[2]!.refuse = undefined;
    r.chain.graphs = graphs;
    await expect(r.lookupMany([NAME_HASH])).resolves.toEqual(new Map([[NAME_HASH, null]]));
  });

  describe('while a server behind an RPC address lacks the newest graph', () => {
    const newest = 5;
    const lagging = async (count: number, settings: Partial<Endpoint>) => {
      const r = await registry(newest, count, { multicall3: false });
      // Graphs 1 and 2 have no name at all.
      for (const id of [1, 2]) r.chain.names.set(id, ethers.ZeroHash);
      Object.assign(r.endpoints[0]!, settings);
      return r;
    };

    it.each([1, 3])('reads its name again in a block that has the graph (%i endpoints)', async (count) => {
      const r = await lagging(count, { laggingNameReads: newest });
      await expect(r.lookupMany([nameOf(newest), NAME_HASH]))
        .resolves.toEqual(new Map([[nameOf(newest), BigInt(newest)], [NAME_HASH, null]]));
    });

    it('gives no answer when it is the only endpoint and has no newer block, and answers the next lookup', async () => {
      const r = await lagging(1, { laggingNameReads: 100, lagsInGivenBlocks: true });
      await expect(r.lookupMany([nameOf(newest)])).rejects.toMatchObject({ code: 'CONTEXT_GRAPH_NAME_HASH_OVERTAKEN' });
      expect(r.fence.currentSlotRevision).toBe(0);

      r.endpoints[0]!.laggingNameReads = 0;
      await expect(r.lookupMany([nameOf(newest)])).resolves.toEqual(new Map([[nameOf(newest), BigInt(newest)]]));
    });

    it('answers from the other two of three endpoints', async () => {
      const r = await lagging(3, { laggingNameReads: 1_000, lagsInGivenBlocks: true });
      await expect(r.lookupMany([nameOf(newest), NAME_HASH]))
        .resolves.toEqual(new Map([[nameOf(newest), BigInt(newest)], [NAME_HASH, null]]));
    });

    it('counts an endpoint that goes down before the second read as one without an answer', async () => {
      const r = await lagging(1, { diesAtCounter: undefined });
      r.endpoints[0]!.refuse = (response, call) => {
        if (call.method === 'eth_blockNumber') return down(response, call);
        const [first, second] = call.params as [any, any];
        if (call.method === 'eth_chainId') return sendJsonRpcResult(response, call, CHAIN_ID_HEX);
        if (call.method === 'eth_getBlockByNumber') {
          return sendJsonRpcResult(response, call, {
            number: ethers.toQuantity(HEAD), hash: nameOf(1), parentHash: nameOf(2), timestamp: '0x1', nonce: '0x0000000000000000',
            difficulty: '0x0', gasLimit: '0x1', gasUsed: '0x0', miner: ethers.ZeroAddress, extraData: '0x', transactions: [],
          });
        }
        if (call.method === 'eth_getCode') return sendJsonRpcResult(response, call, second === undefined ? '0x1234' : '0x');
        return sendJsonRpcResult(response, call, first.data === COUNTER ? ethers.toBeHex(1, 32) : ethers.ZeroHash);
      };
      await expect(r.lookupMany([NAME_HASH])).rejects.toMatchObject({ code: 'RPC_ENDPOINT_MAJORITY_UNAVAILABLE' });
    });

    it('answers every lookup among graphs that have no name', async () => {
      const r = await lagging(2, {});
      for (let id = 1; id <= newest; id += 1) r.chain.names.set(id, ethers.ZeroHash);
      for (let lookup = 0; lookup < 3; lookup += 1) {
        await expect(r.lookupMany([NAME_HASH])).resolves.toEqual(new Map([[NAME_HASH, null]]));
        r.fence.invalidate();
      }
    });
  });

  it('says what to do without naming an endpoint, and names the silent ones once in the log', async () => {
    let now = 1_000_000;
    _setRpcFailoverClockForTest(() => now);
    const r = await registry(5);
    for (const endpoint of r.endpoints.slice(1)) endpoint.refuse = http(401, 'no key');
    const [first, ...silent] = r.endpoints.map(({ url }) => new URL(url).host);
    const lines = () => warn.mock.calls.map(([line]) => String(line)).filter((line) => line.includes('No answer from'));

    for (let attempt = 0; attempt < 3; attempt += 1) {
      const error = await r.lookupMany([NAME_HASH]).catch((cause: unknown) => cause) as Error;
      expect(error.message).toMatch(
        /1 of 3 backends responded, need 2\. Try again, or take the RPC endpoint that is down out of chain\.rpcUrls\.$/,
      );
      expect(error.message).not.toMatch(/127\.0\.0\.1|http/);
      expect(isTransientRpcTransportFailureWithoutTransaction(error)).toBe(true);
    }
    expect(lines()).toHaveLength(1);
    for (const host of silent) expect(lines()[0]).toContain(host);
    expect(lines()[0]).not.toContain(first);
    expect(lines()[0]).not.toContain('http://');

    now += 5 * 60_000;
    await expect(r.lookupMany([NAME_HASH])).rejects.toThrow();
    expect(lines()).toHaveLength(2);
    expect(lines()[1]).toContain('2 similar failures suppressed');
  });
});
