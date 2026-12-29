import { ethers } from 'ethers';
import { vi } from 'vitest';
import { ExactBatchResponderRefusal, type OperationContext } from '@origintrail-official/dkg-core';
import type { ChainAdapter } from '@origintrail-official/dkg-chain';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { ContextGraphResolveMethods } from '../../src/dkg-agent-cg-resolve.js';
import { buildSyncRequestEnvelope } from '../../src/sync/auth/request-build.js';
import { SyncVerifyWorker } from '../../src/sync-verify-worker.js';
import { registerSyncHandler, type ExperimentalExactBatchResponderResources } from '../../src/sync/responder/sync-handler.js';
import { createExactBatchResponderBinding } from '../../src/sync/responder/exact-batch-stream.js';
import { consumeExactBatchVerifiedSession, exactBatchStartFrame, type ExactBatchAgentSession } from '../../src/sync/requester/exact-batch-stream.js';
import { authenticateVerifiedGraphScopedAsset, materializeVerifiedGraphScopedAsset } from '../../src/sync/requester/graph-scoped-materialization.js';
import { EXACT_BATCH_FRAME_KIND as K, decodeExactBatchFrames, encodeExactBatchFrame, type ExactBatchFrame } from '../../src/sync/exact-batch-stream-contract.js';
import { publicAssetsInStore, type CountWrites } from './public-assets-in-store.js';

/** Module integration fixture, not a live-chain or encrypted-network benchmark. */
export async function fixture(assetCount = 10, rows = 2000, countWrites?: CountWrites) {
  const assets = await publicAssetsInStore(assetCount, rows, countWrites), { contextGraphId, items, backing, store } = assets, target = new OxigraphStore();
  const reads: string[] = [], query = store.query.bind(store);
  vi.spyOn(store, 'query').mockImplementation(async (sparql, options) => { reads.push(options?.source ?? 'unknown'); return query(sparql, options); });
  const parse = vi.fn((bytes: Uint8Array) => ContextGraphResolveMethods.prototype.parseSyncRequest.call({
    parsePipeDelimitedSyncRequest: ContextGraphResolveMethods.prototype.parsePipeDelimitedSyncRequest,
  } as never, bytes));
  const publicAgent = { keepsContextGraphLocally: () => false, isPrivateContextGraph: vi.fn(async () => false) };
  // The real normal authorizer intentionally allows public CG reads. A signed
  // START uses the real digest/builder, not a synthetic authorize()=>true port.
  const authorize = vi.fn((request, peer, options) => ContextGraphResolveMethods.prototype.authorizeSyncRequest.call(publicAgent as never, request, peer, options));
  const authority = vi.fn(async (cg: string): Promise<'public' | 'non-public' | 'unavailable'> =>
    cg === contextGraphId ? 'public' : 'non-public');
  const withheld = vi.fn((_cg: string) => false);
  let resources!: ExperimentalExactBatchResponderResources;
  let legacyHandler!: (bytes: Uint8Array, peer: string, options?: { signal?: AbortSignal }) => Promise<Uint8Array>;
  registerSyncHandler({ register: (_protocol, handler) => { legacyHandler = handler; }, protocolSync: '/fixture/legacy-sync', syncDeniedResponse: 'denied', syncPageSize: 500,
    sharedMemoryTtlMs: 0, store, peerId: 'source', parseSyncRequest: parse, authorizeSyncRequest: authorize, logWarn: () => {}, logDebug: () => {},
    contextGraphPriorities: { [contextGraphId]: 100 }, onExperimentalExactBatchResources: captured => { resources = captured; } });
  const exportCache = resources.exportCache;
  const exportCounts: number[] = [];
  const payloadSizes: Array<{ plain: number; encoded: number }> = [];
  const responderStage = vi.fn((_stage: string, _assetIndex: number, _durationMs: number, _context: OperationContext) => {});
  const responderFallback = vi.fn((_reason: string, _assetIndex: number, _context: unknown, _budgetReason?: string) => {});
  // The exact SAME legacy cache and admission limiter guard this binding.
  const binding = createExactBatchResponderBinding({ localPeerId: 'source', store, exportCache, parseSyncRequest: parse, authorizeSyncRequest: authorize, resolvePublicContextGraphAuthority: authority, servingWithheld: withheld,
    admission: resources, onStage: responderStage, onFallback: responderFallback,
    onExport: (_index, count) => exportCounts.push(count),
    onPayload: (_index, plain, encoded) => payloadSizes.push({ plain, encoded }) });
  const wallet = ethers.Wallet.createRandom();
  const signed = await buildSyncRequestEnvelope({ contextGraphId, offset: 0, limit: 500, includeSharedMemory: false, targetPeerId: 'source', requesterPeerId: 'requester',
    phase: 'data', assetUals: items.map(item => item.ual), needsAuth: true, getIdentityId: async () => 1n,
    computeSyncDigest: (...args) => ContextGraphResolveMethods.prototype.computeSyncDigest.call({} as never, ...args),
    signMessage: async digest => { const signature = ethers.Signature.from(await wallet.signMessage(digest)); return { r: ethers.getBytes(signature.r), vs: ethers.getBytes(signature.yParityAndS) }; },
  });
  const byId = new Map(items.map(item => [item.kaId, item]));
  const chainReads: string[] = [];
  // Deterministic canonical chain views are the sole authority fixture here.
  const chain = { chainId: 'hardhat:31337',
    getLatestMerkleRoot: async (id: bigint) => { chainReads.push('root'); return byId.get(id)!.root; },
    getMerkleRootCount: async (_id: bigint) => { chainReads.push('version'); return 1n; },
    getKAContextGraphId: async (_id: bigint) => { chainReads.push('CG'); return 14n; },
  } as unknown as ChainAdapter;
  const worker = new SyncVerifyWorker();
  const applied: string[] = [];
  const receiver = { contextGraphId, assetUals: items.map(item => item.ual), ctx: { operationId: 'batch-fixture', operationName: 'sync' },
    parseAndFilter: worker.parseAndFilter.bind(worker),
    processDurableBatchInWorker: async (data, meta, _ctx, accept, mode) => worker.processDurableBatch(data, meta, accept, mode),
    authenticationDeadline: () => Date.now() + 30_000,
    storeGraphScopedAsset: async ({ asset, signal }) => {
      const authenticated = await authenticateVerifiedGraphScopedAsset(chain, asset, async (cg, id) => cg === contextGraphId && id === 14n, new Date(), { signal });
      const outcome = await materializeVerifiedGraphScopedAsset({ store: target, asset: authenticated.asset, options: { signal } });
      if (outcome === 'applied') applied.push(asset.ual); return outcome;
    },
  } satisfies Parameters<typeof consumeExactBatchVerifiedSession>[1];
  return { items, contextGraphId, backing, store, target, binding, signed, receiver, reads, chainReads, applied, exportCache, authorize, parse, authority, withheld, resources, legacyHandler, exportCounts, payloadSizes, responderStage, responderFallback,
    async close() { await worker.close(); vi.restoreAllMocks(); await assets.close(); await target.close(); } };
}

