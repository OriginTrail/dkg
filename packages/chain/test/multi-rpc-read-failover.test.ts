// SPDX-License-Identifier: Apache-2.0
/**
 * T1 (immediate-RPC-failover): REAL multi-RPC READ failover over loopback
 * JSON-RPC servers — the regression gate the existing suite cannot provide.
 *
 * Why this file exists: the ~170 adapter failover tests inject bare-object
 * provider mocks (`(a as any).providers = [...]`) that bypass JsonRpcProvider /
 * FetchRequest / the read path entirely, AND they only cover WRITES. The READ
 * failover path (was: ethers `FallbackProvider`; after R1/#1336: the explicit
 * `RpcFailoverClient` read loop over the bare providers) has ZERO real coverage.
 * Empirically the current FallbackProvider read path does NOT reliably fail over
 * on a fast 429 (it advances only on a 4s STALL; even at the default retry
 * budget it can surface the primary's error with a healthy backup) — so R1 is a
 * correctness fix, not just a latency win, and it needs a REAL-provider test.
 *
 * Harness: `startLoopbackRpc` (node:http, no Hardhat / native deps). Teardown
 * MUST destroy() each adapter and close() each server (closeAllConnections) — a
 * perpetual 429 keeps ethers retrying on keep-alive sockets after the call
 * rejects, which otherwise hangs afterEach past vitest's hook timeout.
 *
 * The CONTROL tests (healthy endpoints) are GREEN today and prove the harness +
 * the real-provider-over-loopback adapter works. The `describe.skip` TARGET
 * blocks specify the immediate-failover behaviour R1 delivers.
 *
 * ── UN-SKIP PROTOCOL (HARD S1-ACCEPTANCE GATE, lead-mandated 2026-06-25) ──
 * Trigger: the moment ChainEngineer signals reads (getEvmChainId / Hub
 * getContractAddress / resolveContract / contract-views) route through
 * the `RpcFailoverClient` read loop over the bare `this.providers[]` with
 * per-endpoint retries = 0 for multi-RPC, flip ALL `describe.skip` TARGET blocks below to
 * live `describe`. They MUST then be GREEN — S1 is NOT complete until these are
 * live-green (lead + TxSafetyReviewer require it at S1 sign-off; the skip is
 * provably temporary, not optional). Kept skip ONLY while S1 is mid-flight so a
 * transient red from an unrelated in-progress edit can't mask a real regression.
 * VERIFIED 2026-06-25: with the targets un-skipped against ChainEngineer's S1
 * working tree these PASS (read 5/5, write 3/3) — the gate flips RED→GREEN
 * exactly as designed (current code: getEvmChainId rejects SERVER_ERROR in ~64ms
 * with a healthy backup = no failover). Do NOT weaken the assertions.
 */
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { Contract, Interface, JsonRpcProvider } from 'ethers';
import { EVMChainAdapter, type EVMAdapterConfig } from '../src/evm-adapter.js';
import { SealedEndpointMismatch } from '../src/validated-rpc-endpoint.js';
import { loadAbi } from '../src/evm-adapter-abi.js';
import { withRpcRequestContext } from '../src/rpc-request-transport.js';
import { RpcFailoverClient } from '../src/rpc-failover-client.js';
import { createRpcTimeoutError } from '../src/chain-rpc-transport-error.js';
import { startLoopbackRpc, type LoopbackRpc } from './loopback-rpc-harness.js';
import { getRpcFailoverStats, _resetRpcFailoverStatsForTest } from '../src/rpc-failover-log.js';

const DEPLOYER_PK = '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80';
const word = (address: string) => '0x' + address.slice(2).padStart(64, '0');
const HUB = '0x0000000000000000000000000000000000000001';
const KAS = '0x0000000000000000000000000000000000000002';
const AUTHOR = '0x1111111111111111111111111111111111111111';
const TX_HASH = `0x${'aa'.repeat(32)}`;
const BLOCK_HASH = `0x${'bb'.repeat(32)}`;
const block = {
  number: '0x10', hash: BLOCK_HASH, parentHash: TX_HASH, timestamp: '0x1', nonce: '0x0000000000000000',
  gasLimit: '0x5208', gasUsed: '0x5208', difficulty: '0x1', extraData: '0x', miner: AUTHOR, transactions: [],
};
const reverted = {
  blockHash: BLOCK_HASH, blockNumber: '0x10', contractAddress: null, cumulativeGasUsed: '0x5208',
  from: AUTHOR, gasPrice: '0x1', gasUsed: '0x5208', logs: [], logsBloom: `0x${'00'.repeat(256)}`,
  status: '0x0', to: KAS, transactionHash: TX_HASH, transactionIndex: '0x0', type: '0x2',
};
const KAS_ABI = [
  'function getLatestMerkleRoot(uint256) view returns (bytes32)',
  'event KnowledgeAssetCreated(uint256 indexed id,address indexed author,string publishOperationId,bytes32 merkleRoot,uint88 byteSize,uint40 startEpoch,uint40 endEpoch,uint96 tokenAmount,bool isImmutable)',
];

async function waitForRpc(
  rpc: LoopbackRpc,
  method: string,
  measure: 'hits' | 'aborted' = 'hits',
): Promise<void> {
  for (let turn = 0; turn < 100 && rpc[measure](method) === 0; turn += 1) {
    await new Promise<void>((resolve) => setTimeout(resolve, 2));
  }
  expect(rpc[measure](method)).toBe(1);
}

function minimalConfig(overrides: Partial<EVMAdapterConfig> = {}): EVMAdapterConfig {
  return {
    rpcUrl: 'http://127.0.0.1:1',
    privateKey: DEPLOYER_PK,
    hubAddress: HUB,
    chainId: 'evm:31337',
    allowNoAdminSigner: true,
    ...overrides,
  };
}

