// SPDX-License-Identifier: Apache-2.0
import { ethers, type JsonRpcProvider } from 'ethers';
import { describe, expect, it, vi } from 'vitest';
import { ChainEventDecoderRegistry } from '../src/chain-index/chain-event-decoders.js';
import { chainIndexAuthorityAnchorHolds, resolveChainIndexAuthorityAnchor } from '../src/chain-index/chain-index-anchor.js';
import { createChainIndexAuthorityPageSource } from '../src/chain-index/chain-index-authority-page.js';
import type { ChainEventLogRow } from '../src/chain-index/chain-event-log.js';
import type { ChainEventLogAuthoritySource } from '../src/chain-event-log-binding.js';
import {
  CONTEXT_GRAPH_AUTHORITY_INDEX_HEAD_TIMESTAMP_TOLERANCE_MS,
  resolveContextGraphAuthorityIndexStaleMs,
  resolveContextGraphAuthorityIndexTickMs,
} from '../src/context-graph-authority-index-projection.js';
import { ContextGraphAuthorityIndex } from '../src/context-graph-authority-index.js';
import { createEvmContextGraphAuthorityIndexRevisionReaderV1 } from '../src/evm-context-graph-authority-index-reader.js';
import { loadAbi } from '../src/evm-adapter-abi.js';
import { MemoryChainEventLogStore } from './helpers/chain-event-log.js';
import { MemoryAuthorityIndexStore } from './helpers/context-graph-authority-index.js';

const STORAGE = `0x${'cd'.repeat(20)}`;
const DEPLOYMENT = 'evm:31337:0xhub';
const SCOPE = `${DEPLOYMENT}:${STORAGE}`;
const FIRST_BLOCK = 10;
const OWNER = `0x${'11'.repeat(20)}`;
const MEMBER = `0x${'22'.repeat(20)}`;
const NEW_MEMBER = `0x${'33'.repeat(20)}`;
const PUBLIC_GRAPH = 7n;
const PRIVATE_GRAPH = 8n;
const abi = new ethers.Interface(loadAbi('ContextGraphStorage'));
const nameHash = (id: bigint) => ethers.keccak256(ethers.toUtf8Bytes(`graph-${id}`));
const hash = (number: number) => `0x${number.toString(16).padStart(64, '0')}`;

function row(blockNumber: number, event: string, args: readonly unknown[]): ChainEventLogRow {
  const encoded = abi.encodeEventLog(abi.getEvent(event)!, args);
  return {
    blockNumber, blockHash: hash(blockNumber), logIndex: 0, transactionHash: hash(blockNumber + 5_000),
    address: STORAGE, topics: [...encoded.topics], data: encoded.data, settled: true,
  };
}
const created = (blockNumber: number, id: bigint, accessPolicy: 0 | 1) => row(blockNumber, 'ContextGraphCreated', [
  id, OWNER, nameHash(id), [OWNER, MEMBER], hash(68), accessPolicy, 0, `0x${'66'.repeat(20)}`, 7n,
]);

