// SPDX-License-Identifier: Apache-2.0

/**
 * The adapter's own views over the batching seam: the same public reads, with
 * the number of physical requests they cost counted at the transport.
 */

import { ethers } from 'ethers';
import { makeClient } from './rpc-failover-test-helpers.js';
import { afterEach, describe, expect, it } from 'vitest';

import {
  background,
  checkedAdapter,
  makeAdapter,
  PUBLISHER,
  rootOf,
} from './fixtures/request-counting-adapter.js';

afterEach(() => { delete process.env.DKG_DISABLE_RPC_READ_BATCHING; });

describe('adapter views in the background request class', () => {
  it('pins a registration count to the requested block outside latest-only batching', async () => {
    const { adapter } = makeAdapter();
    const args: unknown[][] = [];
    Reflect.get(adapter, 'rpcFailover').readContract = async (_label: unknown, _contract: unknown, call: (c: unknown) => unknown) =>
      call({ getContextGraphKaCount: (...input: unknown[]) => { args.push(input); return 11n; } });
    expect(await background(() => adapter.getContextGraphKCCountAtBlock(42n, 104))).toBe(11n);
    expect(args).toEqual([[42n, { blockTag: 104 }]]);
  });

  it.each([true, false])('restarts the pinned count and both fork checks after a mismatch (after=%s)', async after => {
    const { adapter } = makeAdapter();
    // The counting fixture intercepts reads. Restore the adapter's production failover loop.
    Reflect.deleteProperty(adapter, 'readProvider');
    const calls: string[] = [];
    const primary = { send: async () => {
      calls.push('primary');
      return { hash: after && calls.length === 1 ? '0xa' : '0xb' };
    } };
    const backup = { send: async () => { calls.push('backup'); return { hash: '0xa' }; } };
    Object.assign(adapter, {
      rpcFailover: makeClient([primary, backup], ['http://primary.test', 'http://backup.test']),
      requireContextGraphStorage: () => ({ connect: (p: unknown) => ({
        async getContextGraphKaCount() { calls.push(p === primary ? 'old' : 'new'); return p === primary ? 1n : 6n; },
      }) }),
    });
    expect(await adapter.getContextGraphKCCountAtBlock(42n, 104, { mode: 'match', height: 100, hash: '0xa' })).toBe(6n);
    expect(calls).toEqual([...(after ? ['primary', 'old', 'primary'] : ['primary']), 'backup', 'new', 'backup']);
  });

  it('uses a confirmed replacement only after exhausting providers that could verify the original', async () => {
    const { adapter } = makeAdapter();
    Reflect.deleteProperty(adapter, 'readProvider');
    let sibling: string | undefined = '0xb';
    const primary = { send: async () => ({ hash: '0xb' }) };
    let siblingTip = '0xb';
    let siblingCount = 1n;
    const backup = { send: async (_method: string, args: string[]) => ({ hash: args[0] === '0x6a' ? siblingTip : sibling }) };
    Object.assign(adapter, {
      rpcFailover: makeClient([primary, backup], ['http://primary.test', 'http://backup.test']),
      requireContextGraphStorage: () => ({ connect: (provider: unknown) => ({
        getContextGraphKaCount: async () => provider === primary ? 1n : sibling === '0xa' ? 2n : siblingCount,
      }) }),
    });
    const read = (confirmed = true) => adapter.getContextGraphKCCountAtBlock(42n, 106, {
      height: 101, hash: '0xa', mode: confirmed ? 'allow-confirmed-replacement' : 'match',
    });
    await expect(read(false)).rejects.toThrow();
    await expect(read()).resolves.toBe(1n);
    siblingTip = '0xd';
    await expect(read()).rejects.toThrow('registration block');
    siblingTip = '0xb';
    siblingCount = 4n;
    await expect(read()).rejects.toThrow('registration block');
    siblingCount = 1n;
    sibling = '0xc';
    await expect(read()).rejects.toThrow('registration block');
    sibling = undefined;
    await expect(read()).rejects.toThrow();
    sibling = '0xa';
    await expect(read()).resolves.toBe(2n);
  });

  it.each(['lower', 'fork'])('retries both counts on one provider after a %s comparison', async cause => {
    const { adapter } = makeAdapter();
    Reflect.deleteProperty(adapter, 'readProvider');
    const rpc = (tip: string) => ({ send: async (_method: string, [height]: string[]) =>
      ({ hash: height === '0x64' ? '0xa' : tip }) });
    let tipReads = 0;
    const primary = { send: async (_method: string, [height]: string[]) => ({
      hash: height === '0x64' ? '0xa' : cause === 'fork' && ++tipReads > 1 ? '0xd' : '0xb',
    }) };
    const backup = rpc('0xc');
    const calls: string[] = [];
    Object.assign(adapter, {
      rpcFailover: makeClient([primary, backup], ['http://primary.test', 'http://backup.test']),
      requireContextGraphStorage: () => ({ connect: (p: unknown) => ({
        async getContextGraphKaCount(_id: bigint, { blockTag }: { blockTag: number }) {
          calls.push((p === primary ? 'old-' : 'new-') + blockTag);
          return cause === 'lower' && p === primary && blockTag === 101 ? 2n : 1n;
        },
      }) }),
    });
    expect(await adapter.getContextGraphKCCountAtBlock(42n, 106, {
      mode: 'allow-confirmed-replacement', height: 100, hash: '0xa', compareAt: 101,
    })).toBe(1n);
    expect(calls).toEqual(['old-106', 'old-101', 'new-106', 'new-101']);
  });

  it('checks the registration block on the count provider before and after the read', async () => {
    const { adapter } = makeAdapter();
    const originals: string[] = [];
    const hashes = ['0xb', '0xa', '0xb', '0xa', '0xa'];
    const provider = { send: async (method: string, params: unknown[]) => {
      if (params[0] === '0x6a') return { hash: '0xf' };
      const original = params[0] === '0x65';
      expect([method, ...params]).toEqual(['eth_getBlockByNumber', original ? '0x65' : '0x64', false]);
      return { hash: (original ? originals : hashes).shift() };
    } };
    let reads = 0;
    Object.assign(adapter, {
      readTipProvider: (_label: string, operation: (p: unknown) => unknown) => operation(provider),
      requireContextGraphStorage: () => ({ connect: (p: unknown) => {
        expect(p).toBe(provider);
        return { getContextGraphKaCount: async (id: bigint, options: unknown) => {
          reads++;
          expect([id, options]).toEqual([42n, { blockTag: reads >= 3 ? 106 : 104 }]);
          return 5n;
        } };
      } }),
    });
    const read = () => adapter.getContextGraphKCCountAtBlock(42n, 104, { mode: 'match', height: 100, hash: '0xA' });
    await expect(read()).rejects.toThrow('registration block');
    expect(reads).toBe(0);
    await expect(read()).rejects.toThrow('registration block');
    await expect(read()).resolves.toBe(5n);
    expect(reads).toBe(2);
    expect(hashes).toEqual([]);
    originals.push('0xb', '0xb', '0xb', '0xb');
    hashes.push('0xc', '0xc', '0xc', '0xd');
    const replay = () => adapter.getContextGraphKCCountAtBlock(42n, 106, {
      mode: 'allow-confirmed-replacement', height: 101, hash: '0xa', replay: { height: 100, hash: '0xc' },
    });
    await expect(replay()).resolves.toBe(5n);
    await expect(replay()).rejects.toThrow('registration block');
    expect(reads).toBe(4);
    expect([originals, hashes]).toEqual([[], []]);
  });

  it('sends the first read directly while the bytecode check runs', async () => {
    const { adapter, requests } = makeAdapter();

    const root = await background(() => adapter.getLatestMerkleRoot(9n));

    expect(ethers.hexlify(root)).toBe(rootOf(9n));
    expect(requests).toEqual(['multicall3.getCode', 'kas.getLatestMerkleRoot']);
  });

  it('answers the three reads that authenticate an asset from one request', async () => {
    const { adapter, requests } = await checkedAdapter();

    const [root, rootCount, contextGraphId] = await background(() => Promise.all([
      adapter.getLatestMerkleRoot(7n),
      adapter.getMerkleRootCount(7n),
      adapter.getKAContextGraphId(7n),
    ]));

    expect(ethers.hexlify(root)).toBe(rootOf(7n));
    expect(rootCount).toBe(3n);
    expect(contextGraphId).toBe(42n);
    expect(requests).toEqual(['multicall3.aggregate3']);
  });

  it('caps the aggregate request on every node, and leaves a direct view as it was', async () => {
    const { adapter, policies } = await checkedAdapter();

    await background(() => adapter.getLatestMerkleRoot(7n));
    await adapter.getLatestMerkleRoot(7n);

    expect(policies.get('multicall3.aggregate3')).toBe('watchdogPointRead');
    expect(policies.get('kas.getLatestMerkleRoot')).toBeUndefined();
  });

  it('answers a pass worth of positions and sizing reads from one request', async () => {
    const { adapter, requests } = await checkedAdapter();
    const ordinals = Array.from({ length: 10 }, (_unused, index) => BigInt(index));

    const [kaIds, contexts, count, publisher] = await background(() => Promise.all([
      Promise.all(ordinals.map((ordinal) => adapter.getContextGraphKCAt(42n, ordinal))),
      Promise.all(ordinals.map((ordinal) => adapter.getKnowledgeAssetUpdateContext(1_000n + ordinal))),
      adapter.getContextGraphKCCount(42n),
      adapter.getLatestMerkleRootPublisher(1_000n),
    ]));

    expect(kaIds).toEqual(ordinals.map((ordinal) => 1_000n + ordinal));
    expect(contexts[0]).toMatchObject({ merkleRootsCount: 3n, byteSize: 4_096n, merkleLeafCount: 17 });
    expect(count).toBe(10n);
    expect(publisher).toBe(PUBLISHER);
    expect(requests).toEqual(['multicall3.aggregate3']);
  });

  it('returns the same values as the same reads issued in the foreground', async () => {
    const { adapter, requests } = await checkedAdapter();
    const read = () => Promise.all([
      adapter.getLatestMerkleRoot(5n),
      adapter.getMerkleRootCount(5n),
      adapter.getKnowledgeAssetUpdateContext(5n),
      adapter.getKAContextGraphId(5n),
      adapter.getContextGraphKCAt(42n, 3n),
      adapter.getLatestMerkleRootPublisher(5n),
    ]);

    const foreground = await read();
    const foregroundRequests = requests.splice(0);
    const batched = await background(read);

    expect(batched).toEqual(foreground);
    // One request per read in the foreground, as before; one for all in the background.
    expect(foregroundRequests.sort()).toEqual([
      'cgStorage.getContextGraphKaAt',
      'cgStorage.kaToContextGraph',
      'kas.getKnowledgeAssetUpdateContext',
      'kas.getKnowledgeAssetUpdateContext',
      'kas.getLatestMerkleRoot',
      'kas.getLatestMerkleRootPublisher',
    ]);
    expect(requests).toEqual(['multicall3.aggregate3']);
  });

  it('issues every read directly when the kill switch is set', async () => {
    const { adapter, requests } = await checkedAdapter();
    process.env.DKG_DISABLE_RPC_READ_BATCHING = '1';

    await background(() => Promise.all([adapter.getLatestMerkleRoot(1n), adapter.getKAContextGraphId(1n)]));

    expect(requests).toEqual(['kas.getLatestMerkleRoot', 'cgStorage.kaToContextGraph']);
  });
});
