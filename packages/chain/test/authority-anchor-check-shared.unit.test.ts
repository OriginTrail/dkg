// SPDX-License-Identifier: Apache-2.0

/**
 * Reads of one kept projection share the look at the block it is anchored at.
 * Real reader, index and projection cache on a scripted chain; the node has no
 * event log here, so every check needs an endpoint.
 */

import { ethers, type JsonRpcProvider } from 'ethers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ContextGraphAuthorityReadOptions } from '../src/chain-adapter.js';
import { ContextGraphAuthorityIndex } from '../src/context-graph-authority-index.js';
import { loadAbi } from '../src/evm-adapter-abi.js';
import { SHARED_AUTHORITY_ANCHOR_CHECK_MS } from '../src/evm-context-graph-authority-anchor-check.js';
import { createEvmContextGraphAuthorityIndexRevisionReaderV1 } from '../src/evm-context-graph-authority-index-reader.js';
import { withRpcRequestContext } from '../src/rpc-request-transport.js';
import { rpcUsageConsumerContext } from '../src/rpc-usage-issuer-context.js';
import { MemoryAuthorityIndexStore } from './helpers/context-graph-authority-index.js';

const STORAGE = `0x${'cd'.repeat(20)}`;
const OWNER = ethers.getAddress(`0x${'11'.repeat(20)}`);
const MEMBER = ethers.getAddress(`0x${'22'.repeat(20)}`);
const NAME = ethers.keccak256(ethers.toUtf8Bytes('members-only'));
const UNREGISTERED = ethers.keccak256(ethers.toUtf8Bytes('not-on-chain'));
const DEPLOY_BLOCK = 10;
const TICK_MS = 6_000;
const abi = new ethers.Interface(loadAbi('ContextGraphStorage'));

beforeEach(() => { vi.useFakeTimers({ toFake: ['Date', 'performance'] }); });
afterEach(() => { vi.useRealTimers(); });

function open() {
  const chain = { head: 5_000, fork: 0, anchorChecks: 0, nameHeads: 0, failNext: false, hold: undefined as Promise<void> | undefined };
  const hash = (block: number): string => `0x${chain.fork.toString(16)}${block.toString(16).padStart(63, '0')}`;
  const logs: { blockNumber: number; topics: string[]; data: string }[] = [];
  const emit = (blockNumber: number, name: string, args: unknown[]) => {
    logs.push({ blockNumber, ...abi.encodeEventLog(name, args) });
  };
  emit(20, 'ContextGraphCreated', [7n, OWNER, NAME, [OWNER, MEMBER], `0x${'44'.repeat(32)}`, 1, 0, OWNER, 7n]);
  const provider = {
    getBlock: async (tag: number | 'latest') => {
      const consumer = rpcUsageConsumerContext.getStore();
      if (consumer === 'authorityProjection.absentNameHead') chain.nameHeads += 1;
      if (consumer === 'authorityProjection.validateAnchor') {
        chain.anchorChecks += 1;
        const fails = chain.failNext;
        chain.failNext = false;
        await chain.hold;
        if (fails) throw new Error('endpoint failed');
      }
      const number = tag === 'latest' ? chain.head : tag;
      return { number, hash: hash(number), timestamp: Math.floor(Date.now() / 1_000) };
    },
    getLogs: async ({ fromBlock, toBlock }: { fromBlock: number; toBlock: number }) => logs
      .filter(({ blockNumber }) => blockNumber >= fromBlock && blockNumber <= toBlock)
      .map((log, index) => ({ ...log, blockHash: hash(log.blockNumber), transactionHash: hash(0xaa), address: STORAGE, index })),
    getNetwork: async () => ({ chainId: 31337n }),
  } as unknown as JsonRpcProvider;
  const reader = createEvmContextGraphAuthorityIndexRevisionReaderV1({
    index: new ContextGraphAuthorityIndex(new MemoryAuthorityIndexStore(), undefined, { tickMs: TICK_MS }),
    deploymentId: 'evm:31337:0xhub',
    initialize: async () => undefined,
    requireContextGraphStorage: () => new ethers.Contract(STORAGE, abi, provider),
    readTipProvider: (_label, read) => read(provider),
    resolveContractDeployBlock: async () => ({ blockNumber: DEPLOY_BLOCK, pinned: true }),
    pageSize: () => 10_000,
    finalityConfirmations: () => 1,
  });
  reader.snapshots.open();
  const members = async (options: ContextGraphAuthorityReadOptions = { freshness: 'bounded' }) => (
    (await reader.resolveFinalizedContextGraphAuthoritySnapshotsByNameHashes!([NAME], options)).get(NAME)!.participantAgents
      .map((address) => ethers.getAddress(address)));
  return { chain, reader, members, emit };
}

const pass = (ms: number) => { vi.advanceTimersByTime(ms); };