/** The real reader over a log whose ticks the test makes, and a chain that only knows its network. */
function fixture(options: { tickMs?: number; coveredFromBlock?: number; confirmations?: number } = {}) {
  let now = Date.now();
  let head = 105;
  const tickMs = resolveContextGraphAuthorityIndexTickMs(options.tickMs);
  const store = new MemoryChainEventLogStore();
  const state = (coveredFromBlock = FIRST_BLOCK) => ({
    cursor: {
      lineage: hash(1), deploymentBlockNumber: FIRST_BLOCK, settledBlockNumber: head - 50, settledBlockHash: hash(head - 50),
      head: { number: head, hash: hash(head), timestampSeconds: Math.floor(now / 1000), fetchedAtMs: now },
      topicSetVersion: 'v1',
    },
    coverage: [{ family: 'context-graph-authority', address: STORAGE, coveredFromBlock, coveredThroughBlock: head, floorBlock: FIRST_BLOCK }],
  });
  const seeded = state();
  store.seed(SCOPE, { ...seeded, cursor: { ...seeded.cursor, revision: 1 } }, [
    created(20, PUBLIC_GRAPH, 0), created(21, PRIVATE_GRAPH, 1),
  ]);
  const limits = () => ({
    nowMs: now, maxHeadAgeMs: resolveContextGraphAuthorityIndexStaleMs(tickMs),
    headTimestampToleranceMs: CONTEXT_GRAPH_AUTHORITY_INDEX_HEAD_TIMESTAMP_TOLERANCE_MS,
  });
  const readBlockHash = vi.fn(async (_blockNumber: number): Promise<string | null> => null);
  const source: ChainEventLogAuthoritySource = {
    contractAddress: STORAGE,
    pageSource: { ...createChainIndexAuthorityPageSource({
      scope: SCOPE, store, contractAddress: STORAGE, readBlockHash,
      registry: new ChainEventDecoderRegistry().registerContextGraphAuthority(STORAGE, abi),
    }) },
    resolveAnchor: async (input) => resolveChainIndexAuthorityAnchor({ ...input, ...limits(), state: await store.load(SCOPE), contractAddress: STORAGE }),
    anchorHolds: (anchor) => chainIndexAuthorityAnchorHolds(() => store.load(SCOPE), anchor, limits()),
  };
  let currentSource: ChainEventLogAuthoritySource | undefined = source;
  const chainRequest = vi.fn(async (method: string) => {
    if (method === 'network') return { chainId: 31337n };
    throw new Error('unexpected chain request');
  });
  const provider = {
    getBlock: () => chainRequest('block'), getLogs: () => chainRequest('logs'), getNetwork: () => chainRequest('network'),
  } as unknown as JsonRpcProvider;
  const index = new ContextGraphAuthorityIndex(new MemoryAuthorityIndexStore(), undefined, { tickMs, now: () => now });
  const initialize = vi.fn(async () => undefined);
  let storage = new ethers.Contract(STORAGE, abi);
  const reader = createEvmContextGraphAuthorityIndexRevisionReaderV1({
    index, deploymentId: DEPLOYMENT, initialize,
    requireContextGraphStorage: () => storage,
    readTipProvider: async (_label, read) => read(provider),
    resolveContractDeployBlock: async () => ({ blockNumber: FIRST_BLOCK, pinned: true }),
    pageSize: () => 2_000, finalityConfirmations: () => options.confirmations ?? 1, chainEventLogAuthority: () => currentSource,
  });
  reader.snapshots.open();
  return {
    reader, index, store, source, chainRequest, initialize, readBlockHash,
    pass: (ms: number) => { now += ms; },
    /** One pass of the index, `blocks` further on, with what it found. */
    tick: async (rows: readonly ChainEventLogRow[] = [], extra: { suspectedForkBlockNumber?: number; coveredFromBlock?: number } = {}) => {
      head += 10;
      const { coveredFromBlock, ...commit } = extra;
      const revision = (await store.load(SCOPE))!.cursor.revision;
      await store.commit(SCOPE, revision, { ...state(coveredFromBlock), ...commit, rows: [...rows], replacedRange: { fromBlockNumber: head - 9, throughBlockNumber: head } });
      return head;
    },
    nextBlock: () => head + 1,
    replaceSource: (next: ChainEventLogAuthoritySource | undefined) => { currentSource = next; },
    replaceStorage: (address: string) => { storage = new ethers.Contract(address, abi); },
    /** What any finalized reader of the node does, for example when a share arrives. */
    finalizedRead: () => reader.resolveFinalizedContextGraphAuthoritySnapshotsByNameHashes!([nameHash(PUBLIC_GRAPH), nameHash(PRIVATE_GRAPH)]),
    retained: (id: bigint) => reader.peekFinalizedContextGraphAuthoritySnapshotsByNameHashes!([nameHash(id)]),
    fromLog: (id: bigint) => reader.readContextGraphReadAuthorityFromEventLog!(id),
  };
}

async function warm(options?: Parameters<typeof fixture>[0]) {
  const f = fixture(options);
  await f.finalizedRead();
  f.chainRequest.mockClear();
  f.initialize.mockClear();
  return f;
}