/** Actual byte codec with adversarial physical chunk boundaries; no network claim. */
export function duplex(assetUals: readonly string[], transform?: (frame: ExactBatchFrame) => ExactBatchFrame) {
  const controller = new AbortController();
  const sent: ExactBatchFrame[][] = [[], []];
  function pipe() {
    const queue: Uint8Array[] = []; let wake: (() => void) | undefined;
    controller.signal.addEventListener('abort', () => wake?.(), { once: true });
    return { push(bytes: Uint8Array) { for (let offset = 0; offset < bytes.length; offset += 31_337) queue.push(bytes.slice(offset, offset + 31_337)); wake?.(); wake = undefined; },
      async *source() { while (true) { controller.signal.throwIfAborted(); if (queue.length) yield queue.shift()!; else await new Promise<void>(resolve => { wake = resolve; }); } } };
  }
  const pipes = [pipe(), pipe()];
  const sessions = [0, 1].map(index => {
    const decoded = decodeExactBatchFrames(pipes[index]!.source(), { signal: controller.signal });
    return { windowSize: 2, signal: controller.signal, assetUals,
      async next() { const result = await decoded.next(); return result.done ? undefined : result.value; },
      async send(input: ExactBatchFrame) { controller.signal.throwIfAborted(); const outgoing = index === 1 && transform ? transform(input) : input; sent[index]!.push(outgoing); pipes[1 - index]!.push(encodeExactBatchFrame(outgoing)); },
    } satisfies ExactBatchAgentSession;
  });
  return { client: sessions[0]!, server: sessions[1]!, sent, abort(cause?: unknown) { controller.abort(cause ?? new Error('Fixture complete')); } };
}

export async function run(f: Awaited<ReturnType<typeof fixture>>, wire = duplex(f.receiver.assetUals), receiver = f.receiver) {
  await wire.client.send(exactBatchStartFrame(f.signed));
  const request = await wire.server.next(); if (!request) throw new Error('START absent');
  const authorized = await f.binding.authorizeRequest(request.payload.slice(), 'requester', wire.server.signal);
  // The real registration in Core serializes typed refusals after the Agent
  // binding returns. Preserve that boundary in this byte-codec fixture.
  const sender = f.binding.respond(authorized.context, wire.server, 'requester').catch(async (error: unknown) => {
    if (!(error instanceof ExactBatchResponderRefusal)) throw error;
    await wire.server.send({ kind: K.REFUSE, assetIndex: 255, sequence: 0,
      payload: new TextEncoder().encode(error.refusal) });
  });
  const consumer = consumeExactBatchVerifiedSession(wire.client, receiver);
  try { return await Promise.all([sender, consumer]); } catch (error) {
    wire.abort(error); const settled = await Promise.allSettled([sender, consumer]);
    if (settled[1]!.status === 'rejected') throw settled[1]!.reason;
    throw error;
  }
}
