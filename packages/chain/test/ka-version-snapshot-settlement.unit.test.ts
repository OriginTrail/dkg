// SPDX-License-Identifier: Apache-2.0

/**
 * GH#3098 — a failed tuple slot must not abandon its still-live sibling HTTP
 * requests. This drives the actual snapshot, vendored ABI and canonical ethers
 * providers against loopback servers; only Hub initialization is bypassed.
 */
import type { ServerResponse } from 'node:http';
import { Contract, Interface, ZeroAddress, type JsonRpcProvider } from 'ethers';
import { describe, expect, it } from 'vitest';
import { EVMChainAdapter } from '../src/evm-adapter.js';
import { loadAbi } from '../src/evm-adapter-abi.js';
import { RPC_READ_STALL_TIMEOUT_MS } from '../src/evm-adapter-constants.js';
import { RpcRequestGovernor, RpcRequestGovernorQueueFullError } from '../src/rpc-request-governor.js';
import {
  CHAIN_ID_HEX,
  createLoopbackJsonRpcTestHarness,
  sendJsonRpcError,
  sendJsonRpcResult,
  type LoopbackJsonRpcRequest,
  type LoopbackJsonRpcTestHarness,
} from './loopback-rpc-harness.js';

const KA_ID = 7n;
const KAS_ADDRESS = `0x${'33'.repeat(20)}`;
const AUTHOR = `0x${'44'.repeat(20)}`;
const PUBLISHER = `0x${'55'.repeat(20)}`;
const FALLBACK_ROOT = `0x${'bb'.repeat(32)}`;
const BLOCK_NUMBER = 500;
const BLOCK_HASH = `0x${'66'.repeat(32)}`;
const ABI = loadAbi('DKGKnowledgeAssets');
const iface = new Interface(ABI);

function blockResult() {
  const zeroHash = `0x${'00'.repeat(32)}`;
  return {
    number: `0x${BLOCK_NUMBER.toString(16)}`, hash: BLOCK_HASH,
    parentHash: zeroHash, timestamp: '0x1', nonce: '0x0000000000000000',
    difficulty: '0x0', gasLimit: '0x1c9c380', gasUsed: '0x0', miner: ZeroAddress,
    extraData: '0x', transactions: [], baseFeePerGas: '0x1',
  };
}

function resultFor(method: string): string {
  switch (method) {
    case 'getLatestMerkleRoot':
      return iface.encodeFunctionResult(method, [FALLBACK_ROOT]);
    case 'getKnowledgeAssetUpdateContext':
      return iface.encodeFunctionResult(method, [5n, 1n, 100n, 1n, 0n, false, 2n]);
    case 'getLatestMerkleRootAuthor':
      return iface.encodeFunctionResult(method, [AUTHOR]);
    case 'getLatestMerkleRootPublisher':
      return iface.encodeFunctionResult(method, [PUBLISHER]);
    default:
      throw new Error(`Unexpected contract method ${method}`);
  }
}

interface SnapshotEndpointOptions {
  onDispatch?: () => void;
  block?: (tag: unknown) => ReturnType<typeof blockResult>;
  onCall?: (
    method: string,
    request: LoopbackJsonRpcRequest,
    response: ServerResponse,
  ) => boolean | Promise<boolean>;
}

function startSnapshotEndpoint(
  harness: LoopbackJsonRpcTestHarness,
  options: SnapshotEndpointOptions = {},
) {
  return harness.start(async (request, response) => {
    options.onDispatch?.();
    if (request.method === 'eth_chainId') {
      sendJsonRpcResult(response, request, CHAIN_ID_HEX);
      return;
    }
    if (request.method === 'eth_getBlockByNumber') {
      sendJsonRpcResult(response, request, options.block?.(request.params[0]) ?? blockResult());
      return;
    }
    if (request.method !== 'eth_call') throw new Error(`Unexpected RPC ${request.method}`);
    const call = request.params[0] as { data: string };
    const method = iface.parseTransaction({ data: call.data })!.name;
    if (await options.onCall?.(method, request, response)) return;
    sendJsonRpcResult(response, request, resultFor(method));
  });
}