describe('multi-RPC read failover (real loopback providers)', () => {
  const adapters: EVMChainAdapter[] = [];
  const servers: LoopbackRpc[] = [];
  function track(a: EVMChainAdapter): EVMChainAdapter { adapters.push(a); return a; }
  function trackServer(s: LoopbackRpc): LoopbackRpc { servers.push(s); return s; }

  afterEach(async () => {
    // Stop ethers' background retry loop / idle sockets FIRST, then close the
    // servers, so close() resolves promptly instead of hanging on an in-flight
    // 429 retry (the flaky-CI failure mode).
    for (const a of adapters.splice(0)) {
      try { a.destroy(); } catch { /* destroy() is idempotent */ }
    }
    for (const s of servers.splice(0)) await s.close();
  });

  // ── CONTROL (GREEN today): the harness + real-provider adapter works ──

  it('validates a sealed request on the backup despite a cached dynamic primary identity', async () => {
    const primary = trackServer(await startLoopbackRpc({ results: { eth_chainId: '0x7a6a' } }));
    const backup = trackServer(await startLoopbackRpc());
    const a = track(new EVMChainAdapter(minimalConfig({ rpcUrl: primary.url, rpcUrls: [backup.url], staticNetwork: false })));
    await expect(a.getEvmChainId()).resolves.toBe(31338n);
    const before = backup.hits('eth_chainId');
    await expect(withRpcRequestContext({ expectedChainId: 31337n }, () => a.getEvmChainId())).resolves.toBe(31337n);
    expect(backup.hits('eth_chainId')).toBeGreaterThan(before);
    await expect(withRpcRequestContext({ expectedChainId: 1n }, () => a.getEvmChainId())).rejects.toBeInstanceOf(SealedEndpointMismatch);
    await expect(a.getEvmChainId()).resolves.toBe(31338n);
  });

  it.each([true, false])('accepts canonicality only from a sealed backup (eligible %s)', async eligible => {
    const primary = trackServer(await startLoopbackRpc({
      results: { eth_getTransactionReceipt: reverted, eth_getBlockByNumber: null },
    }));
    const backup = trackServer(await startLoopbackRpc({
      results: { eth_chainId: eligible ? '0x7a69' : '0x7a6a', eth_getBlockByNumber: block },
    }));
    const adapter = track(new EVMChainAdapter(minimalConfig({ rpcUrl: primary.url, rpcUrls: [backup.url], staticNetwork: false })));
    const proof = await withRpcRequestContext({ expectedChainId: 31337n }, () => adapter.resolvePublishTransaction(TX_HASH, { sealedLifecycleAddress: AUTHOR }));
    expect(proof.status).toBe(eligible ? 'reverted' : 'pending-awaiting-confirmation');
    expect(primary.hits('eth_getTransactionReceipt')).toBe(1);
    expect(primary.hits('eth_getBlockByNumber')).toBe(1);
    expect(backup.hits('eth_chainId')).toBeGreaterThan(0);
    expect(backup.hits('eth_getBlockByNumber')).toBe(eligible ? 1 : 0);
  });

  it('uses the sealed Hub at the evidence height and preserves the ordinary wallet network', async () => {
    const stale = '0x0000000000000000000000000000000000000003';
    const primary = trackServer(await startLoopbackRpc({ results: {
      eth_chainId: '0x7a6a', eth_getBalance: '0x11', eth_call: word(stale),
    } }));
    const calls: unknown[] = [];
    const backup = trackServer(await startLoopbackRpc({ results: {
      eth_getBalance: '0x22', eth_getTransactionReceipt: null, eth_getTransactionByHash: null,
      eth_getBlockByNumber: block, eth_getTransactionCount: '0x9',
    }, respond: ({ method, params }) => {
      if (method !== 'eth_call') return;
      const { to } = params[0] as { to: string };
      calls.push([to, params[1]]);
      return word(to === HUB || to === AUTHOR ? KAS : to === KAS ? AUTHOR : '0x0');
    } }));
    const a = track(new EVMChainAdapter(minimalConfig({ rpcUrl: primary.url, rpcUrls: [backup.url], staticNetwork: false })));
    const state = a as unknown as { initialized: boolean; providers: JsonRpcProvider[]; contracts: Record<string, Contract> };
    state.initialized = true;
    state.contracts.token = new Contract(KAS, ['function balanceOf(address) view returns (uint256)'], state.providers[0]);
    state.contracts.knowledgeAssetStorage = new Contract(stale, KAS_ABI, state.providers[0]);
    await expect(a.recoveryIdentity.validate(31337n)).resolves.toBe(31337n);
    await withRpcRequestContext({ expectedChainId: 31337n }, async () => {
      expect(await a.resolvePublishTransaction(TX_HASH, { sealedLifecycleAddress: AUTHOR })).toEqual({ status: 'not-found' });
      expect(await a.readFinalizedChainProofSnapshot({ address: AUTHOR, kaId: 1n, lifecycleAddress: AUTHOR }))
        .toMatchObject({ accountNonce: 9, kaMinted: true });
    });
    expect(calls).toEqual([[AUTHOR, '0x10'], [HUB, '0x10'], [KAS, '0x10']]);
    expect(state.contracts.knowledgeAssetStorage.target).toBe(stale);
    expect(primary.hits('eth_getTransactionReceipt')).toBe(0);
    expect(primary.hits('eth_call')).toBe(0);
    expect((await a.getWalletBalances(AUTHOR)).eth).toBe(17n);
    expect(backup.hits('eth_getBalance')).toBe(0);
    expect(backup.hits('eth_call')).toBe(3);
  });

  const REPLACEMENT = '0x0000000000000000000000000000000000000003';
  const unminted = { code: 3, message: 'execution reverted',
    data: new Interface(['error Error(string)']).encodeErrorResult('Error', ['ERC721: invalid token ID']) };

  /** The lifecycle writes to KAS while the Hub names a replacement; `minted` lists who holds the token. */
  function replacedStorages(minted: string[], calls: string[], registered = REPLACEMENT) {
    const to = (params: unknown[]) => (params[0] as { to: string }).to;
    return {
      results: { eth_getBlockByNumber: block, eth_getTransactionCount: '0x9' },
      errorFor: ({ method, params }: { method: string; params: unknown[] }) => {
        if (method === 'eth_call') calls.push(to(params));
        return method === 'eth_call' && [KAS, REPLACEMENT].includes(to(params)) && !minted.includes(to(params)) ? unminted : undefined;
      },
      respond: ({ method, params }: { method: string; params: unknown[] }) => method !== 'eth_call' ? undefined
        : word(to(params) === AUTHOR ? KAS : to(params) === HUB ? registered : AUTHOR),
    };
  }

  it.each([
    [[], REPLACEMENT, false, [AUTHOR, HUB, KAS, REPLACEMENT]],
    [[KAS], REPLACEMENT, true, [AUTHOR, HUB, KAS]],
    [[REPLACEMENT], REPLACEMENT, true, [AUTHOR, HUB, KAS, REPLACEMENT]],
    [[], KAS, false, [AUTHOR, HUB, KAS]],
  ] as const)('releases a dropped create only when every storage reports absence (minted in %j, registered %s)', async (minted, registered, kaMinted, expected) => {
    const calls: string[] = [];
    const rpc = trackServer(await startLoopbackRpc(replacedStorages([...minted], calls, registered)));
    const a = track(new EVMChainAdapter(minimalConfig({ rpcUrl: rpc.url })));
    await withRpcRequestContext({ expectedChainId: 31337n }, async () => {
      expect(await a.readFinalizedChainProofSnapshot({ address: AUTHOR, kaId: 1n, lifecycleAddress: AUTHOR }))
        .toMatchObject({ accountNonce: 9, kaMinted });
      expect(await a.readFinalizedChainProofSnapshot({ address: AUTHOR, kaId: 1n, lifecycleAddress: '0x' + '0'.repeat(40) })).toBeNull();
    });
    expect(calls).toEqual(expected);
    // One nonce for each snapshot, however long ago the transaction was sent.
    expect(rpc.hits('eth_getTransactionCount')).toBe(2);
    expect(rpc.hits('eth_getLogs')).toBe(0);
  });

  it.each([
    [true, AUTHOR, 'No state available for block 0x10', 1], [false, AUTHOR, 'No state available for block 0x10', 1],
    [true, KAS, 'an answer nobody expected', 3], [false, KAS, 'an answer nobody expected', 3],
  ] as const)('asks the next endpoint when one does not hold the state of the proof block (first=%s, asked %s: %s)', async (first, unanswered, message, asked) => {
    const calls: string[] = [];
    const without = trackServer(await startLoopbackRpc({ ...replacedStorages([], []),
      errorFor: ({ method, params }) => method === 'eth_call' && (params[0] as { to: string }).to === unanswered
        ? { code: -32000, message } : undefined }));
    const healthy = trackServer(await startLoopbackRpc(replacedStorages([], calls)));
    const [one, two] = first ? [without, healthy] : [healthy, without];
    const a = track(new EVMChainAdapter(minimalConfig({ rpcUrl: one.url, rpcUrls: [two.url] })));
    await withRpcRequestContext({ expectedChainId: 31337n }, async () => {
      expect(await a.readFinalizedChainProofSnapshot({ address: AUTHOR, kaId: 1n, lifecycleAddress: AUTHOR })).toMatchObject({ kaMinted: false });
    });
    expect(without.hits('eth_call')).toBe(first ? asked : 0);
  });

  it('does not take a proof from a block that changed, nor from an endpoint of another network', async () => {
    const reorged = replacedStorages([], []);
    let asked = 0;
    const rpc = trackServer(await startLoopbackRpc({ ...reorged, respond: request => {
      if (request.method === 'eth_call') asked += 1;
      return request.method === 'eth_getBlockByNumber' && asked > 0 ? { ...block, hash: TX_HASH } : reorged.respond(request);
    } }));
    const other = trackServer(await startLoopbackRpc({ ...replacedStorages([], []), results: { eth_chainId: '0x7a6a' } }));
    const a = track(new EVMChainAdapter(minimalConfig({ rpcUrl: other.url, rpcUrls: [rpc.url], staticNetwork: false })));
    await withRpcRequestContext({ expectedChainId: 31337n }, async () => {
      expect(await a.readFinalizedChainProofSnapshot({ address: AUTHOR, kaId: 1n, lifecycleAddress: AUTHOR })).toBeNull();
    });
    expect(asked).toBeGreaterThan(0);
    expect(other.hits('eth_call')).toBe(0);
  });

  const HISTORY_ERRORS = ['No state available for block 0xf', 'Unknown state. First available state is 1',
    'missing trie node', 'an answer nobody expected'];

  /** A mined create of the sealed lifecycle, emitted by KAS. `older` answers a state read at an earlier block. */
  function minedCreate(registered: string, older?: string) {
    const abi = new Interface(KAS_ABI);
    const created = abi.encodeEventLog(abi.getEvent('KnowledgeAssetCreated')!,
      [1n, AUTHOR, 'publish-op', `0x${'11'.repeat(32)}`, 1n, 1n, 2n, 1n, false]);
    const log = { ...created, address: KAS, blockHash: BLOCK_HASH, blockNumber: '0x10',
      logIndex: '0x0', transactionHash: TX_HASH, transactionIndex: '0x0', removed: false };
    return {
      results: { eth_getTransactionReceipt: { ...reverted, status: '0x1', to: AUTHOR, logs: [log] }, eth_getLogs: [] },
      errorFor: ({ method, params }: { method: string; params: unknown[] }) => older && method === 'eth_call' && params[1] !== 'latest'
        ? { code: -32000, message: older } : undefined,
      respond: ({ method, params }: { method: string; params: unknown[] }) => {
        if (method === 'eth_getBlockByNumber') return receiptBlock(params[0]);
        if (method !== 'eth_call') return undefined;
        if (isHubGetter(params[0])) return hubWord;
        return word((params[0] as { to: string }).to === HUB ? registered : KAS);
      },
    };
  }

  it.each(HISTORY_ERRORS)('confirms a mined create after a restart on one endpoint without older state (%s)', async older => {
    const rpc = trackServer(await startLoopbackRpc(minedCreate(KAS, older)));
    // A new adapter: nothing is known from the run that sent the transaction.
    const a = track(new EVMChainAdapter(minimalConfig({ rpcUrl: rpc.url })));
    await withRpcRequestContext({ expectedChainId: 31337n }, async () => {
      const result = await a.resolvePublishTransaction(TX_HASH, { sealedLifecycleAddress: AUTHOR });
      expect(result).toMatchObject({ status: 'confirmed', publish: { knowledgeAssetsContract: KAS, kaId: 1n } });
      expect(await a.resolveCanonicalFinalizationReceipt(TX_HASH, { sealedLifecycleAddress: AUTHOR })).toMatchObject({ status: 'confirmed' });
    });
    expect(rpc.hits('eth_call')).toBe(2);
    expect(rpc.hits('eth_getLogs')).toBe(0);
  });

  it('needs no state read at all while the storage that emitted the event is the known one', async () => {
    const rpc = trackServer(await startLoopbackRpc(minedCreate(KAS, 'missing trie node')));
    const a = track(new EVMChainAdapter(minimalConfig({ rpcUrl: rpc.url })));
    (a as unknown as { contracts: Record<string, Contract> }).contracts.knowledgeAssetStorage = new Contract(KAS, KAS_ABI);
    await withRpcRequestContext({ expectedChainId: 31337n }, async () => {
      expect((await a.resolvePublishTransaction(TX_HASH, { sealedLifecycleAddress: AUTHOR })).status).toBe('confirmed');
    });
    expect(rpc.hits('eth_call')).toBe(0);
  });

  it.each(HISTORY_ERRORS.flatMap(older => [true, false].map(first => ({ older, first }))))(
    'asks every endpoint for the storage of a create when it was replaced since ($older, first=$first)', async ({ older, first }) => {
    const without = trackServer(await startLoopbackRpc(minedCreate(REPLACEMENT, older)));
    const healthy = trackServer(await startLoopbackRpc(minedCreate(REPLACEMENT)));
    const [one, two] = first ? [without, healthy] : [healthy, without];
    const a = track(new EVMChainAdapter(minimalConfig({ rpcUrl: one.url, rpcUrls: [two.url] })));
    await withRpcRequestContext({ expectedChainId: 31337n }, async () => {
      expect(await a.resolvePublishTransaction(TX_HASH, { sealedLifecycleAddress: AUTHOR }))
        .toMatchObject({ status: 'confirmed', publish: { knowledgeAssetsContract: KAS } });
    });
    const alone = track(new EVMChainAdapter(minimalConfig({ rpcUrl: without.url })));
    await withRpcRequestContext({ expectedChainId: 31337n }, async () => {
      expect(await alone.resolvePublishTransaction(TX_HASH, { sealedLifecycleAddress: AUTHOR })).toEqual({ status: 'unrecognized' });
    });
  });

  const receiptBlock = (height: unknown) => height === '0xf' ? { ...block, hash: TX_HASH, number: '0xf' } : block;

  const hubGetter = new Interface(['function hub() view returns (address)']).getFunction('hub')!.selector;
  const isHubGetter = (tx: unknown) => (tx as { to: string }).to === AUTHOR && (tx as { data: string }).data === hubGetter;
  const hubWord = '0x' + HUB.slice(2).padStart(64, '0');

  function rotationLogs(filter: unknown, height: number, target: string, index: string) {
    const hub = new Interface(loadAbi('Hub'));
    const rotation = hub.encodeEventLog(hub.getEvent('AssetStorageChanged')!, ['DKGKnowledgeAssets', target]);
    const query = filter as { blockHash?: string; address?: string; topics?: string[][] };
    if (query.blockHash !== BLOCK_HASH || query.address !== HUB || !query.topics?.[0]?.includes(rotation.topics[0])) return [];
    return [{ ...rotation, address: HUB, blockNumber: '0x' + height.toString(16), blockHash: BLOCK_HASH,
      transactionHash: TX_HASH, transactionIndex: index, logIndex: index, removed: false }];
  }

  it.each(['none', 'before', 'same', 'after', 'reinitialized', 'unavailable', 'pruned', 'all-pruned', 'round-trip', 'late-reorg'].flatMap(when => [true, false].map(matches => ({ when, matches }))))(
    'decodes receipts only at the effective lifecycle storage ($when, matches $matches)', async ({ matches, when }) => {
    const rotates = !['none', 'unavailable', 'pruned', 'all-pruned'].includes(when);
    // Emitted by the storage which is still registered: nothing about an earlier block is asked.
    const registered = matches && !rotates;
    const confirmed = matches && !['round-trip', 'late-reorg', 'same', 'reinitialized'].includes(when);
    const foreign = '0x0000000000000000000000000000000000000004';
    const stale = '0x0000000000000000000000000000000000000003';
    const abi = new Interface(KAS_ABI);
    const created = abi.encodeEventLog(abi.getEvent('KnowledgeAssetCreated')!,
      [1n, AUTHOR, 'publish-op', `0x${'11'.repeat(32)}`, 1n, 1n, 2n, 1n, false]);
    const receipt = { ...reverted, status: '0x1', to: AUTHOR, transactionIndex: '0x2', logs: [{
      ...created, address: matches ? KAS : foreign, blockHash: BLOCK_HASH, blockNumber: '0x10',
      logIndex: '0x2', transactionHash: TX_HASH, transactionIndex: '0x2', removed: false,
    }] };
    const pruned = { code: -32000, message: 'missing trie node' };
    const missingHistory = !rotates && matches;
    const primary = trackServer(await startLoopbackRpc({ results: {
      eth_chainId: missingHistory ? '0x7a69' : '0x7a6a', eth_getTransactionReceipt: null, eth_getLogs: [],
    }, errorFor: ({ method, params }) => when.endsWith('pruned') && method === 'eth_call'
      && (params[0] as { to: string }).to === AUTHOR ? pruned : undefined,
    respond: ({ method, params }) => {
      if (method === 'eth_getBlockByNumber') return receiptBlock(params[0]);
      if (method === 'eth_call') return (params[0] as { to: string }).to === HUB
        ? '0x' + '0'.repeat(63) + '2' : '0x' + '0'.repeat(64);
    } }));
    const tags: unknown[] = [];
    let afterLogs = false;
    let finalRead = false;
    const backup = trackServer(await startLoopbackRpc({ results: {
      eth_getTransactionReceipt: receipt,
    }, errorFor: ({ method, params }) => when === 'all-pruned' && method === 'eth_call'
      && (params[0] as { to: string }).to === AUTHOR ? pruned : undefined,
    respond: ({ method, params }) => {
      if (method === 'eth_getBlockByNumber') {
        const block = receiptBlock(params[0]);
        if (when === 'late-reorg' && afterLogs && params[0] === '0x10') {
          finalRead = true;
          return { ...block, hash: TX_HASH };
        }
        return block;
      }
      if (method === 'eth_getLogs') {
        afterLogs = true;
        if (when === 'round-trip') return [
          ...rotationLogs(params[0], 16, stale, '0x1'),
          ...rotationLogs(params[0], 16, KAS, '0x3').map(log => ({ ...log, transactionHash: '0x' + '44'.repeat(32) })),
        ];
        return rotates && when !== 'late-reorg'
          ? rotationLogs(params[0], 16, stale, when === 'after' ? '0x5' : when === 'same' ? '0x2' : '0x1') : [];
      }
      if (method !== 'eth_call') return;
      tags.push(params[1]);
      const lifecycle = (params[0] as { to: string }).to === AUTHOR;
      if (lifecycle && when === 'unavailable') return '0x';
      if (isHubGetter(params[0])) return hubWord;
      const replacement = lifecycle ? when === 'reinitialized' : rotates;
      return '0x' + '0'.repeat(63) + (replacement && ['0x10', 'latest'].includes(String(params[1])) ? '3' : '2');
    } }));
    const a = track(new EVMChainAdapter(minimalConfig({ rpcUrl: primary.url, rpcUrls: [backup.url], staticNetwork: false })));
    const state = a as unknown as { contracts: Record<string, Contract> };
    state.contracts.knowledgeAssetStorage = new Contract(stale, KAS_ABI);
    await withRpcRequestContext({ expectedChainId: 31337n }, async () => {
      expect(await a.getDKGKnowledgeAssetsAddressAtBlock(16)).toBe(rotates ? stale : KAS);
      if (when === 'late-reorg') {
        expect(await a.resolvePublishByTxHash(TX_HASH, { sealedLifecycleAddress: AUTHOR })).toBeNull();
        expect(finalRead).toBe(true);
        return;
      }
      const result = await a.resolvePublishTransaction(TX_HASH, { sealedLifecycleAddress: AUTHOR });
      expect(result.status).toBe(confirmed ? 'confirmed' : 'unrecognized');
      if (result.status === 'confirmed') expect(result.publish.knowledgeAssetsContract).toBe(KAS);
      const publish = await a.resolvePublishByTxHash(TX_HASH, { sealedLifecycleAddress: AUTHOR });
      expect(publish?.knowledgeAssetsContract).toBe(confirmed ? KAS : undefined);
      const canonical = await a.resolveCanonicalFinalizationReceipt(TX_HASH, { sealedLifecycleAddress: AUTHOR });
      expect(canonical.status).toBe(confirmed ? 'confirmed' : 'rejected');
    });
    if (when === 'late-reorg' || when === 'round-trip') expect(afterLogs).toBe(true);
    if (registered) expect(tags).not.toContain('0xf');
    else if (when !== 'all-pruned') expect(tags).toEqual(expect.arrayContaining(['0xf', '0x10']));
    expect(await a.getDKGKnowledgeAssetsAddress()).toBe(stale);
    // Unavailable lifecycle history refuses before consulting a Hub's logs.
    if (missingHistory) expect(primary.hits('eth_call')).toBeGreaterThan(0);
    else expect(primary.hits('eth_call')).toBe(0);
  });

  it('reads the repair graph from the sealed lifecycle despite a different cached network', async () => {
    const primary = trackServer(await startLoopbackRpc({ results: { eth_chainId: '0x7a6a' } }));
    const binding = new Interface(['function kaToContextGraph(uint256) view returns (uint256)'])
      .encodeFunctionData('kaToContextGraph', [1n]);
    const secondary = trackServer(await startLoopbackRpc({ respond: ({ method, params }) => {
      if (method === 'eth_getBlockByNumber') return receiptBlock(params[0] === 'latest' ? '0x10' : params[0]);
      if (method !== 'eth_call') return;
      if (isHubGetter(params[0])) return hubWord;
      const tx = params[0] as { to: string; data: string };
      if (tx.to === AUTHOR) return word(KAS);
      // The graph is 42 only in the storage the sealed lifecycle names, asked at the pinned block.
      // The address the adapter has cached answers too, with another graph.
      return word(tx.to === KAS && tx.data === binding && params[1] === '0x10' ? '0x2a' : '0x07');
    } }));
    const adapter = track(new EVMChainAdapter(minimalConfig({ rpcUrl: primary.url, rpcUrls: [secondary.url], staticNetwork: false })));
    const cache = (adapter as unknown as { contracts: Record<string, Contract> }).contracts;
    const original = cache.contextGraphStorage = new Contract(HUB, []);
    const result = await withRpcRequestContext({ expectedChainId: 31337n, recoveryLifecycle: AUTHOR },
      () => adapter.getKAContextGraphId(1n));
    expect(result).toBe(42n);
    expect(cache.contextGraphStorage).toBe(original);
    expect(primary.hits('eth_call')).toBe(0);
  });

  it.each([[false, false], [true, false], [true, true]])('uses the sealed storage for update history (pruned=%s, registered=%s)', async (pruned, registered) => {
    const abi = new Interface(loadAbi('DKGKnowledgeAssets'));
    const root = '0x' + '12'.repeat(32);
    const legacy = new Contract(HUB, ['event KnowledgeBatchUpdated(uint256 batchId,bytes32 newMerkleRoot)']);
    const v9 = legacy.interface.encodeEventLog(legacy.interface.getEvent('KnowledgeBatchUpdated')!, [1n, root]);
    const updated = abi.encodeEventLog(abi.getEvent('KnowledgeAssetUpdated')!, [1n, AUTHOR, 'update', root, 10n, 100n]);
    const receipt = { ...reverted, to: AUTHOR, status: '0x1', logs: [{
      ...v9, address: HUB, blockHash: BLOCK_HASH, blockNumber: '0x10',
      logIndex: '0x1', transactionHash: TX_HASH, transactionIndex: '0x0', removed: false,
    }, {
      ...updated, address: KAS, blockHash: BLOCK_HASH, blockNumber: '0x10',
      logIndex: '0x0', transactionHash: TX_HASH, transactionIndex: '0x0', removed: false,
    }] };
    const primary = trackServer(await startLoopbackRpc({ results: {
      eth_chainId: pruned ? '0x7a69' : '0x7a6a', eth_getLogs: [], eth_getTransactionReceipt: receipt,
    }, respond: ({ method, params }) => {
      if (method === 'eth_getBlockByNumber') return receiptBlock(params[0]);
      if (method !== 'eth_call') return;
      if (isHubGetter(params[0])) return hubWord;
      return (params[0] as { to: string }).to === AUTHOR ? word(KAS) : '0x';
    } }));
    const reads: unknown[] = [];
    let lifecycleReads = 0;
    const backup = trackServer(await startLoopbackRpc({ results: {
      eth_getTransactionReceipt: receipt, eth_getLogs: [],
    }, respond: ({ method, params }) => {
      if (method === 'eth_getBlockByNumber') return receiptBlock(params[0]);
      if (method !== 'eth_call') return;
      const tx = params[0] as { to: string; data: string };
      if (isHubGetter(tx)) return hubWord;
      if (tx.to === AUTHOR) { lifecycleReads += 1; return '0x' + '0'.repeat(63) + '2'; }
      if (tx.to === HUB) return '0x' + '0'.repeat(63) + (registered ? '2' : '3');
      if (tx.to !== KAS) return '0x';
      const fn = abi.parseTransaction(tx)!.name;
      if (fn === 'getMerkleRoots') {
        reads.push(params[1]);
        const history = [[AUTHOR, TX_HASH, 0n], [AUTHOR, root, 1n]];
        return abi.encodeFunctionResult(fn, [params[1] === '0xf' ? history.slice(0, 1) : history]);
      }
      return abi.encodeFunctionResult(fn, fn === 'getKnowledgeAssetUpdateContext'
        ? [2n, 1n, 10n, 2n, 100n, false, 1n] : [fn === 'getLatestMerkleRoot' ? root : AUTHOR]);
    } }));
    const a = track(new EVMChainAdapter(minimalConfig({ rpcUrl: primary.url, rpcUrls: [backup.url], staticNetwork: false })));
    const state = a as unknown as { contracts: Record<string, Contract> };
    const original = new Contract('0x0000000000000000000000000000000000000003', KAS_ABI);
    state.contracts.knowledgeAssetStorage = original;
    await withRpcRequestContext({ expectedChainId: 31337n }, async () => {
      expect(await a.verifyKAUpdate(TX_HASH, 1n, AUTHOR, { sealedLifecycleAddress: AUTHOR })).toMatchObject({
        verified: true, merkleRootCount: 2n, knowledgeAssetsContract: KAS,
      });
      expect(await a.resolveCanonicalFinalizationReceipt(TX_HASH, { includeKnowledgeAssetUpdates: true, sealedLifecycleAddress: AUTHOR }))
        .toMatchObject({ status: 'confirmed' });
      expect(reads).toEqual(['0x10', '0xf', '0x10', '0xf']);
      expect(lifecycleReads > 0).toBe(!registered);
      if (pruned) return;
      const proof = { receiptStorageAddress: KAS };
      const view = await a.readKnowledgeAssetVersionSnapshot(1n, proof);
      expect(view).toMatchObject({ rootCount: 2n, knowledgeAssetStorageAddress: KAS, latestRoot: root });
      expect(view?.knowledgeAssetStorageGeneration).toBeUndefined();
      expect(view?.receiptPinned).toBe(true);
      expect(await a.knowledgeAssetVersionSnapshotIsCurrent(1n, view!, proof)).toBe(true);
      expect(await a.knowledgeAssetVersionSnapshotIsCurrent(1n, view!, { receiptStorageAddress: HUB })).toBe(false);
      expect(await a.knowledgeAssetVersionSnapshotIsCurrent(1n, { ...view!, receiptPinned: undefined }, proof)).toBe(false);
    });
    expect(state.contracts.knowledgeAssetStorage).toBe(original);
    if (pruned) { expect(primary.hits('eth_call')).toBeGreaterThan(0); return; }
    // Chain validation alone must preserve V9 precedence, even with V10 history.
    const initialized = a as unknown as { initialized: boolean; providers: JsonRpcProvider[] };
    initialized.initialized = true;
    state.contracts.knowledgeAssetsStorage = legacy;
    state.contracts.knowledgeAssetStorage = new Contract(KAS, abi, initialized.providers[0]);
    await withRpcRequestContext({ expectedChainId: 31337n }, async () => {
      const result = await a.verifyKAUpdate(TX_HASH, 1n, AUTHOR);
      expect(result).toMatchObject({ verified: true, merkleRootCount: 2n });
      expect(result).not.toHaveProperty('knowledgeAssetsContract');
    });
    expect(primary.hits('eth_call')).toBe(0);
  });

  it.each([true, false])('does not confirm an update from root histories split between two endpoints (receipt block first=%s)', async first => {
    const abi = new Interface(loadAbi('DKGKnowledgeAssets'));
    const root = '0x' + '12'.repeat(32);
    const updated = abi.encodeEventLog(abi.getEvent('KnowledgeAssetUpdated')!, [1n, AUTHOR, 'update', root, 10n, 100n]);
    const receipt = { ...reverted, to: AUTHOR, status: '0x1', logs: [{
      ...updated, address: KAS, blockHash: BLOCK_HASH, blockNumber: '0x10',
      logIndex: '0x0', transactionHash: TX_HASH, transactionIndex: '0x0', removed: false,
    }] };
    const history = [[AUTHOR, TX_HASH, 0n], [AUTHOR, root, 1n]];
    const asked: unknown[] = [];
    /** An endpoint that holds the roots only at the listed blocks. */
    const endpoint = async (holds: string[]) => trackServer(await startLoopbackRpc({
      results: { eth_getTransactionReceipt: receipt },
      errorFor: ({ method, params }) => {
        if (method !== 'eth_call') return;
        asked.push(params[1]);
        return holds.includes(String(params[1])) ? undefined : { code: -32000, message: 'missing trie node' };
      },
      respond: ({ method, params }) => method === 'eth_getBlockByNumber' ? receiptBlock(params[0])
        : method === 'eth_call'
          ? abi.encodeFunctionResult('getMerkleRoots', [params[1] === '0xf' ? history.slice(0, 1) : history])
          : undefined,
    }));
    const adapter = (...[one, ...others]: LoopbackRpc[]) => {
      const a = track(new EVMChainAdapter(minimalConfig({ rpcUrl: one.url, rpcUrls: others.map(rpc => rpc.url) })));
      (a as unknown as { contracts: Record<string, Contract> }).contracts.knowledgeAssetStorage = new Contract(KAS, abi);
      return a;
    };
    const atReceipt = await endpoint(['0x10']);
    const before = await endpoint(['0xf']);
    const split = adapter(...(first ? [atReceipt, before] : [before, atReceipt]));
    const complete = adapter(atReceipt, before, await endpoint(['0x10', '0xf']));
    const options = { includeKnowledgeAssetUpdates: true, sealedLifecycleAddress: AUTHOR };
    await withRpcRequestContext({ expectedChainId: 31337n }, async () => {
      expect(await split.verifyKAUpdate(TX_HASH, 1n, AUTHOR, { sealedLifecycleAddress: AUTHOR })).toEqual({ verified: false });
      expect(await split.resolveCanonicalFinalizationReceipt(TX_HASH, options)).toEqual({ status: 'rejected' });
      // Both halves of the history were asked for, so neither refusal came before the reads.
      expect(asked).toEqual(expect.arrayContaining(['0x10', '0xf']));
      // One endpoint that holds both is enough.
      expect(await complete.verifyKAUpdate(TX_HASH, 1n, AUTHOR, { sealedLifecycleAddress: AUTHOR }))
        .toMatchObject({ verified: true, merkleRootCount: 2n });
      expect(await complete.resolveCanonicalFinalizationReceipt(TX_HASH, options)).toMatchObject({ status: 'confirmed' });
    });
  });

  it('control: a healthy 2-RPC adapter resolves chainId over real loopback providers', async () => {
    const primary = trackServer(await startLoopbackRpc());
    const backup = trackServer(await startLoopbackRpc());
    const a = track(new EVMChainAdapter(minimalConfig({ rpcUrl: primary.url, rpcUrls: [backup.url] })));

    const start = Date.now();
    await expect(a.getEvmChainId()).resolves.toBe(31337n);
    expect(Date.now() - start).toBeLessThan(10_000);
    // Two distinct endpoints really were wired (not deduped to one).
    expect(a.getRpcUrls()).toEqual([primary.url, backup.url]);
  });

  it('control: a single-RPC adapter resolves chainId over a real loopback provider', async () => {
    const only = trackServer(await startLoopbackRpc());
    const a = track(new EVMChainAdapter(minimalConfig({ rpcUrl: only.url })));
    await expect(a.getEvmChainId()).resolves.toBe(31337n);
    expect(only.hits('eth_chainId')).toBeGreaterThanOrEqual(1);
  });

  describe('caller-owned cancellation reaches concrete adapter reads', () => {
    it.each([undefined, 31337n])('aborts a cold chain-ID read before failover (seal %s)', async expectedChainId => {
      const primary = trackServer(await startLoopbackRpc({ hang: ['eth_chainId'] }));
      const backup = trackServer(await startLoopbackRpc());
      const adapter = track(new EVMChainAdapter(minimalConfig({ rpcUrl: primary.url, rpcUrls: [backup.url] })));
      const controller = new AbortController();
      const pending = withRpcRequestContext({ signal: controller.signal, expectedChainId }, () => adapter.getEvmChainId());
      try {
        await waitForRpc(primary, 'eth_chainId');
        controller.abort(createRpcTimeoutError('recovery deadline'));
        await expect(pending).rejects.toMatchObject({ code: 'RPC_TIMEOUT' });
        await waitForRpc(primary, 'eth_chainId', 'aborted');
        expect(backup.hits('eth_chainId')).toBe(0);
      } finally {
        controller.abort();
        await pending.catch(() => {});
      }
    });

    it('aborts a hung getLatestMerkleRoot eth_call at the HTTP socket', async () => {
      const rpc = trackServer(await startLoopbackRpc({ hang: ['eth_call'] }));
      const a = track(new EVMChainAdapter(minimalConfig({ rpcUrl: rpc.url })));
      const internal = a as unknown as {
        initialized: boolean;
        providers: JsonRpcProvider[];
        contracts: { knowledgeAssetStorage?: Contract };
      };
      internal.initialized = true;
      internal.contracts.knowledgeAssetStorage = new Contract(KAS, KAS_ABI, internal.providers[0]);

      const controller = new AbortController();
      const timeoutError = createRpcTimeoutError('authentication attempt timed out');
      const pending = a.getLatestMerkleRoot(1n, { signal: controller.signal });
      try {
        await waitForRpc(rpc, 'eth_call');
        controller.abort(timeoutError);
        await expect(pending).rejects.toMatchObject({ code: 'RPC_TIMEOUT' });
        await waitForRpc(rpc, 'eth_call', 'aborted');
      } finally {
        if (!controller.signal.aborted) controller.abort(timeoutError);
        await pending.catch(() => {});
      }
    });

    it('aborts the receipt block read during V1 publish provenance parsing', async () => {
      const kasInterface = new Interface(KAS_ABI);
      const created = kasInterface.encodeEventLog(
        kasInterface.getEvent('KnowledgeAssetCreated')!,
        [1n, AUTHOR, 'publish-op', `0x${'11'.repeat(32)}`, 1n, 1n, 2n, 1n, false],
      );
      const receipt = {
        blockHash: BLOCK_HASH,
        blockNumber: '0x10',
        contractAddress: null,
        cumulativeGasUsed: '0x5208',
        from: AUTHOR,
        gasPrice: '0x1',
        gasUsed: '0x5208',
        logs: [{
          address: KAS,
          blockHash: BLOCK_HASH,
          blockNumber: '0x10',
          data: created.data,
          logIndex: '0x0',
          removed: false,
          topics: created.topics,
          transactionHash: TX_HASH,
          transactionIndex: '0x0',
        }],
        logsBloom: `0x${'00'.repeat(256)}`,
        status: '0x1',
        to: KAS,
        transactionHash: TX_HASH,
        transactionIndex: '0x0',
        type: '0x2',
      };
      const rpc = trackServer(await startLoopbackRpc({
        results: { eth_getTransactionReceipt: receipt },
        hang: ['eth_getBlockByNumber'],
      }));
      const a = track(new EVMChainAdapter(minimalConfig({ rpcUrl: rpc.url })));
      const internal = a as unknown as {
        initialized: boolean;
        providers: JsonRpcProvider[];
        contracts: { knowledgeAssetStorage?: Contract };
      };
      internal.initialized = true;
      internal.contracts.knowledgeAssetStorage = new Contract(KAS, KAS_ABI, internal.providers[0]);

      const controller = new AbortController();
      const timeoutError = createRpcTimeoutError('authentication attempt timed out');
      const pending = a.resolvePublishByTxHash(TX_HASH, { signal: controller.signal });
      try {
        await waitForRpc(rpc, 'eth_getTransactionReceipt');
        await waitForRpc(rpc, 'eth_getBlockByNumber');
        controller.abort(timeoutError);
        await expect(pending).rejects.toMatchObject({ code: 'RPC_TIMEOUT' });
        await waitForRpc(rpc, 'eth_getBlockByNumber', 'aborted');
      } finally {
        if (!controller.signal.aborted) controller.abort(timeoutError);
        await pending.catch(() => {});
      }
    });
  });

  // ── TARGET (immediate failover) ──────────────────────────────────────────
  // UN-SKIP when R1 routes reads through the `RpcFailoverClient` read loop over
  // the bare providers AND multi-RPC sets per-endpoint retries = 0. On the CURRENT code
  // these are RED (the FallbackProvider read path does not immediately fail over
  // a fast 429), which is exactly the regression this gate locks. Verified
  // entrypoint: getEvmChainId() -> this.provider.getNetwork() (a "direct
  // this.provider.*" read in the locked read surface).
  // GATE-HAS-TEETH CHECK (QA, 2026-06-25): with this block un-skipped against the
  // current code, getEvmChainId() REJECTS with SERVER_ERROR in ~64ms while the
  // backup is healthy — i.e. no failover — so the first test fails exactly as a
  // regression gate should. It must flip GREEN once R1 lands; do not weaken it.
  describe('TARGET — immediate read failover (R1)', () => {
    it('raw fetch failure on a refused primary advances to the healthy backup', async () => {
      const backup = trackServer(await startLoopbackRpc());
      const a = track(new EVMChainAdapter(minimalConfig({
        rpcUrl: 'http://127.0.0.1:1',
        rpcUrls: [backup.url],
      })));

      const start = Date.now();
      await expect(a.getEvmChainId()).resolves.toBe(31337n);
      expect(backup.hits('eth_chainId')).toBeGreaterThanOrEqual(1);
      expect(Date.now() - start).toBeLessThan(2_000);
    });

    it('primary 429 on the read → served by the healthy backup, primary hit exactly once (no per-endpoint retry)', async () => {
      const primary = trackServer(await startLoopbackRpc({ throttle: ['eth_chainId'] }));
      const backup = trackServer(await startLoopbackRpc());
      const a = track(new EVMChainAdapter(minimalConfig({ rpcUrl: primary.url, rpcUrls: [backup.url] })));

      const start = Date.now();
      // The read is served by the backup despite the primary 429ing it.
      await expect(a.getEvmChainId()).resolves.toBe(31337n);
      const elapsed = Date.now() - start;

      // Immediate: the primary's eth_chainId is attempted exactly ONCE (no 5×
      // same-endpoint backoff before failing over) and the whole read is fast.
      expect(primary.hits('eth_chainId')).toBe(1);
      expect(backup.hits('eth_chainId')).toBeGreaterThanOrEqual(1);
      expect(elapsed).toBeLessThan(2_000);
    });

    it('all endpoints 429 → surfaces RPC_ENDPOINTS_EXHAUSTED (retryable), one attempt per endpoint', async () => {
      const primary = trackServer(await startLoopbackRpc({ throttle: ['eth_chainId'] }));
      const backup = trackServer(await startLoopbackRpc({ throttle: ['eth_chainId'] }));
      const a = track(new EVMChainAdapter(minimalConfig({ rpcUrl: primary.url, rpcUrls: [backup.url] })));

      const start = Date.now();
      await expect(a.getEvmChainId()).rejects.toMatchObject({ code: 'RPC_ENDPOINTS_EXHAUSTED' });
      expect(Date.now() - start).toBeLessThan(3_000);
      // Exactly one attempt per endpoint per pass (no 5× per-endpoint retry).
      expect(primary.hits('eth_chainId')).toBe(1);
      expect(backup.hits('eth_chainId')).toBe(1);
    });
  });

  // Direct unit of the extracted read-failover primitive (#1336): the
  // `RpcFailoverClient.read` loop advances on a retryable error and serves from
  // the next provider — the read-side mirror of the write loops. Driven over the
  // adapter's REAL constructed providers + URLs (PLAN §0 D7) so the end-to-end
  // immediacy property (boundedRetryFetchRequest(url,0), no per-endpoint backoff)
  // is still asserted against real JsonRpcProviders.
  describe('TARGET — RpcFailoverClient.read primitive (R1, #1336)', () => {
    it('advances to the next provider on a retryable error and serves its result', async () => {
      const primary = trackServer(await startLoopbackRpc({ throttle: ['eth_getCode'] }));
      const backup = trackServer(await startLoopbackRpc());
      const a = track(new EVMChainAdapter(minimalConfig({ rpcUrl: primary.url, rpcUrls: [backup.url] })));

      // Construct the module over the adapter's bare constructed providers (the
      // multi-RPC retries=0 wiring rides along) — exactly the endpoint thunk the
      // adapter uses, mapping its providers↔rpcUrls into RpcEndpoint pairs at call
      // time (liveness). The read family never signs, so the callback throws if
      // ever reached.
      const client = new RpcFailoverClient(
        () => (a as unknown as { providers: JsonRpcProvider[] }).providers.map(
          (provider, i) => ({ providerForRequest: async () => provider, rpcUrl: a.getRpcUrls()[i] }),
        ),
        () => a.chainId,
      );

      const code = await client.read('getCode', (p) => p.getCode(HUB));
      expect(code).toBe('0x1234');
      // Immediate: the throttled primary's eth_getCode is attempted exactly ONCE
      // (no 5× same-endpoint backoff before failing over), proving the
      // boundedRetryFetchRequest(url, 0) no-backoff wiring end-to-end.
      expect(primary.hits('eth_getCode')).toBe(1);
      expect(backup.hits('eth_getCode')).toBeGreaterThanOrEqual(1);
    });
  });

  // T6: read failover is OBSERVABLE and HOST-ONLY (no key leak) + bumps the
  // process-wide /api/status counters. The rpc-failover-log unit test already
  // proves rpcHost/noteRpcFailover are host-only in isolation; this proves the
  // READ failover path actually routes through that logger end-to-end — the
  // read-side W3 observability the old code lacked (logging was "WRITE failover
  // only"). Part of the same hard S1-acceptance gate (un-skip with the others).
  describe('TARGET — read failover observability is host-only (R1, T6)', () => {
    beforeEach(() => { _resetRpcFailoverStatsForTest(); });
    afterEach(() => { _resetRpcFailoverStatsForTest(); });

    it('a real read failover logs HOST-ONLY (no URL/key) and increments the failover counter', async () => {
      // Primary URL carries a fake API-key path; the host-only logger must never
      // emit it. The loopback server ignores the path and 429s the read.
      const primary = trackServer(await startLoopbackRpc({ throttle: ['eth_chainId'] }));
      const backup = trackServer(await startLoopbackRpc());
      const primaryWithKey = `${primary.url}/v1/SECRET-API-KEY-abc123`;
      const a = track(new EVMChainAdapter(minimalConfig({ rpcUrl: primaryWithKey, rpcUrls: [backup.url] })));

      const warnings: string[] = [];
      const origWarn = console.warn;
      console.warn = ((...args: unknown[]) => { warnings.push(String(args[0])); }) as typeof console.warn;
      try {
        await expect(a.getEvmChainId()).resolves.toBe(31337n);
      } finally {
        console.warn = origWarn;
      }

      // A failover line was emitted, host-only: contains the loopback host but
      // NEVER the scheme or the API key embedded in the configured URL.
      const failoverLines = warnings.filter((w) => w.includes('RPC failover'));
      expect(failoverLines.length).toBeGreaterThanOrEqual(1);
      const joined = failoverLines.join('\n');
      expect(joined).toContain('127.0.0.1');
      expect(joined).not.toContain('SECRET-API-KEY');
      expect(joined).not.toContain('://');

      // Process-wide /api/status counters recorded the read failover, host-only.
      const stats = getRpcFailoverStats();
      expect(stats.failovers).toBeGreaterThanOrEqual(1);
      const hosts = Object.keys(stats.byEndpointHost);
      expect(hosts.some((h) => h.startsWith('127.0.0.1'))).toBe(true);
      expect(hosts.every((h) => !h.includes('SECRET-API-KEY') && !h.includes('://'))).toBe(true);
    });
  });
});
