// SPDX-License-Identifier: Apache-2.0

/**
 * What it costs to check a graph's held copies against the chain, and that
 * checks whose views share a request decide what separate reads decide.
 *
 * The real confirmer, recovery authority and EVM adapter over a local JSON-RPC
 * server. The server owns the chain's state and logs every view it answers, so
 * a copy that was skipped or answered from memory would show. No hardhat.
 */

import { Contract, ethers } from 'ethers';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  EVMChainAdapter,
  RpcRequestGovernor,
  RpcRequestGovernorQueueFullError,
  type ChainEventLogBinding,
  type EVMAdapterConfig,
} from '@origintrail-official/dkg-chain';
import { createRecoveryAuthority } from '../src/durable-recovery-authority.js';
import type { GraphScopedDescriptor } from '../src/sync/durable-integrity.js';
import {
  HeldGenerationNotCurrentError,
  currentHeldGraphScopedAssetsConfirmer,
} from '../src/sync/requester/durable-data-holdings.js';
import { loadAbi } from '../../chain/src/evm-adapter-abi.js';
import { MULTICALL3_ADDRESS } from '../../chain/src/evm-multicall-wire.js';
import { MULTICALL3_RUNTIME_CODE } from '../../chain/test/fixtures/multicall3-runtime-code.js';
import {
  CHAIN_ID_HEX,
  createLoopbackJsonRpcTestHarness,
  sendJsonRpcError,
  sendJsonRpcResult,
} from '../../chain/test/loopback-rpc-harness.js';

const CONTEXT_GRAPH = 'held-copies';
const ON_CHAIN_GRAPH = 42n;
const AUTHOR = 0xefn;
const KAS = `0x${'a1'.repeat(20)}`;
const CG_STORAGE = `0x${'c9'.repeat(20)}`;
const DEPLOYER_PK = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';

const kas = new ethers.Interface(loadAbi('DKGKnowledgeAssets'));
const cgStorage = new ethers.Interface(loadAbi('ContextGraphStorage'));
const multicall3 = new ethers.Interface([
  'function aggregate3((address target, bool allowFailure, bytes callData)[] calls) payable returns ((bool success, bytes returnData)[] returnData)',
]);

const kaIdOf = (index: number) => (AUTHOR << 96n) | BigInt(index);
const rootHexOf = (index: number) => index.toString(16).padStart(64, '0');
const copyOf = (index: number): GraphScopedDescriptor => ({
  ual: `did:dkg:evm:31337/0x${AUTHOR.toString(16).padStart(40, '0')}/${index}`,
  contextGraphId: CONTEXT_GRAPH,
  assertionVersion: '3',
  contentScopeVersion: '2',
  claimedRootHex: rootHexOf(index),
  assertionGraph: `urn:assertion:${index}`,
  publicTripleCount: 1,
  privateTripleCount: 0,
  metadataDigestHex: '00'.repeat(32),
});

interface OnChainAsset { root: string; versions: bigint; graph: bigint }

const rpc = createLoopbackJsonRpcTestHarness();
const adapters: EVMChainAdapter[] = [];

afterEach(async () => {
  delete process.env.DKG_DISABLE_RPC_READ_BATCHING;
  for (const adapter of adapters.splice(0)) adapter.destroy();
  await rpc.stopAll();
});