function snapshotAdapter(
  primaryUrl: string,
  fallbackUrl: string,
  options: { finalityConfirmations: number; staticNetwork?: boolean; rpcRequestAdmission?: RpcRequestGovernor },
) {
  const adapter = new EVMChainAdapter({
    rpcUrl: primaryUrl,
    rpcUrls: [primaryUrl, fallbackUrl],
    // Public local development key; the loopback endpoints implement reads only.
    privateKey: '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
    hubAddress: `0x${'11'.repeat(20)}`,
    chainId: 'evm:31337',
    staticNetwork: false,
    ...options,
  });
  // Bypass Hub setup only. All tuple reads still use actual ethers providers.
  const mutable = adapter as unknown as {
    initialized: boolean;
    providers: JsonRpcProvider[];
    contracts: { knowledgeAssetStorage: Contract };
    rebindContract: (contract: Contract, provider: JsonRpcProvider) => Contract;
    validatedRpcEndpoint(provider: JsonRpcProvider): { providerForRequest(): Promise<JsonRpcProvider> };
  };
  mutable.initialized = true;
  mutable.contracts.knowledgeAssetStorage = new Contract(KAS_ADDRESS, ABI, mutable.providers[0]);
  return { adapter, mutable };
}

describe('coherent snapshot tuple settlement over real HTTP', () => {
  it('keeps a failed tuple under its deadline until a hung sibling is cancelled before recovery completes', async () => {
    const harness = createLoopbackJsonRpcTestHarness();
    let adapter: EVMChainAdapter | undefined;
    let markHungStarted!: () => void;
    const hungStarted = new Promise<void>((resolve) => { markHungStarted = resolve; });
    let hungAborts = 0;
    const primaryMethods: string[] = [];
    const fallbackMethods: string[] = [];

    try {
      const primary = await startSnapshotEndpoint(harness, {
        async onCall(method, request, response) {
          primaryMethods.push(method);
          if (method === 'getKnowledgeAssetUpdateContext') {
            response.once('close', () => { if (!response.writableEnded) hungAborts += 1; });
            markHungStarted();
            return true; // A physical request stays open until its attempt is cancelled.
          }
          if (method === 'getLatestMerkleRoot') {
            // Wait for the sibling to reach HTTP before the fast slot fails.
            await hungStarted;
            sendJsonRpcError(response, request, 3, 'execution reverted: unusable pinned state', '0x');
            return true;
          }
          return false;
        },
      });
      const fallback = await startSnapshotEndpoint(harness, {
        onCall(method) {
          fallbackMethods.push(method);
          return false;
        },
      });
      ({ adapter } = snapshotAdapter(primary.url, fallback.url, { finalityConfirmations: 1 }));

      const startedAt = performance.now();
      const snapshot = await adapter.readKnowledgeAssetVersionSnapshot(KA_ID);
      expect(snapshot).toMatchObject({
        knowledgeAssetId: KA_ID, latestRoot: FALLBACK_ROOT, rootCount: 5n,
        latestAuthor: AUTHOR, latestPublisher: PUBLISHER,
        blockNumber: BLOCK_NUMBER, blockHash: BLOCK_HASH,
        knowledgeAssetStorageAddress: KAS_ADDRESS, knowledgeAssetStorageGeneration: 0,
      });

      // Promise.all rejects immediately and clears the endpoint timer, so the
      // pre-fix implementation has a successful fallback but NEVER closes this
      // sibling socket. Observe cancellation before teardown can manufacture it.
      await expect.poll(() => hungAborts, { timeout: 700, interval: 10 }).toBe(1);
      expect(performance.now() - startedAt).toBeGreaterThanOrEqual(RPC_READ_STALL_TIMEOUT_MS - 100);
      expect(performance.now() - startedAt).toBeLessThan(RPC_READ_STALL_TIMEOUT_MS + 1_500);
      const tupleMethods = [
        'getLatestMerkleRoot', 'getKnowledgeAssetUpdateContext',
        'getLatestMerkleRootAuthor', 'getLatestMerkleRootPublisher',
      ].sort();
      expect([...primaryMethods].sort()).toEqual(tupleMethods);
      expect([...fallbackMethods].sort()).toEqual(tupleMethods);
      for (const endpoint of [primary, fallback]) {
        expect(endpoint.calls.filter((call) => call.method === 'eth_call')
          .every((call) => call.params[1] === `0x${BLOCK_NUMBER.toString(16)}`)).toBe(true);
      }
      const primaryRequestsAtCompletion = primary.calls.length;
      await new Promise<void>((resolve) => setTimeout(resolve, 300));
      expect(primary.calls).toHaveLength(primaryRequestsAtCompletion);
      expect(hungAborts).toBe(1);
    } finally {
      adapter?.destroy();
      await harness.stopAll();
    }
  }, 20_000);

  it('local admission pressure promptly cancels a started hung tuple without retry or fallback', async () => {
    const harness = createLoopbackJsonRpcTestHarness();
    const cleanup = new AbortController();
    let adapter: EVMChainAdapter | undefined;
    let result: Promise<unknown> | undefined;
    let markHungStarted!: () => void;
    const hungStarted = new Promise<void>((resolve) => { markHungStarted = resolve; });
    let hungAborts = 0;
    let pressureFailures = 0;
    let pressureAt: number | undefined;
    let settled = false;
    let snapshot: unknown;
    let snapshotError: unknown;
    const primaryMethods: string[] = [];

    try {
      const primary = await startSnapshotEndpoint(harness, {
        onCall(method, _request, response) {
          primaryMethods.push(method);
          if (method !== 'getKnowledgeAssetUpdateContext') return false;
          response.once('close', () => { if (!response.writableEnded) hungAborts += 1; });
          markHungStarted();
          return true; // Only operation cancellation can retire this open request promptly.
        },
      });
      const fallback = await startSnapshotEndpoint(harness);
      const fixture = snapshotAdapter(primary.url, fallback.url, { finalityConfirmations: 1 });
      adapter = fixture.adapter;
      const { mutable } = fixture;
      const originalRebind = mutable.rebindContract.bind(adapter);
      mutable.rebindContract = (contract, provider) => {
        const bound = originalRebind(contract, provider);
        if (provider !== mutable.providers[0]) return bound;
        return {
          getLatestMerkleRoot: (kaId: bigint, at: { blockTag: number }) =>
            bound.getLatestMerkleRoot(kaId, at),
          getKnowledgeAssetUpdateContext: (kaId: bigint, at: { blockTag: number }) =>
            bound.getKnowledgeAssetUpdateContext(kaId, at),
          getLatestMerkleRootAuthor: async (_kaId: bigint, at: { blockTag: number }) => {
            // Queue pressure is local, so inject the native typed error at this
            // getter only AFTER a real sibling request has reached HTTP. Without
            // this handshake, cancellation could win before dispatch and the
            // test would never demonstrate retirement of physical work.
            await hungStarted;
            expect(at.blockTag).toBe(BLOCK_NUMBER);
            pressureFailures += 1;
            pressureAt = performance.now();
            throw new RpcRequestGovernorQueueFullError(1);
          },
          getLatestMerkleRootPublisher: (kaId: bigint, at: { blockTag: number }) =>
            bound.getLatestMerkleRootPublisher(kaId, at),
        } as unknown as Contract;
      };

      result = adapter.readKnowledgeAssetVersionSnapshot(KA_ID, { signal: cleanup.signal })
        .then(
          (view) => { snapshot = view; settled = true; return view; },
          (error) => { snapshotError = error; settled = true; return undefined; },
        );
      await expect.poll(() => pressureFailures, { timeout: 1_500, interval: 10 }).toBe(1);
      // Both verdict and socket retirement must precede teardown and the 4s
      // endpoint cap. The pre-fix allSettled scan waits for the hung slot, so
      // it cannot satisfy either bounded assertion below.
      await Promise.all([
        expect.poll(() => settled, { timeout: 1_000, interval: 10 }).toBe(true),
        expect.poll(() => hungAborts, { timeout: 1_000, interval: 10 }).toBe(1),
      ]);
      expect(snapshotError).toBeUndefined();
      expect(snapshot).toBeNull();
      expect(pressureAt).toBeDefined();
      expect(performance.now() - pressureAt!).toBeLessThan(1_500);
      expect(performance.now() - pressureAt!).toBeLessThan(RPC_READ_STALL_TIMEOUT_MS);
      expect(pressureFailures).toBe(1);
      expect(fallback.calls).toEqual([]);
      expect(primary.calls.filter((call) => call.method === 'eth_getBlockByNumber')).toHaveLength(1);
      expect(primaryMethods.filter((method) => method === 'getKnowledgeAssetUpdateContext')).toHaveLength(1);
      expect(primary.calls.filter((call) => call.method === 'eth_call')
        .every((call) => call.params[1] === `0x${BLOCK_NUMBER.toString(16)}`)).toBe(true);

      const primaryRequestsAtCompletion = primary.calls.length;
      await new Promise<void>((resolve) => setTimeout(resolve, 300));
      expect(primary.calls).toHaveLength(primaryRequestsAtCompletion);
      expect(pressureFailures).toBe(1);
      expect(hungAborts).toBe(1);
      expect(fallback.calls).toEqual([]);
    } finally {
      cleanup.abort();
      adapter?.destroy();
      await harness.stopAll();
      await result?.catch(() => {});
    }
  }, 4_000);


  it('healthy primary completes a coherent tuple under real one-per-second governor pacing without fallback', async () => {
    const harness = createLoopbackJsonRpcTestHarness();
    const cleanup = new AbortController();
    const deadline = setTimeout(() => cleanup.abort(new Error('paced snapshot test deadline')), 15_000);
    const governor = new RpcRequestGovernor({
      maxRequestsPerSecond: 1, burstRequests: 1,
      foregroundReservePercent: 0, startupJitterMs: 0,
    });
    let adapter: EVMChainAdapter | undefined;
    const primaryDispatchTimes: number[] = [];
    const anchorNumber = BLOCK_NUMBER - 3 + 1;
    const anchorHash = `0x${'77'.repeat(32)}`;
    const block = (tag: unknown) => tag === 'latest' ? blockResult() : {
      ...blockResult(), number: `0x${anchorNumber.toString(16)}`, hash: anchorHash,
    };
    try {
      const primary = await startSnapshotEndpoint(harness, {
        block,
        onDispatch: () => { primaryDispatchTimes.push(performance.now()); },
      });
      const fallback = await startSnapshotEndpoint(harness, { block });
      const fixture = snapshotAdapter(primary.url, fallback.url, {
        staticNetwork: true,
        finalityConfirmations: 3,
        rpcRequestAdmission: governor,
      });
      adapter = fixture.adapter;
      const { mutable } = fixture;
      // Populate the actual configured-chain cache via real RPC, outside the
      // measured resolution. No fake providers, clocks, governor or validation.
      await mutable.validatedRpcEndpoint(mutable.providers[0]).providerForRequest();
      await mutable.validatedRpcEndpoint(mutable.providers[1]).providerForRequest();
      expect(primary.calls.map((call) => call.method)).toEqual(['eth_chainId']);
      expect(fallback.calls.map((call) => call.method)).toEqual(['eth_chainId']);
      primary.calls.length = 0; fallback.calls.length = 0; primaryDispatchTimes.length = 0;
      const before = governor.snapshot();
      const startedAt = performance.now();
      const snapshot = await adapter.readKnowledgeAssetVersionSnapshot(KA_ID, { signal: cleanup.signal });
      // Six immediate responses need at least five seconds of legitimate
      // admission spacing. A 4s aggregate endpoint timer cannot finish this
      // healthy tuple and must not blame the endpoint or consult its backup.
      expect(snapshot).toMatchObject({
        knowledgeAssetId: KA_ID, latestRoot: FALLBACK_ROOT, rootCount: 5n,
        latestAuthor: AUTHOR, latestPublisher: PUBLISHER,
        blockNumber: anchorNumber, blockHash: anchorHash,
        knowledgeAssetStorageAddress: KAS_ADDRESS, knowledgeAssetStorageGeneration: 0,
      });
      expect(fallback.calls).toEqual([]);
      expect(primary.calls.filter((call) => call.method === 'eth_getBlockByNumber')
        .map((call) => call.params[0])).toEqual(['latest', `0x${anchorNumber.toString(16)}`]);
      const tupleCalls = primary.calls.filter((call) => call.method === 'eth_call');
      expect(tupleCalls).toHaveLength(4);
      expect(tupleCalls.map((call) => iface.parseTransaction({ data: (call.params[0] as { data: string }).data })!.name).sort())
        .toEqual(['getLatestMerkleRoot', 'getKnowledgeAssetUpdateContext', 'getLatestMerkleRootAuthor', 'getLatestMerkleRootPublisher'].sort());
      expect(tupleCalls.every((call) => call.params[1] === `0x${anchorNumber.toString(16)}`)).toBe(true);
      expect(primary.calls).toHaveLength(6);
      const after = governor.snapshot();
      expect(after.foregroundAdmitted + after.backgroundAdmitted - before.foregroundAdmitted - before.backgroundAdmitted).toBe(6);
      expect(primaryDispatchTimes.at(-1)! - primaryDispatchTimes[0]).toBeGreaterThanOrEqual(4_800);
      expect(performance.now() - startedAt).toBeLessThan(13_000);
    } finally {
      clearTimeout(deadline); cleanup.abort(); adapter?.destroy(); await harness.stopAll();
    }
  }, 17_000);

});