describe('who may read a graph, from the event log', () => {
  it.each([6_000, 9_000, 12_000, 17_000, 18_000])('answers %i ms after the last head read without a chain request, when the retained copy no longer does', async (age) => {
    const f = await warm();
    f.pass(age);
    expect(await f.retained(PUBLIC_GRAPH)).toBeUndefined();
    expect(await f.retained(PRIVATE_GRAPH)).toBeUndefined();
    expect(await f.fromLog(PUBLIC_GRAPH)).toEqual({
      contextGraphId: '7', nameHash: nameHash(PUBLIC_GRAPH), active: true, accessPolicy: 0, participantAgents: [OWNER, MEMBER],
    });
    expect(await f.fromLog(PRIVATE_GRAPH)).toEqual({
      contextGraphId: '8', nameHash: nameHash(PRIVATE_GRAPH), active: true, accessPolicy: 1, participantAgents: [OWNER, MEMBER],
    });
    expect(f.chainRequest).not.toHaveBeenCalled();
    expect(f.readBlockHash).not.toHaveBeenCalled();
    expect(f.initialize).not.toHaveBeenCalled();
  });

  it('answers right after the index has moved on, too', async () => {
    const f = await warm();
    f.pass(12_000);
    await f.tick();
    expect(await f.retained(PUBLIC_GRAPH)).toBeUndefined();
    f.pass(17_000);
    expect(await f.fromLog(PUBLIC_GRAPH)).toMatchObject({ contextGraphId: '7' });
    expect(f.chainRequest).not.toHaveBeenCalled();
    expect(f.readBlockHash).not.toHaveBeenCalled();
  });

  it('leaves the answer to the chain when the last head read is more than 18 s old', async () => {
    const f = await warm();
    f.pass(18_001);
    expect(await f.fromLog(PUBLIC_GRAPH)).toBeUndefined();
    expect(await f.fromLog(PRIVATE_GRAPH)).toBeUndefined();
  });

  it('stops naming a removed member with the pass that sees the removal, and never names it again', async () => {
    const f = await warm();
    f.pass(9_000);
    expect((await f.fromLog(PRIVATE_GRAPH))?.participantAgents).toContain(MEMBER);
    // Removed on chain right after the head read: the old rows answer for 18 s and not longer.
    f.pass(9_001);
    expect(await f.fromLog(PRIVATE_GRAPH)).toBeUndefined();
    await f.tick([row(f.nextBlock(), 'AgentParticipantRemoved', [PRIVATE_GRAPH, MEMBER])]);
    for (const wait of [0, 9_000, 8_999, 1, 1, 60_000]) {
      f.pass(wait);
      expect((await f.fromLog(PRIVATE_GRAPH))?.participantAgents ?? []).not.toContain(MEMBER);
    }
    expect(await f.fromLog(PRIVATE_GRAPH)).toBeUndefined();
  });

  it('names an added member with the pass that sees the change', async () => {
    const f = await warm();
    await f.tick([row(f.nextBlock(), 'AgentParticipantAdded', [PRIVATE_GRAPH, NEW_MEMBER])]);
    expect((await f.fromLog(PRIVATE_GRAPH))?.participantAgents).toEqual([OWNER, MEMBER, NEW_MEMBER]);
  });

  it('shows a graph that was switched off', async () => {
    const f = await warm();
    await f.tick([row(f.nextBlock(), 'ContextGraphDeactivated', [PUBLIC_GRAPH])]);
    expect(await f.fromLog(PUBLIC_GRAPH)).toMatchObject({ active: false });
  });

  it('says the same as the whole index after every kind of change, a new owner included', async () => {
    const f = await warm();
    f.pass(6_000);
    const at = f.nextBlock();
    await f.tick([
      row(at, 'Transfer', [OWNER, NEW_MEMBER, PRIVATE_GRAPH]),
      row(at + 1, 'PublishAuthorityUpdated', [PRIVATE_GRAPH, NEW_MEMBER, 0n]),
      row(at + 2, 'AgentParticipantAdded', [PRIVATE_GRAPH, NEW_MEMBER]),
      row(at + 3, 'AgentParticipantRemoved', [PRIVATE_GRAPH, MEMBER]),
      row(at + 4, 'PublishPolicyUpdated', [PRIVATE_GRAPH, 1, ethers.ZeroAddress, 0n]),
    ]);
    // The whole index asks the chain for the block it had stopped at. The read of one graph doesn't.
    f.readBlockHash.mockImplementation(async (blockNumber) => hash(blockNumber));
    const whole = (await f.finalizedRead()).get(nameHash(PRIVATE_GRAPH))!;
    expect(whole.owner).toBe(NEW_MEMBER);
    const { contextGraphId, active, accessPolicy, participantAgents } = whole;
    expect(await f.fromLog(PRIVATE_GRAPH)).toEqual({ contextGraphId, nameHash: whole.nameHash, active, accessPolicy, participantAgents });
  });

  it.each([
    ['a suspected fork', { suspectedForkBlockNumber: 60 }],
    ['a log that starts after the contract', { coveredFromBlock: FIRST_BLOCK + 1 }],
    ['a log that starts after the graph', { coveredFromBlock: 50 }],
  ] as const)('has no answer with %s', async (_name, extra) => {
    const f = await warm();
    await f.tick([], extra);
    expect(await f.fromLog(PUBLIC_GRAPH)).toBeUndefined();
    expect(await f.fromLog(PRIVATE_GRAPH)).toBeUndefined();
  });

  it('has no answer with a gap below the head', async () => {
    const f = await warm();
    const held = (await f.store.load(SCOPE))!;
    f.store.seed(SCOPE, { ...held, coverage: held.coverage.map((entry) => ({ ...entry, coveredThroughBlock: 104 })) }, f.store.rows(SCOPE));
    expect(await f.fromLog(PUBLIC_GRAPH)).toBeUndefined();
  });

  it('has no answer when the log is written during the read', async () => {
    const f = await warm();
    const read = f.source.pageSource.readContextGraphEvents;
    Object.assign(f.source.pageSource, { readContextGraphEvents: async (...input: Parameters<typeof read>) => {
      const events = await read(...input);
      await f.tick([row(f.nextBlock(), 'AgentParticipantRemoved', [PRIVATE_GRAPH, MEMBER])]);
      return events;
    } });
    expect(await f.fromLog(PRIVATE_GRAPH)).toBeUndefined();
  });

  it('has no answer from rows older than this node\'s own change, until the index has looked again', async () => {
    const f = await warm();
    f.pass(1_000);
    f.index.dropProjections();
    expect(await f.fromLog(PRIVATE_GRAPH)).toBeUndefined();
    f.pass(1_000);
    await f.tick([row(f.nextBlock(), 'AgentParticipantRemoved', [PRIVATE_GRAPH, MEMBER])]);
    expect((await f.fromLog(PRIVATE_GRAPH))?.participantAgents).toEqual([OWNER]);
  });

  it('has no answer when this node changes a graph during the read', async () => {
    const f = await warm();
    const holds = f.source.anchorHolds;
    Object.assign(f.source, { anchorHolds: async (...input: Parameters<typeof holds>) => {
      const held = await holds(...input);
      f.pass(1);
      f.index.dropProjections();
      return held;
    } });
    expect(await f.fromLog(PRIVATE_GRAPH)).toBeUndefined();
  });

  it('has no answer when the operator waits for more confirmations, because the log then answers for an older block', async () => {
    const f = await warm({ confirmations: 51 });
    expect((await f.source.resolveAnchor({ deploymentBlockNumber: FIRST_BLOCK, finalityConfirmations: 51 })).anchor?.finalized.number).toBe(55);
    expect(await f.fromLog(PUBLIC_GRAPH)).toBeUndefined();
  });

  it('does not follow an operator\'s slower index beyond 18 s', async () => {
    const slower = await warm({ tickMs: 6_001 });
    expect(await slower.finalizedRead()).toBeDefined();
    expect(await slower.fromLog(PUBLIC_GRAPH)).toBeUndefined();
    const faster = await warm({ tickMs: 2_000 });
    expect(await faster.fromLog(PUBLIC_GRAPH)).toBeDefined();
    faster.pass(15_001);
    expect(await faster.fromLog(PUBLIC_GRAPH)).toBeUndefined();
  });

  it('has no answer before the first finalized read, for an unknown graph, or without the log of this contract', async () => {
    const cold = fixture();
    expect(await cold.fromLog(PUBLIC_GRAPH)).toBeUndefined();
    expect(cold.chainRequest).not.toHaveBeenCalled();
    expect(cold.initialize).not.toHaveBeenCalled();
    const f = await warm();
    expect(await f.fromLog(99n)).toBeUndefined();
    f.replaceSource({ ...f.source, contractAddress: `0x${'ab'.repeat(20)}` });
    expect(await f.fromLog(PUBLIC_GRAPH)).toBeUndefined();
    f.replaceSource(undefined);
    expect(await f.fromLog(PUBLIC_GRAPH)).toBeUndefined();
    f.replaceSource(f.source);
    expect(await f.fromLog(PUBLIC_GRAPH)).toBeDefined();
    f.replaceStorage(`0x${'ab'.repeat(20)}`);
    expect(await f.fromLog(PUBLIC_GRAPH)).toBeUndefined();
  });

  it('works a graph out once for each position of the log, and checks the age all the same', async () => {
    const f = await warm();
    const read = vi.fn(f.source.pageSource.readContextGraphEvents);
    Object.assign(f.source.pageSource, { readContextGraphEvents: read });
    const first = await f.fromLog(PRIVATE_GRAPH);
    f.pass(17_000);
    expect(await f.fromLog(PRIVATE_GRAPH)).toBe(first);
    expect(await f.fromLog(PUBLIC_GRAPH)).toMatchObject({ contextGraphId: '7' });
    expect(read).toHaveBeenCalledTimes(2);
    f.pass(1_001);
    expect(await f.fromLog(PRIVATE_GRAPH)).toBeUndefined();
    await f.tick([row(f.nextBlock(), 'AgentParticipantRemoved', [PRIVATE_GRAPH, MEMBER])]);
    expect((await f.fromLog(PRIVATE_GRAPH))?.participantAgents).toEqual([OWNER]);
    expect(read).toHaveBeenCalledTimes(3);
    await f.tick([], { suspectedForkBlockNumber: 60 });
    expect(await f.fromLog(PRIVATE_GRAPH)).toBeUndefined();
  });

  it('keeps the answers of 256 graphs at most', async () => {
    const f = await warm();
    const at = f.nextBlock();
    await f.tick(Array.from({ length: 257 }, (_, index) => ({ ...created(at, 100n + BigInt(index), 0), logIndex: index })));
    const read = vi.fn(f.source.pageSource.readContextGraphEvents);
    Object.assign(f.source.pageSource, { readContextGraphEvents: read });
    for (let index = 0; index < 257; index += 1) expect(await f.fromLog(100n + BigInt(index))).toBeDefined();
    await f.fromLog(356n);
    expect(read).toHaveBeenCalledTimes(257);
    await f.fromLog(100n);
    expect(read).toHaveBeenCalledTimes(258);
  });

  it('honors a cancelled caller and a closed reader', async () => {
    const f = await warm();
    const signal = AbortSignal.abort(new Error('caller cancelled'));
    await expect(f.reader.readContextGraphReadAuthorityFromEventLog!(PUBLIC_GRAPH, { signal })).rejects.toThrow('caller cancelled');
    const late = new AbortController();
    const holds = f.source.anchorHolds;
    Object.assign(f.source, { anchorHolds: async (...input: Parameters<typeof holds>) => {
      late.abort(new Error('left during the read'));
      return holds(...input);
    } });
    await expect(f.reader.readContextGraphReadAuthorityFromEventLog!(PUBLIC_GRAPH, { signal: late.signal })).rejects.toThrow('left during the read');
    await f.reader.snapshots.close();
    await expect(f.fromLog(PUBLIC_GRAPH)).rejects.toMatchObject({ name: 'AbortError' });
  });
});