/** A node that holds copies 1 to `count` of one graph, and the chain it checks them against. */
async function nodeHolding(count: number, options: { readonly multicall3?: boolean } = {}) {
  const chain = new Map<bigint, OnChainAsset>();
  for (let index = 1; index <= count; index += 1) {
    chain.set(kaIdOf(index), { root: `0x${rootHexOf(index)}`, versions: 3n, graph: ON_CHAIN_GRAPH });
  }
  /** The views each contract request carried, in order: one name for a read on its own, more for a group. */
  const requests: string[][] = [];
  /** Views that fail only as part of a group, as one that runs out of its gas would. */
  const failsInGroup = new Set<string>();
  let codeReads = 0;
  let inFlight = 0;
  let mostInFlight = 0;
  let groupError: string | undefined;
  let beforeAnswer: (request: readonly string[]) => Promise<void> = async () => undefined;

  const viewOf = (target: string, callData: string) => {
    const contract = target.toLowerCase() === KAS ? kas : cgStorage;
    const fragment = contract.getFunction(callData.slice(0, 10))!;
    const kaId = contract.decodeFunctionData(fragment, callData)[0] as bigint;
    const asset = chain.get(kaId);
    const values: Record<string, readonly unknown[]> = asset === undefined ? {} : {
      getLatestMerkleRoot: [asset.root],
      getKnowledgeAssetUpdateContext: [asset.versions, 1n, 4_096n, 12n, 500n, false, 17],
      kaToContextGraph: [asset.graph],
    };
    const value = values[fragment.name];
    return {
      name: `${fragment.name}:${kaId & 0xffffn}`,
      // Absent for an asset the chain doesn't know: the view reverts.
      returnData: value === undefined ? undefined : contract.encodeFunctionResult(fragment, value),
    };
  };

  const server = await rpc.start(async (call, response) => {
    if (call.method === 'eth_chainId') return sendJsonRpcResult(response, call, CHAIN_ID_HEX);
    if (call.method === 'eth_getCode') {
      codeReads += 1;
      return sendJsonRpcResult(response, call, options.multicall3 === false ? '0x' : MULTICALL3_RUNTIME_CODE);
    }
    if (call.method !== 'eth_call') throw new Error(`unexpected ${call.method}`);
    const { to, data } = call.params[0] as { to: string; data: string };
    const grouped = to.toLowerCase() === MULTICALL3_ADDRESS.toLowerCase();
    const views = grouped
      ? (multicall3.decodeFunctionData('aggregate3', data)[0] as Array<{ target: string; callData: string }>)
        .map(({ target, callData }) => viewOf(target, callData))
      : [viewOf(to, data)];
    const names = views.map(({ name }) => name);
    requests.push(names);
    inFlight += 1;
    mostInFlight = Math.max(mostInFlight, inFlight);
    try {
      await beforeAnswer(names);
    } finally {
      inFlight -= 1;
    }
    if (!grouped) {
      const { returnData } = views[0]!;
      return returnData === undefined
        ? sendJsonRpcError(response, call, 3, 'execution reverted', '0x')
        : sendJsonRpcResult(response, call, returnData);
    }
    if (groupError !== undefined) return sendJsonRpcError(response, call, -32_000, groupError);
    sendJsonRpcResult(response, call, multicall3.encodeFunctionResult('aggregate3', [
      views.map(({ name, returnData }) => (returnData === undefined || failsInGroup.has(name)
        ? { success: false, returnData: '0x' } : { success: true, returnData })),
    ]));
  });

  const governor = new RpcRequestGovernor({ maxRequestsPerSecond: 10_000, burstRequests: 10_000, startupJitterMs: 0 });
  const adapter = new EVMChainAdapter({
    rpcUrl: server.url,
    privateKey: DEPLOYER_PK,
    hubAddress: '0x0000000000000000000000000000000000000001',
    chainId: 'evm:31337',
    allowNoAdminSigner: true,
    rpcRequestAdmission: governor,
  } as EVMAdapterConfig);
  adapters.push(adapter);
  // The Hub is not part of these tests: the two storage contracts are given.
  const internals = adapter as unknown as {
    init(): Promise<void>;
    contracts: { knowledgeAssetStorage?: Contract; contextGraphStorage?: Contract };
  };
  internals.init = async () => undefined;
  internals.contracts.knowledgeAssetStorage = new Contract(KAS, kas);
  internals.contracts.contextGraphStorage = new Contract(CG_STORAGE, cgStorage);

  const authority = createRecoveryAuthority({
    chain: adapter,
    verifyContextGraphBinding: async (id, onChainId) => id === CONTEXT_GRAPH && onChainId === ON_CHAIN_GRAPH.toString(),
    resolveAuthority: async () => { throw new Error('not read'); },
    warn: () => undefined,
  });
  const copies = Array.from({ length: count }, (_unused, index) => copyOf(index + 1));
  /** One terminal check of every held copy, as a round that finds everything held runs it. */
  const confirm = (round: { signal?: AbortSignal; budgetMs?: number } = {}) => currentHeldGraphScopedAssetsConfirmer({
    binding: () => ({ onChainId: ON_CHAIN_GRAPH.toString(), generation: 0 }),
    authenticateHeld: authority.authenticateHeld!.bind(authority),
    budget: { createGraphScopedAuthenticationDeadline: () => Date.now() + (round.budgetMs ?? 30_000) },
  })({ contextGraphId: CONTEXT_GRAPH, descriptors: copies, signal: round.signal }, new Set(copies.map(({ ual }) => ual)));

  const node = {
    chain, adapter, governor, requests, failsInGroup, confirm,
    codeReads: () => codeReads,
    mostInFlight: () => mostInFlight,
    failGroupsWith: (message: string | undefined) => { groupError = message; },
    onRequest: (fn: (request: readonly string[]) => Promise<void>) => { beforeAnswer = fn; },
    groups: () => requests.filter((views) => views.length > 1),
    alone: () => requests.filter((views) => views.length === 1).map(([view]) => view!),
    /** The views asked for since the last call, sorted. */
    takeViews: () => requests.splice(0).flat().sort(),
  };
  return node;
}