describe('the check of the block a kept projection is anchored at', () => {
  it('is one request for the bounded reads of a second, side by side and in turn', async () => {
    const { chain, reader, members } = open();
    await members();
    expect(chain.anchorChecks).toBe(0);

    await Promise.all(Array.from({ length: 10 }, () => members()));
    for (let read = 0; read < 9; read += 1) { pass(100); await members(); }
    await reader.peekContextGraphLiveAuthority(7n);
    expect(chain.anchorChecks).toBe(1);

    pass(SHARED_AUTHORITY_ANCHOR_CHECK_MS - 900);
    await members();
    expect(chain.anchorChecks).toBe(2);
  });

  it('is made by every read that does not say bounded', async () => {
    const { chain, members } = open();
    await members();
    for (let read = 0; read < 5; read += 1) await members({});
    expect(chain.anchorChecks).toBe(5);
    await members();
    expect(chain.anchorChecks, 'a bounded read does not count on the others').toBe(6);
  });

  it('does not answer for a read that asks whether a name is still free', async () => {
    const { chain, reader } = open();
    const isFree = async (options: ContextGraphAuthorityReadOptions) => (
      await reader.resolveFinalizedContextGraphAuthoritySnapshotsByNameHashes!([UNREGISTERED], options)).size === 0;
    await isFree({ freshness: 'bounded' });
    await isFree({ freshness: 'bounded' });
    const checks = chain.anchorChecks;
    for (let read = 1; read <= 3; read += 1) {
      expect(await isFree({})).toBe(true);
      expect(chain.nameHeads).toBe(read);
      expect(chain.anchorChecks).toBe(checks + read);
    }
  });

  it('keeps neither a failed check nor another block hash', async () => {
    const { chain, members } = open();
    await members();
    chain.failNext = true;
    await members();
    expect(chain.anchorChecks, 'the failed check led to a new scan').toBe(1);
    await members();
    expect(chain.anchorChecks, 'the new projection is checked').toBe(2);

    pass(SHARED_AUTHORITY_ANCHOR_CHECK_MS);
    chain.fork = 1;
    await members();
    expect(chain.anchorChecks, 'the other hash led to a new scan').toBe(3);
    // The fork also reached the stored index, which is built again first.
    await members();
    await members();
    expect(chain.anchorChecks, 'the projection of the fork is checked').toBe(4);
  });

  it('goes on for the reads that wait when the one that asked leaves', async () => {
    const { chain, members } = open();
    await members();
    let release!: () => void;
    chain.hold = new Promise((resolve) => { release = resolve; });
    const leaving = new AbortController();
    const first = members({ freshness: 'bounded', signal: leaving.signal });
    await vi.waitFor(() => { expect(chain.anchorChecks).toBe(1); });
    const second = members();
    leaving.abort(new Error('left'));
    await expect(first).rejects.toThrow('left');
    release();
    await expect(second).resolves.toEqual([OWNER, MEMBER]);
  });

  it('does not make a foreground read wait for a check of the background', async () => {
    const { chain, members } = open();
    await members();
    let release!: () => void;
    chain.hold = new Promise((resolve) => { release = resolve; });
    const background = withRpcRequestContext({ requestClass: 'background' }, () => members());
    await vi.waitFor(() => { expect(chain.anchorChecks).toBe(1); });
    chain.hold = undefined;
    const foreground = (admissionPriority?: 'authority') => (
      withRpcRequestContext({ requestClass: 'foreground', admissionPriority }, () => members()));
    const first = await Promise.race([
      foreground('authority'), new Promise((resolve) => { setTimeout(() => resolve('it waits'), 1_000); }),
    ]);
    expect(first).toEqual([OWNER, MEMBER]);
    expect(chain.anchorChecks).toBe(2);
    // What it learned counts for everybody, as before.
    await foreground();
    expect(chain.anchorChecks).toBe(2);
    release();
    await background;
  });

  it('leaves the moment in which a removed member is noticed where it was', async () => {
    /** After how long a read every 100 ms first sees the list without the member. */
    const noticedAfter = async (options: ContextGraphAuthorityReadOptions, readBefore: number) => {
      const { chain, members, emit } = open();
      expect(await members(options)).toEqual([OWNER, MEMBER]);
      for (let ms = 0; ms < readBefore; ms += 100) { pass(100); await members(options); }
      chain.head += 1;
      emit(chain.head, 'AgentParticipantRemoved', [7n, MEMBER]);
      for (let ms = 0; ms <= 2 * TICK_MS; ms += 100) {
        if (!(await members(options)).includes(MEMBER)) return { ms, anchorChecks: chain.anchorChecks };
        pass(100);
      }
      throw new Error('never noticed');
    };
    for (const readBefore of [0, 700, 3_000, 5_900]) {
      const shared = await noticedAfter({ freshness: 'bounded' }, readBefore);
      const own = await noticedAfter({}, readBefore);
      expect(shared.ms).toBe(own.ms);
      expect(shared.ms).toBe(TICK_MS - readBefore);
      expect(shared.anchorChecks).toBeLessThanOrEqual(TICK_MS / SHARED_AUTHORITY_ANCHOR_CHECK_MS);
      expect(own.anchorChecks).toBeGreaterThan(50);
    }
  });
});