/** The same, once its adapter knows that the chain has Multicall3. */
async function checkedNodeHolding(count: number) {
  const node = await nodeHolding(count);
  await vi.waitFor(async () => {
    node.requests.length = 0;
    await node.confirm();
    expect(node.alone()).toEqual([]);
  }, { timeout: 10_000 });
  node.requests.length = 0;
  node.governor.drainWindow();
  node.adapter.drainRpcUsage();
  return node;
}

const viewsOf = (index: number) => [
  `getKnowledgeAssetUpdateContext:${index}`, `getLatestMerkleRoot:${index}`, `kaToContextGraph:${index}`,
];
const viewsOfAll = (count: number) =>
  Array.from({ length: count }, (_unused, index) => viewsOf(index + 1)).flat().sort();
/** What a round learns from its check: nothing wrong, or which copy failed and why. */
const verdict = (check: Promise<void>) => check.then(
  () => 'current',
  (error: Error) => ({ superseded: error instanceof HeldGenerationNotCurrentError, message: error.message }),
);

describe('checking held copies against the chain in groups', () => {
  it('takes one foreground request for 8 copies, where each of their views took one', async () => {
    const node = await checkedNodeHolding(64);

    process.env.DKG_DISABLE_RPC_READ_BATCHING = '1';
    await node.confirm();
    expect(node.alone()).toHaveLength(192);
    expect(node.requests).toHaveLength(192);
    expect(node.takeViews()).toEqual(viewsOfAll(64));
    node.governor.drainWindow();
    node.adapter.drainRpcUsage();

    delete process.env.DKG_DISABLE_RPC_READ_BATCHING;
    await node.confirm();
    expect(node.requests.map((views) => views.length)).toEqual(Array.from({ length: 8 }, () => 24));
    // The same views of the same copies: none skipped, none asked for twice.
    expect(node.takeViews()).toEqual(viewsOfAll(64));
    // Admitted and counted as what it is: 8 foreground requests under the label every group has.
    expect(node.governor.drainWindow()).toMatchObject({ foregroundAdmitted: 8, backgroundAdmitted: 0 });
    expect(node.adapter.drainRpcUsage().attributions)
      .toEqual([{ method: 'eth_call', consumer: 'multicall3.aggregate3', count: 8 }]);
  });

  it('leaves out only the graph bindings the node\'s own index has', async () => {
    const node = await checkedNodeHolding(16);
    node.adapter.attachChainEventLog({
      contextGraphStorageAddress: CG_STORAGE,
      knowledgeAssets: {
        readContextGraphForKa: async (kaId: bigint) => ((kaId & 1n) === 1n
          ? { kind: 'bound', contextGraphId: ON_CHAIN_GRAPH, asOfBlockNumber: 1 } : undefined),
      },
    } as unknown as ChainEventLogBinding);

    await node.confirm();

    expect(node.requests.map((views) => views.length)).toEqual([20, 20]);
    expect(node.takeViews()).toEqual(viewsOfAll(16)
      .filter((view) => !(view.startsWith('kaToContextGraph') && Number(view.split(':')[1]) % 2 === 1)));
  });

  it('asks the chain about every copy again in each terminal check', async () => {
    const node = await checkedNodeHolding(24);

    await node.confirm();
    expect(node.takeViews()).toEqual(viewsOfAll(24));
    await node.confirm();
    expect(node.takeViews()).toEqual(viewsOfAll(24));

    // An update that lands between two checks is noticed by the second.
    node.chain.get(kaIdOf(20))!.versions = 4n;
    await expect(node.confirm()).rejects.toThrow(copyOf(20).ual);
  });

  it.each([
    ['another root', (asset: OnChainAsset) => { asset.root = `0x${'ab'.repeat(32)}`; }],
    ['a newer version', (asset: OnChainAsset) => { asset.versions = 4n; }],
    ['another graph', (asset: OnChainAsset) => { asset.graph = 43n; }],
    ['no graph', (asset: OnChainAsset) => { asset.graph = 0n; }],
  ])('finds the one copy in a group for which the chain has %s', async (_name, change) => {
    const node = await checkedNodeHolding(40);
    change(node.chain.get(kaIdOf(5))!);
    process.env.DKG_DISABLE_RPC_READ_BATCHING = '1';
    const separately = await verdict(node.confirm());
    delete process.env.DKG_DISABLE_RPC_READ_BATCHING;
    node.requests.length = 0;

    const grouped = await verdict(node.confirm());

    expect(grouped).toEqual(separately);
    expect(grouped).toMatchObject({ superseded: true, message: expect.stringContaining(copyOf(5).ual) });
    // An answer is an answer: nothing is read again. Copies that had already moved on may be in a second group.
    expect(node.alone()).toEqual([]);
    expect(node.requests.length).toBeLessThanOrEqual(2);
  });

  it('reads on its own only the view that failed inside a group', async () => {
    const node = await checkedNodeHolding(16);
    node.failsInGroup.add('getLatestMerkleRoot:5');

    await expect(node.confirm()).resolves.toBeUndefined();

    expect(node.alone()).toEqual(['getLatestMerkleRoot:5']);
    // Every view was in a group once: the other 23 of that group were not asked for again.
    expect(node.groups().flat().sort()).toEqual(viewsOfAll(16));
  });

  it('reports a copy the chain cannot answer for as unavailable, not as superseded', async () => {
    const node = await checkedNodeHolding(16);
    node.chain.delete(kaIdOf(5));
    process.env.DKG_DISABLE_RPC_READ_BATCHING = '1';
    const separately = await verdict(node.confirm());
    delete process.env.DKG_DISABLE_RPC_READ_BATCHING;
    node.requests.length = 0;

    const grouped = await verdict(node.confirm());

    expect(grouped).toEqual(separately);
    expect(grouped).toMatchObject({ superseded: false, message: expect.stringContaining(copyOf(5).ual) });
    // Its neighbours in the group had their answers and are not read again. The first of its three reads to fail
    // ends the round, so the other two may still be on their way.
    await vi.waitFor(() => expect(node.alone().sort()).toEqual(viewsOf(5)), { timeout: 10_000 });
  });

  it('reads every view on its own when the grouped request fails', async () => {
    const node = await checkedNodeHolding(40);
    node.failGroupsWith('execution aborted');

    await expect(node.confirm()).resolves.toBeUndefined();

    expect(node.alone().sort()).toEqual(viewsOfAll(40));
    // Three failures in a row end the attempts to group for a minute.
    expect(node.groups()).toHaveLength(3);
  });

  it('asks again in groups when the node\'s own request limit turned one away', async () => {
    const node = await checkedNodeHolding(8);
    vi.spyOn(node.governor, 'acquireActiveRequest')
      .mockRejectedValueOnce(new RpcRequestGovernorQueueFullError(256));

    await expect(node.confirm()).resolves.toBeUndefined();

    // 24 reads on their own would have gone into the queue that was full. Each copy is asked about again
    // after a pause of its own, so the second time there is a group for each of them at most.
    expect(node.alone()).toEqual([]);
    expect(node.requests.length).toBeLessThanOrEqual(8);
    expect(node.takeViews()).toEqual(viewsOfAll(8));
  });

  it('reads as before, 8 copies at a time, on a chain without Multicall3', async () => {
    const node = await nodeHolding(40, { multicall3: false });
    node.onRequest(() => new Promise((resolve) => { setTimeout(resolve, 2); }));

    await expect(node.confirm()).resolves.toBeUndefined();
    await expect(node.confirm()).resolves.toBeUndefined();

    expect(node.groups()).toEqual([]);
    expect(node.requests).toHaveLength(2 * 3 * 40);
    expect(node.mostInFlight()).toBeLessThanOrEqual(3 * 8);
    // Looked for once, not on every read.
    expect(node.codeReads()).toBe(1);
  });

  it.each([
    ['is cancelled', { cancel: true }, 'node stopping'],
    ['runs out of time', { budgetMs: 500 }, 'within the round\'s budget'],
  ] as const)('stops at once when the round %s with a group out, and sends nothing after it', async (_name, round, message) => {
    const node = await checkedNodeHolding(40);
    const controller = new AbortController();
    let answerSecondGroup!: () => void;
    const held = new Promise<void>((resolve) => { answerSecondGroup = resolve; });
    node.onRequest(async () => { if (node.requests.length === 2) await held; });

    const check = verdict(node.confirm({
      signal: controller.signal, ...('budgetMs' in round ? { budgetMs: round.budgetMs } : {}),
    }));
    await vi.waitFor(() => expect(node.requests).toHaveLength(2), { timeout: 10_000 });
    if ('cancel' in round) controller.abort(new Error('node stopping'));
    // Settles while the second group is still unanswered.
    await expect(check).resolves.toMatchObject({ superseded: false, message: expect.stringContaining(message) });

    // A failed group has its views read on their own, but not for a round that has ended.
    node.failGroupsWith('execution aborted');
    answerSecondGroup();
    await new Promise((resolve) => { setTimeout(resolve, 100); });
    expect(node.requests).toHaveLength(2);
  });
});
