/**
 * PR #716 audit cluster **C** — agent-side wiring of the structured
 * ACK identity verifier introduced in PR #711.
 *
 * Where the wiring lives:
 *   `packages/agent/src/dkg-agent.ts:19161-19236` (`createV10ACKProvider`).
 *
 * The agent's job is to translate the chain adapter's verifier shape
 * into the `ACKCollector` deps shape. Two non-trivial pieces:
 *
 *   1. `verifyIdentityDetailed` — wired only when the chain adapter
 *      implements `verifyACKIdentityDetailed`. The closure wraps the
 *      adapter call in a `try/catch` and translates a thrown error
 *      into `{ valid: false, reason: 'rpc-error' }`. Without this
 *      translation, a flaky / rate-limited / filter-expired RPC
 *      surfaces in the ACK log as a definitive key-not-registered
 *      rejection — exactly the 90-minute diagnostic dead-end PR #711
 *      was opened to fix.
 *
 *   2. `verifyIdentity` (legacy boolean) — kept as a fallback for
 *      adapters that don't (yet) implement the structured method.
 *      The legacy wrapper also try/catches and swallows to `false`
 *      to preserve the pre-PR-#711 contract.
 *
 * Existing coverage:
 *   - `packages/publisher/test/v10-ack-edge-cases.test.ts` covers
 *     the **collector-side** consumption of these deps (3 tests on
 *     `verifyIdentityDetailed`).
 *   - The **agent-side wiring** that produces those deps had ZERO
 *     direct coverage — a refactor that drops the `rpc-error`
 *     translation or stops wiring the detailed verifier would
 *     re-introduce the pre-PR-#711 diagnostic conflation silently.
 *
 * This file pins the agent-side closures by intercepting the
 * `ACKCollector` constructor (via `vi.mock`) so we can capture the
 * exact deps the agent hands it, then invoking those deps with
 * controlled chain behaviours.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import {
  AUTHOR_SCHEME_VERSION_V1,
  GRAPH_KA_CONTENT_SCOPE_VERSION,
  MemoryLayer,
  PROTOCOL_STORAGE_ACK,
  PROTOCOL_STORAGE_ACK_V2,
  PROTOCOL_STORAGE_UPDATE_ACK_V2,
  buildUpdateAuthorAttestationTypedData,
  contextGraphDataUri,
  contextGraphMetaUri,
  createGraphKnowledgeAssetScope,
  decodeKAUpdateRequest,
  knowledgeAssetLayerGraphUri,
} from '@origintrail-official/dkg-core';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
// Codex review feedback: the chain package exports the verifier
// result type as `VerifyACKIdentityResult`; `ACKVerifyResult` is the
// publisher-side mirror (same shape, different export site).
import type { VerifyACKIdentityResult } from '@origintrail-official/dkg-chain';
import type {
  V10ACKProviderObject,
  V10UpdateACKProvider,
} from '@origintrail-official/dkg-publisher';
import {
  computeFlatKCRootV10,
  resolveStorageAckTiming,
  skolemizeKnowledgeAssetParts,
} from '@origintrail-official/dkg-publisher';
import { DKGAgent } from '../src/index.js';
import { PeerCapabilityRegistry } from '../src/p2p/peer-capability.js';
import type { AgentWorkLifetime } from '../src/agent-work-lifetime.js';

/**
 * Capture every `ACKCollector` constructor call so each test can
 * inspect the exact deps the agent wired. Cleared in `beforeEach`.
 */
const capturedAckCollectorDeps: unknown[] = [];
const capturedStorageACKHandlerConfigs: unknown[] = [];
const capturedPublishCollectParams: unknown[] = [];
const capturedUpdateCollectParams: unknown[] = [];
let publishCollectHook: (() => Promise<{ acks: [] }>) | undefined;
let updateCollectHook: (() => Promise<{ acks: [] }>) | undefined;

vi.mock('@origintrail-official/dkg-publisher', async () => {
  const actual = await vi.importActual<typeof import('@origintrail-official/dkg-publisher')>(
    '@origintrail-official/dkg-publisher',
  );
  return {
    ...actual,
    // Replace the `ACKCollector` class with a tiny capture stand-in.
    // We don't need its full behaviour for these wiring tests — the
    // agent only constructs it; the actual `collect()` only runs on
    // publish, which isn't exercised here.
    ACKCollector: class CapturingACKCollector {
      constructor(deps: unknown) {
        capturedAckCollectorDeps.push(deps);
      }
      // Capture calls made through the returned provider closures so wiring
      // tests can pin the agent-side validation boundary as well as deps.
      async collect(params: unknown): Promise<{ acks: [] }> {
        capturedPublishCollectParams.push(params);
        if (publishCollectHook) return publishCollectHook();
        return { acks: [] };
      }
      async collectUpdate(params: unknown): Promise<{ acks: [] }> {
        capturedUpdateCollectParams.push(params);
        if (updateCollectHook) return updateCollectHook();
        return { acks: [] };
      }
    },
    StorageACKHandler: class CapturingStorageACKHandler {
      constructor(_store: unknown, config: unknown) {
        capturedStorageACKHandlerConfigs.push(config);
      }
      async handler(): Promise<Uint8Array> {
        return new Uint8Array([1]);
      }
      async updateHandler(): Promise<Uint8Array> {
        return new Uint8Array([2]);
      }
    },
  };
});

/**
 * Shape the agent passes to the (now-mocked) `ACKCollector`
 * constructor. We only assert on the two verifier callbacks here.
 */
interface ACKCollectorDepsCapture {
  sendP2P?: (peerId: string, protocol: string, data: Uint8Array) => Promise<Uint8Array>;
  getConnectedCorePeers?: (protocol?: string) => string[] | Promise<string[]>;
  verifyIdentity?: (recoveredAddress: string, identityId: bigint, options?: { signal?: AbortSignal }) => Promise<boolean>;
  verifyIdentityDetailed?: (
    recoveredAddress: string,
    identityId: bigint, options?: { signal?: AbortSignal },
  ) => Promise<VerifyACKIdentityResult>;
}

interface StorageACKHandlerConfigCapture {
  onSignerUnregistered?: () => void;
  isCgCurated?: (cgId: string, swmGraphId?: string) => Promise<boolean | null>;
  ensureVmPromotion?: (request: {
    contextGraphId: string;
    swmGraphId?: string;
    operation: 'publish' | 'update';
  }) => Promise<{ ok: boolean; code?: string; message?: string }>;
  onPriorVersionAwaitingPromotion?: (request: unknown) => void;
  readKnowledgeAssetRootCount?: (kaUal: string, signal?: AbortSignal) => Promise<bigint>;
}

/**
 * Reach into the agent's `private createV10ACKProvider(cgId)` so the
 * ACK collector is actually constructed and its deps are captured.
 *
 * Also stub the two start-time fields (`router`, `gossip`) the
 * `createV10ACKProvider` guard checks — without a real `start()` they
 * are `undefined`/null, and the function would short-circuit at the
 * very first `if (!this.router || !this.gossip) return undefined;`
 * without ever constructing an `ACKCollector`.
 */
interface ProviderInternals {
  peerId: string;
  createV10ACKProvider(cgId: string): unknown;
  getACKCandidatePeers(protocol?: string): string[];
  createV10UpdateACKProvider(cgId: string): unknown;
  createACKTransportFactory(options?: {
    sendTimeoutMs?: number;
    log?: (message: string) => void;
  }): () => {
    sendP2P(peerId: string, protocol: string, data: Uint8Array): Promise<Uint8Array>;
    getConnectedCorePeers(protocol?: string): string[] | Promise<string[]>;
  };
  router: unknown;
  gossip: unknown;
  messenger: unknown;
  config: {
    storageAckTiming: {
      handlerDeadlineMs: number;
      sendTimeoutMs: number;
      maxConcurrentCollections: number;
    };
    ackHandlerDeadlineMs?: number;
    ackSendTimeoutMs?: number;
    ackCandidatePeerIds?: string[];
    nodeRole?: string;
  };
  chain: MockChainAdapter & {
    verifyACKIdentity?: (recoveredAddress: string, identityId: bigint, options?: { signal?: AbortSignal }) => Promise<boolean>;
    verifyACKIdentityDetailed?: (
      recoveredAddress: string,
      identityId: bigint, options?: { signal?: AbortSignal },
    ) => Promise<VerifyACKIdentityResult>;
  };
  node: {
    peerId: string;
    libp2p: {
      getPeers(): Array<{ toString(): string }>;
      getConnections?(): Array<{ remotePeer: { toString(): string } }>;
    };
  };
  peerCapabilityRegistry: PeerCapabilityRegistry;
  storageAckHandlerRegistered: boolean;
  storageAckEndpoint: {
    dispatch(protocol: string, data: Uint8Array, peerId: string, signal?: AbortSignal): Promise<Uint8Array>;
  } | null;
  networkAdmissionCoordinator: {
    enabled: boolean;
    isAcceptedPeer(peerId: string): boolean;
    isRejectedPeer(peerId: string): boolean;
    verifiedSameNetworkPeerIds(): ReadonlySet<string>;
    preflightPeerAdmission(
      peerIds: Iterable<string>,
      ctx: unknown,
      options?: { maxConcurrency?: number },
    ): Promise<{ checked: number; admitted: number; unresolved: number }>;
  };
}

async function bootProviderAgent(options: Record<string, unknown> = {}): Promise<{ agent: DKGAgent; internals: ProviderInternals }> {
  const chain = new MockChainAdapter();
  const agent = await DKGAgent.create({
    name: 'ACKProviderWiringTest',
    chainAdapter: chain,
    ...options,
  });
  const internals = agent as unknown as ProviderInternals;
  // The guards at the top of `createV10ACKProvider` only check
  // truthiness, not type. Pass empty objects so the function reaches
  // the `new ACKCollector(...)` call site.
  internals.router = { probeProtocol: async () => 'unsupported' };
  internals.gossip = { publish: async () => undefined };
  // Unconditionally override `node` — the real `DKGNode` getter
  // throws on access before `start()` is called, so even the
  // existence check `!internals.node.libp2p` blows up. Provide a
  // structurally-typed stub that satisfies the `getConnectedCorePeers`
  // callback's `this.node.libp2p.getPeers()` call without spinning
  // libp2p.
  (internals as { node: { peerId: string; libp2p: { getPeers(): unknown[] } } }).node = {
    peerId: 'local-core',
    libp2p: { getPeers: () => [] },
  };
  return { agent, internals };
}

describe('DKGAgent.createV10ACKProvider — structured ACK verifier wiring (PR #711)', () => {
  let agent: DKGAgent | null = null;

  beforeEach(() => {
    capturedAckCollectorDeps.length = 0;
    capturedStorageACKHandlerConfigs.length = 0;
    capturedPublishCollectParams.length = 0;
    capturedUpdateCollectParams.length = 0;
    publishCollectHook = undefined;
    updateCollectHook = undefined;
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    if (agent) {
      await agent.stop().catch(() => undefined);
      agent = null;
    }
    vi.restoreAllMocks();
  });

  it('chain exposes verifyACKIdentityDetailed: agent wires verifyIdentityDetailed AND translates thrown errors to {valid: false, reason: "rpc-error"}', async () => {
    const boot = await bootProviderAgent();
    agent = boot.agent;
    const internals = boot.internals;

    // Make the chain's structured verifier THROW — the pre-PR-#711
    // contract was that the agent's try/catch returned `false`,
    // which the collector logged as the same "not registered"
    // string as a definitive identity rejection. PR #711's fix is
    // that the agent translates the throw into the dedicated
    // `'rpc-error'` reason so operators can act on it.
    internals.chain.verifyACKIdentityDetailed = async (): Promise<VerifyACKIdentityResult> => {
      throw new Error('synthetic RPC outage — filter expired');
    };

    internals.createV10ACKProvider('test-cg');

    expect(capturedAckCollectorDeps).toHaveLength(1);
    const deps = capturedAckCollectorDeps[0] as ACKCollectorDepsCapture;
    expect(deps.verifyIdentityDetailed).toBeTypeOf('function');

    const verdict = await deps.verifyIdentityDetailed!(
      '0xabCDeF0123456789abcDef0123456789AbCdef01',
      42n,
    );
    expect(verdict).toEqual({ valid: false, reason: 'rpc-error' });
  });

  it('chain exposes verifyACKIdentityDetailed: agent forwards a definitive {valid: false, reason: "key-not-registered"} verdict UNCHANGED', async () => {
    // The wrapper must not corrupt definitive verdicts — only
    // translate THROWS into rpc-error. If a refactor accidentally
    // started squashing reason fields to undefined, operators would
    // lose the ability to act on the specific failure mode.
    const boot = await bootProviderAgent();
    agent = boot.agent;
    const internals = boot.internals;

    internals.chain.verifyACKIdentityDetailed = async (): Promise<VerifyACKIdentityResult> => ({
      valid: false,
      reason: 'key-not-registered' as const,
    });

    internals.createV10ACKProvider('test-cg');

    const deps = capturedAckCollectorDeps[0] as ACKCollectorDepsCapture;
    const verdict = await deps.verifyIdentityDetailed!(
      '0xabCDeF0123456789abcDef0123456789AbCdef01',
      42n,
    );
    expect(verdict).toEqual({ valid: false, reason: 'key-not-registered' });
  });

  it('chain exposes only the boolean verifyACKIdentity (no structured method): agent wires verifyIdentity, leaves verifyIdentityDetailed undefined; the legacy wrapper swallows throws to false', async () => {
    // Backward-compat path. The collector falls back to its legacy
    // log line "Signer X not registered for identity Y" when only
    // the boolean callback is provided, so the wiring difference
    // is observable end-to-end.
    const boot = await bootProviderAgent();
    agent = boot.agent;
    const internals = boot.internals;

    // Strip the structured method so the `typeof === 'function'`
    // guard reads false and the agent skips wiring it.
    (internals.chain as { verifyACKIdentityDetailed?: unknown }).verifyACKIdentityDetailed =
      undefined;
    // Make the boolean verifier throw, so we can assert the legacy
    // wrapper translates the throw to `false` rather than letting
    // it propagate.
    internals.chain.verifyACKIdentity = async (): Promise<boolean> => {
      throw new Error('synthetic RPC outage on legacy path');
    };

    internals.createV10ACKProvider('test-cg');

    const deps = capturedAckCollectorDeps[0] as ACKCollectorDepsCapture;
    expect(deps.verifyIdentityDetailed).toBeUndefined();
    expect(deps.verifyIdentity).toBeTypeOf('function');

    const verdict = await deps.verifyIdentity!(
      '0xabCDeF0123456789abcDef0123456789AbCdef01',
      42n,
    );
    expect(verdict).toBe(false);
  });

  it('rejects invalid target chain IDs before ACK preflight with the existing publish/update errors', async () => {
    const boot = await bootProviderAgent();
    agent = boot.agent;
    const publish = boot.internals.createV10ACKProvider('source-swm-name') as V10ACKProviderObject;
    const update = boot.internals.createV10UpdateACKProvider('source-swm-name') as V10UpdateACKProvider;
    const preflight = vi.spyOn(boot.internals.chain, 'getEvmChainId');
    const root = new Uint8Array(32);
    for (const [contextGraphId, detail] of [
      ['not-a-chain-id', "a numeric on-chain context graph id; got 'not-a-chain-id'."],
      ['1.5', "a numeric on-chain context graph id; got '1.5'."],
      ['0', 'a positive on-chain context graph id; got 0.'],
      ['-1', 'a positive on-chain context graph id; got -1.'],
      ['', 'a positive on-chain context graph id; got 0.'],
    ]) {
      await expect(publish({ contextGraphId, merkleRoot: root, kaCount: 1, rootEntities: [],
        publicByteSize: 1n, merkleLeafCount: 1, ackMode: { kind: 'public' } }))
        .rejects.toMatchObject({ message: `V10 ACK collection requires ${detail} `
          + 'Register the CG on-chain via ContextGraphs.createContextGraph first.' });
      await expect(update({ contextGraphId, kaId: 1n, preUpdateMerkleRootCount: 1n,
        newMerkleRoot: root, newByteSize: 1n, newTokenAmount: 1n, mintAmount: 0n,
        burnTokenIds: [], newMerkleLeafCount: 1 }))
        .rejects.toMatchObject({ message: `V10 UPDATE ACK collection requires ${detail}` });
    }
    expect(preflight).not.toHaveBeenCalled();
    expect(capturedPublishCollectParams).toEqual([]);
    expect(capturedUpdateCollectParams).toEqual([]);
  });

  it('keeps native BigInt target parsing and forwards the separate nonnumeric SWM name unchanged', async () => {
    const boot = await bootProviderAgent();
    agent = boot.agent;
    const publish = boot.internals.createV10ACKProvider('source-swm-name') as V10ACKProviderObject;
    const update = boot.internals.createV10UpdateACKProvider('source-swm-name') as V10UpdateACKProvider;
    const root = new Uint8Array(32);
    const swmGraphId = 'source-swm-name/registered-subgraph';
    for (const [contextGraphId, expected] of [
      ['42', 42n], ['0x2a', 42n], [' 42 ', 42n], ['+42', 42n], ['0042', 42n],
      ['9007199254740993', 9007199254740993n],
    ] as const) {
      await expect(publish({ contextGraphId, swmGraphId, merkleRoot: root, kaCount: 1, rootEntities: [],
        publicByteSize: 1n, merkleLeafCount: 1, ackMode: { kind: 'public' } })).resolves.toEqual([]);
      await expect(update({ contextGraphId, swmGraphId, kaId: 1n, preUpdateMerkleRootCount: 1n,
        newMerkleRoot: root, newByteSize: 1n, newTokenAmount: 1n, mintAmount: 0n,
        burnTokenIds: [], newMerkleLeafCount: 1 })).resolves.toEqual([]);
      expect(capturedPublishCollectParams.at(-1)).toMatchObject({ contextGraphId: expected, swmGraphId });
      expect(capturedUpdateCollectParams.at(-1)).toMatchObject({ contextGraphId: expected, swmGraphId });
    }
  });

  it('allows zero public Merkle leaves only for curated publish and update ACK modes', async () => {
    const boot = await bootProviderAgent();
    agent = boot.agent;
    const internals = boot.internals;
    const publishProvider = internals.createV10ACKProvider('test-cg') as V10ACKProviderObject;
    const updateProvider = internals.createV10UpdateACKProvider('test-cg') as V10UpdateACKProvider;
    const root = new Uint8Array(32);

    await expect(publishProvider({
      merkleRoot: root,
      contextGraphId: '42',
      kaCount: 1,
      rootEntities: [],
      publicByteSize: 1n,
      merkleLeafCount: 0,
      stagingQuads: new Uint8Array([1]),
      ackMode: {
        kind: 'curated-catalog',
        catalogCommitment: { catalogRoot: root, catalogLeafCount: 1 },
      },
    })).resolves.toEqual([]);
    await expect(updateProvider({
      kaId: 1n,
      contextGraphId: '42',
      preUpdateMerkleRootCount: 1n,
      newMerkleRoot: root,
      newByteSize: 1n,
      newTokenAmount: 1n,
      mintAmount: 0n,
      burnTokenIds: [],
      newMerkleLeafCount: 0,
      isEncryptedPayload: true,
    })).resolves.toEqual([]);

    expect(capturedPublishCollectParams).toHaveLength(1);
    expect(capturedUpdateCollectParams).toHaveLength(1);
    await expect(publishProvider({
      merkleRoot: root,
      contextGraphId: '42',
      kaCount: 1,
      rootEntities: [],
      publicByteSize: 0n,
      merkleLeafCount: 0,
      ackMode: { kind: 'public' },
    })).rejects.toThrow('zero is valid only for curated-catalog ACKs');
    await expect(updateProvider({
      kaId: 1n,
      contextGraphId: '42',
      preUpdateMerkleRootCount: 1n,
      newMerkleRoot: root,
      newByteSize: 0n,
      newTokenAmount: 1n,
      mintAmount: 0n,
      burnTokenIds: [],
      newMerkleLeafCount: 0,
    })).rejects.toThrow('zero is valid only for curated encrypted updates');
  });

  it('runs one StorageACK collection at a time by default', async () => {
    const boot = await bootProviderAgent();
    agent = boot.agent;
    const provider = boot.internals.createV10ACKProvider('test-cg') as V10ACKProviderObject;
    let entered = 0;
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>((resolve) => { releaseFirst = resolve; });
    publishCollectHook = async () => {
      entered += 1;
      if (entered === 1) await firstBlocked;
      return { acks: [] };
    };
    const input = {
      merkleRoot: new Uint8Array(32).fill(0x11),
      contextGraphId: '42',
      kaCount: 1,
      rootEntities: [],
      publicByteSize: 10n,
      merkleLeafCount: 1,
      ackMode: { kind: 'public' as const },
    };

    const first = provider(input);
    await vi.waitFor(() => expect(entered).toBe(1));
    const second = provider(input);
    await Promise.resolve();
    expect(entered).toBe(1);

    releaseFirst();
    await expect(first).resolves.toEqual([]);
    await vi.waitFor(() => expect(entered).toBe(2));
    await expect(second).resolves.toEqual([]);
  });

  it('cancels queued ACK admission when shutdown closes the work lifetime', async () => {
    const boot = await bootProviderAgent();
    agent = boot.agent;
    const provider = boot.internals.createV10ACKProvider('test-cg') as V10ACKProviderObject;
    let entered = 0;
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    publishCollectHook = async () => { entered++; await blocked; return { acks: [] }; };
    const input = { merkleRoot: new Uint8Array(32), contextGraphId: '42', kaCount: 1,
      rootEntities: [], publicByteSize: 10n, merkleLeafCount: 1, ackMode: { kind: 'public' as const } };
    const first = provider(input).then(() => 'success', () => 'cancelled');
    await vi.waitFor(() => expect(entered).toBe(1));
    let queuedState = 'pending';
    const second = provider(input).then(() => { queuedState = 'success'; }, () => { queuedState = 'cancelled'; });
    await new Promise(resolve => setTimeout(resolve, 10));
    (agent as any).workLifetime.close(new Error('node shutdown'));
    try {
      await vi.waitFor(() => expect(queuedState).toBe('cancelled'));
      expect(entered).toBe(1);
    } finally {
      release();
      await second;
    }
    expect(await first).toBe('cancelled');
    expect(entered).toBe(1);
  });

  it.each(['publish', 'update'] as const)('cancels active native %s collection when its lifetime closes', async operation => {
    const boot = await bootProviderAgent(); agent = boot.agent;
    const lifetime = (agent as unknown as { workLifetime: AgentWorkLifetime }).workLifetime;
    let entered!: () => void, release!: () => void;
    let signal: AbortSignal | undefined;
    const ready = new Promise<void>(resolve => { entered = resolve; });
    const hook = () => {
      const params = (operation === 'publish' ? capturedPublishCollectParams : capturedUpdateCollectParams).at(-1) as { signal?: AbortSignal };
      signal = params.signal;
      return new Promise<{ acks: [] }>((resolve, reject) => {
        release = () => resolve({ acks: [] });
        signal?.addEventListener('abort', () => reject(signal!.reason), { once: true });
        entered();
      });
    };
    publishCollectHook = hook; updateCollectHook = hook;
    const run = operation === 'publish'
      ? (boot.internals.createV10ACKProvider('test-cg') as V10ACKProviderObject)({
          merkleRoot: new Uint8Array(32), contextGraphId: '42', kaCount: 1,
          rootEntities: [], publicByteSize: 10n, merkleLeafCount: 1, ackMode: { kind: 'public' },
        })
      : (boot.internals.createV10UpdateACKProvider('test-cg') as V10UpdateACKProvider)({
          kaId: 1n, contextGraphId: '42', preUpdateMerkleRootCount: 1n,
          newMerkleRoot: new Uint8Array(32), newByteSize: 10n, newTokenAmount: 1n,
          mintAmount: 0n, burnTokenIds: [], newMerkleLeafCount: 1,
        });
    let outcome = 'pending', rejection: unknown;
    const observed = run.then(() => { outcome = 'succeeded'; }, error => { outcome = 'cancelled'; rejection = error; });
    try {
      await ready;
      const reason = new Error('native provider shutdown'); lifetime.close(reason);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(signal).toBe(lifetime.signal); expect(signal?.aborted).toBe(true);
      expect(outcome).toBe('cancelled'); expect(rejection).toBe(reason);
      await lifetime.drain(); expect(lifetime.physicalRuns.size).toBe(0);
    } finally {
      // Cleanup only: the retirement assertions above must pass before this release.
      release?.(); await observed;
    }
  });

  it.each(['publish', 'update'] as const)('forwards identity cancellation through native %s verifier closures', async operation => {
    const boot = await bootProviderAgent(); agent = boot.agent;
    const legacy = vi.fn(async () => true), detailed = vi.fn(async () => ({ valid: true }));
    boot.internals.chain.verifyACKIdentity = legacy; boot.internals.chain.verifyACKIdentityDetailed = detailed;
    if (operation === 'publish') boot.internals.createV10ACKProvider('test-cg');
    else boot.internals.createV10UpdateACKProvider('test-cg');
    const deps = capturedAckCollectorDeps.at(-1) as ACKCollectorDepsCapture;
    const signal = new AbortController().signal;
    await deps.verifyIdentity!('signer', 7n, { signal });
    await deps.verifyIdentityDetailed!('signer', 7n, { signal });
    expect(legacy).toHaveBeenCalledWith('signer', 7n, { signal });
    expect(detailed).toHaveBeenCalledWith('signer', 7n, { signal });
  });

  it('preflights confirmed cores and exposes newly admitted cores to publish, update, and async pools', async () => {
    const boot = await bootProviderAgent();
    agent = boot.agent;
    const internals = boot.internals;
    const accepted = new Set(['already-admitted']);
    const preflightPeerAdmission = vi.fn(async (peerIds: Iterable<string>) => {
      const peers = [...peerIds];
      // Admission is genuinely asynchronous in production. Yield before the
      // side effect so this test fails if the pool is frozen without awaiting
      // preflight completion.
      await Promise.resolve();
      accepted.add('new-v2-core');
      return { checked: peers.length, admitted: 1, unresolved: 1 };
    });
    internals.networkAdmissionCoordinator = {
      enabled: true,
      isAcceptedPeer: (peerId) => accepted.has(peerId),
      isRejectedPeer: (peerId) => peerId === 'rejected-peer',
      verifiedSameNetworkPeerIds: () => accepted,
      preflightPeerAdmission,
    };
    for (const peerId of [
      'already-admitted',
      'new-v2-core',
      'rejected-peer',
      'retryable-probe-failure',
    ]) internals.peerCapabilityRegistry.observe(peerId, { source: 'peer-update', protocols: peerId === 'new-v2-core' ? [PROTOCOL_STORAGE_ACK, PROTOCOL_STORAGE_ACK_V2] : [PROTOCOL_STORAGE_ACK] });
    internals.node = {
      libp2p: {
        getPeers: () => [
          'already-admitted',
          'new-v2-core',
          'rejected-peer',
          'retryable-probe-failure',
          'unclassified-core',
        ].map((id) => ({ toString: () => id })),
        getConnections: () => [{
          remotePeer: { toString: () => 'new-v2-core' },
        }],
      },
    };
    internals.createV10ACKProvider('test-cg');
    internals.createV10UpdateACKProvider('test-cg');
    const publishDeps = capturedAckCollectorDeps[0] as ACKCollectorDepsCapture;
    const updateDeps = capturedAckCollectorDeps[1] as ACKCollectorDepsCapture;
    const asyncTransport = internals.createACKTransportFactory()();

    const publishPool = await publishDeps.getConnectedCorePeers!(PROTOCOL_STORAGE_ACK_V2);
    const updatePool = await updateDeps.getConnectedCorePeers!(PROTOCOL_STORAGE_UPDATE_ACK_V2);
    const asyncPool = await asyncTransport.getConnectedCorePeers(PROTOCOL_STORAGE_ACK_V2);

    for (const pool of [publishPool, updatePool, asyncPool]) {
      expect(pool).toContain('already-admitted');
      expect(pool).toContain('new-v2-core');
      expect(pool).not.toContain('unclassified-core');
      expect(pool).not.toContain('retryable-probe-failure');
      expect(pool).not.toContain('rejected-peer');
    }
    const knownCorePool = [
      'already-admitted',
      'new-v2-core',
      'rejected-peer',
      'retryable-probe-failure',
    ];
    for (const operationName of ['publish', 'update']) {
      expect(preflightPeerAdmission.mock.calls.some(([peerIds, ctx]) =>
        JSON.stringify([...peerIds]) === JSON.stringify(knownCorePool) &&
        ctx.operationName === operationName,
      )).toBe(true);
    }
    // A bounded live protocol probe preflights still-unclassified peers too.
    for (const [peerIds, _ctx, options] of preflightPeerAdmission.mock.calls) {
      expect([...peerIds].length).toBeLessThanOrEqual(4);
      expect(options).toEqual({ maxConcurrency: 4 });
    }
  });

  it('keeps configured ACK allowlists authoritative during admission preflight', async () => {
    const boot = await bootProviderAgent();
    agent = boot.agent;
    const internals = boot.internals;
    const accepted = new Set<string>();
    const preflightPeerAdmission = vi.fn(async (peerIds: Iterable<string>) => {
      const peers = [...peerIds];
      for (const peerId of peers) accepted.add(peerId);
      return { checked: peers.length, admitted: peers.length, unresolved: 0 };
    });
    internals.networkAdmissionCoordinator = {
      enabled: true,
      isAcceptedPeer: (peerId) => accepted.has(peerId),
      isRejectedPeer: () => false,
      verifiedSameNetworkPeerIds: () => accepted,
      preflightPeerAdmission,
    };
    internals.config.ackCandidatePeerIds = ['allow-a', 'allow-b', 'disconnected-allowlisted'];
    for (const peerId of ['allow-a', 'allow-b', 'outside-allowlist']) {
      internals.peerCapabilityRegistry.observe(peerId, { source: 'peer-update', protocols: [PROTOCOL_STORAGE_ACK] });
    }
    internals.node = {
      libp2p: {
        getPeers: () => ['allow-a', 'allow-b', 'outside-allowlist']
          .map((id) => ({ toString: () => id })),
        getConnections: () => [],
      },
    };
    internals.createV10ACKProvider('test-cg');
    const publishDeps = capturedAckCollectorDeps[0] as ACKCollectorDepsCapture;

    await expect(publishDeps.getConnectedCorePeers!(PROTOCOL_STORAGE_ACK_V2))
      .resolves.toEqual(['allow-a', 'allow-b']);
    expect([...preflightPeerAdmission.mock.calls[0][0]]).toEqual(['allow-a', 'allow-b']);
    for (const [peerIds] of preflightPeerAdmission.mock.calls) {
      expect([...peerIds].every((peerId) => ['allow-a', 'allow-b'].includes(peerId))).toBe(true);
    }
  });

  it('shares a configurable FIFO StorageACK limit across publish and update and releases rejected slots', async () => {
    const boot = await bootProviderAgent({
      storageAckTiming: { maxConcurrentCollections: 2 },
    });
    agent = boot.agent;
    const publishProvider = boot.internals.createV10ACKProvider('test-cg') as V10ACKProviderObject;
    const updateProvider = boot.internals.createV10UpdateACKProvider('test-cg') as V10UpdateACKProvider;
    const entered: string[] = [];
    const releases = new Map<number, () => void>();
    let publishAttempt = 0;
    publishCollectHook = async () => {
      const attempt = ++publishAttempt;
      entered.push(`publish-${attempt}`);
      await new Promise<void>((resolve) => releases.set(attempt, resolve));
      return { acks: [] };
    };
    updateCollectHook = async () => {
      entered.push('update');
      throw new Error('synthetic update collection failure');
    };
    const publishInput = {
      merkleRoot: new Uint8Array(32).fill(0x11),
      contextGraphId: '42',
      kaCount: 1,
      rootEntities: [],
      publicByteSize: 10n,
      merkleLeafCount: 1,
      ackMode: { kind: 'public' as const },
    };
    const updateInput = {
      kaId: 1n,
      contextGraphId: '42',
      preUpdateMerkleRootCount: 1n,
      newMerkleRoot: new Uint8Array(32).fill(0x22),
      newByteSize: 10n,
      newTokenAmount: 1n,
      mintAmount: 0n,
      burnTokenIds: [],
      newMerkleLeafCount: 1,
    };

    const first = publishProvider(publishInput);
    const second = publishProvider(publishInput);
    await vi.waitFor(() => expect(entered).toEqual(['publish-1', 'publish-2']));

    const update = updateProvider(updateInput);
    await Promise.resolve();
    expect(entered).toEqual(['publish-1', 'publish-2']);

    releases.get(1)!();
    await expect(first).resolves.toEqual([]);
    await expect(update).rejects.toThrow('synthetic update collection failure');
    expect(entered).toEqual(['publish-1', 'publish-2', 'update']);

    const third = publishProvider(publishInput);
    await vi.waitFor(() => expect(entered).toEqual([
      'publish-1', 'publish-2', 'update', 'publish-3',
    ]));
    releases.get(2)!();
    releases.get(3)!();
    await expect(Promise.all([second, third])).resolves.toEqual([[], []]);
  });

  it('forwards the complete graph-scoped publish envelope into ACK collection', async () => {
    const boot = await bootProviderAgent();
    agent = boot.agent;
    const publishProvider = boot.internals.createV10ACKProvider('test-cg') as V10ACKProviderObject;
    const root = new Uint8Array(32).fill(0x44);
    const privateRoot = new Uint8Array(32).fill(0x55);
    const kaUal = 'did:dkg:mock:31337/0x1111111111111111111111111111111111111111/7';

    await expect(publishProvider({
      merkleRoot: root,
      contextGraphId: '42',
      kaCount: 1,
      rootEntities: [],
      publicByteSize: 100n,
      merkleLeafCount: 4,
      contentScopeVersion: 2,
      kaUal,
      assertionVersion: '1',
      publicTripleCount: 4,
      privateMerkleRoot: privateRoot,
      privateTripleCount: 9,
      accessPolicy: 'ownerOnly',
      allowedPeers: [],
      stagingQuads: new Uint8Array([1]),
      ackMode: {
        kind: 'curated-catalog',
        catalogCommitment: { catalogRoot: root, catalogLeafCount: 4 },
      },
    })).resolves.toEqual([]);

    expect(capturedPublishCollectParams).toHaveLength(1);
    expect(capturedPublishCollectParams[0]).toMatchObject({
      rootEntities: [],
      contentScopeVersion: 2,
      kaUal,
      assertionVersion: '1',
      publicTripleCount: 4,
      privateTripleCount: 9,
      accessPolicy: 'ownerOnly',
      allowedPeers: [],
    });
    expect((capturedPublishCollectParams[0] as { privateMerkleRoot: Uint8Array }).privateMerkleRoot)
      .toBe(privateRoot);
  });

  it('forwards the complete graph-scoped envelope to the update ACK collector', async () => {
    const boot = await bootProviderAgent();
    agent = boot.agent;
    const provider = boot.internals.createV10UpdateACKProvider('test-cg') as V10UpdateACKProvider;
    const privateRoot = new Uint8Array(32).fill(7);

    await provider({
      kaId: 9n,
      contextGraphId: '42',
      preUpdateMerkleRootCount: 1n,
      newMerkleRoot: new Uint8Array(32).fill(3),
      newByteSize: 10n,
      newTokenAmount: 1n,
      mintAmount: 0n,
      burnTokenIds: [],
      newMerkleLeafCount: 1,
      contentScopeVersion: 2,
      kaUal: 'did:dkg:mock:31337/0x1111111111111111111111111111111111111111/9',
      assertionVersion: '2',
      publicTripleCount: 4,
      privateMerkleRoot: privateRoot,
      privateTripleCount: 5,
      subGraphName: 'curated',
    });

    expect(capturedUpdateCollectParams).toHaveLength(1);
    expect(capturedUpdateCollectParams[0]).toEqual(expect.objectContaining({
      contentScopeVersion: 2,
      kaUal: 'did:dkg:mock:31337/0x1111111111111111111111111111111111111111/9',
      assertionVersion: '2',
      publicTripleCount: 4,
      privateMerkleRoot: privateRoot,
      privateTripleCount: 5,
      subGraphName: 'curated',
    }));
  });

  it('broadcasts the complete graph-scoped update envelope', async () => {
    const published: Uint8Array[] = [];
    const author = '0x1111111111111111111111111111111111111111';
    const kaId = (BigInt(author) << 96n) | 7n;
    const kaUal = `did:dkg:otp:20430/${author}/7`;
    const owner = new ethers.Wallet(
      '0x59c6995e998f97a5a0044976f7d4b21ddc10b15f2b79366a0a69c3fcf4e7f5c2',
    );
    const kavAddress = '0x2222222222222222222222222222222222222222';
    const publicQuads = [{
      subject: 'urn:entity:a', predicate: 'urn:p:value', object: '"new"', graph: '',
    }];
    const canonical = await skolemizeKnowledgeAssetParts(publicQuads, []);
    const updateRoot = computeFlatKCRootV10(canonical.publicQuads, []);
    const typedData = buildUpdateAuthorAttestationTypedData({
      chainId: 20430n,
      kav10Address: kavAddress,
      kaId,
      newMerkleRoot: updateRoot,
      authorAddress: owner.address,
      schemeVersion: AUTHOR_SCHEME_VERSION_V1,
    });
    const signature = ethers.Signature.from(await owner.signTypedData(
      typedData.domain,
      typedData.types,
      typedData.message,
    ));
    const precomputedUpdateAttestation = {
      expectedNewMerkleRoot: updateRoot,
      authorAddress: owner.address,
      signature: {
        r: ethers.getBytes(signature.r),
        vs: ethers.getBytes(signature.yParityAndS),
      },
      schemeVersion: AUTHOR_SCHEME_VERSION_V1,
    };
    const store = new OxigraphStore();
    const metaGraph = contextGraphMetaUri('public-cg');
    const scope = createGraphKnowledgeAssetScope(kaUal, 1);
    const vmGraph = knowledgeAssetLayerGraphUri(
      'public-cg',
      MemoryLayer.VerifiableMemory,
      scope,
      'nested',
    );
    const int = (value: bigint | number) =>
      `"${value.toString()}"^^<http://www.w3.org/2001/XMLSchema#integer>`;
    await store.insert([
      { subject: kaUal, predicate: 'http://dkg.io/ontology/contentScopeVersion', object: int(GRAPH_KA_CONTENT_SCOPE_VERSION), graph: metaGraph },
      { subject: kaUal, predicate: 'http://dkg.io/ontology/kaUal', object: kaUal, graph: metaGraph },
      { subject: kaUal, predicate: 'http://dkg.io/ontology/assertionVersion', object: int(1), graph: metaGraph },
      { subject: kaUal, predicate: 'http://dkg.io/ontology/batchId', object: int(kaId), graph: metaGraph },
      { subject: kaUal, predicate: 'http://dkg.io/ontology/status', object: '"confirmed"', graph: metaGraph },
      { subject: kaUal, predicate: 'http://dkg.io/ontology/contextGraph', object: contextGraphDataUri('public-cg'), graph: metaGraph },
      { subject: kaUal, predicate: 'http://dkg.io/ontology/assertionGraph', object: vmGraph, graph: metaGraph },
    ]);
    const publisherUpdate = vi.fn(async () => ({
      status: 'confirmed',
      onChainResult: {
        publisherAddress: author,
        txHash: `0x${'ab'.repeat(32)}`,
        blockNumber: 20,
      },
      publicQuads,
      kaManifest: [],
      merkleRoot: new Uint8Array(32).fill(4),
    }));
    const agentLike = {
      store,
      writeLocks: new Map(),
      chain: {
        chainId: 'otp:20430',
        getEvmChainId: async () => 20430n,
        getKnowledgeAssetsLifecycleAddress: async () => kavAddress,
        getKnowledgeAssetOwner: async () => owner.address,
        hasContractCode: async () => false,
      },
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
      getContextGraphOnChainId: vi.fn(async () => '42'),
      createV10UpdateACKProvider: vi.fn(() => undefined),
      node: { peerId: { toString: () => 'peer-1' } },
      publisher: {
        stageKnowledgeAssetSharedWorkingMemoryV1: vi.fn(async (input: any) => ({
          contextGraphId: input.contextGraphId,
          shareOperationId: input.shareOperationId,
          kaUal: input.kaUal,
          assertionVersion: String(input.assertionVersion),
          ...(input.subGraphName === undefined ? {} : { subGraphName: input.subGraphName }),
          swmGraph: 'urn:test:staged-swm',
          tripleCount: input.quads.length,
        })),
        updateKnowledgeAssetFromStagedSharedWorkingMemoryV1: publisherUpdate,
      },
      _resolveInlineEncryption: vi.fn(async () => ({ encryptInlinePayload: undefined, encryptInlineChunked: undefined })),
      gossip: { publish: async (_topic: string, data: Uint8Array) => { published.push(data); } },
    } as any;

    await (DKGAgent.prototype as any).update.call(
      agentLike,
      kaId,
      'public-cg',
      publicQuads,
      undefined,
      {
        precomputedUpdateAttestation,
        contentScopeVersion: 2,
        kaUal,
        assertionVersion: '2',
        publicTripleCount: 1,
        privateTripleCount: 0,
        subGraphName: 'nested',
      },
    );

    expect(published).toHaveLength(1);
    const decoded = decodeKAUpdateRequest(published[0]);
    expect(decoded).toMatchObject({
      contentScopeVersion: 2,
      kaUal,
      assertionVersion: '2',
      publicTripleCount: 1,
      privateTripleCount: 0,
      subGraphName: 'nested',
    });
    expect(decoded.manifest).toEqual([]);
  });

  it('passes ackSendTimeoutMs through publish and update ACK provider sendP2P closures', async () => {
    const boot = await bootProviderAgent({ ackSendTimeoutMs: 60_000 });
    agent = boot.agent;
    const internals = boot.internals;
    const response = new Uint8Array([9]);
    const sendRequestOwned = vi.fn(async () => ({
      delivered: true,
      response,
    }));
    const payload = new Uint8Array([1, 2, 3]);
    internals.messenger = { sendRequestOwned };

    internals.createV10ACKProvider('test-cg');
    const publishDeps = capturedAckCollectorDeps[0] as ACKCollectorDepsCapture;
    await expect(publishDeps.sendP2P!('peer-a', '/dkg/test/storage-ack', payload)).resolves.toEqual(response);

    internals.createV10UpdateACKProvider('test-cg');
    const updateDeps = capturedAckCollectorDeps[1] as ACKCollectorDepsCapture;
    await expect(updateDeps.sendP2P!('peer-b', '/dkg/test/storage-update-ack', payload)).resolves.toEqual(response);

    expect(sendRequestOwned).toHaveBeenNthCalledWith(1, 'peer-a', '/dkg/test/storage-ack', payload, {
      timeoutMs: 60_000,
    });
    expect(sendRequestOwned).toHaveBeenNthCalledWith(2, 'peer-b', '/dkg/test/storage-update-ack', payload, {
      timeoutMs: 60_000,
    });
  });

  it('returns request-owned address failures to the ACK collector retry loop', async () => {
    const boot = await bootProviderAgent({ ackSendTimeoutMs: 60_000 });
    agent = boot.agent;
    const internals = boot.internals;
    const payload = new Uint8Array([1, 2, 3]);
    const sendRequestOwned = vi.fn(async () => {
      throw new Error('no valid addresses for peer');
    });
    internals.messenger = { sendRequestOwned };

    internals.createV10ACKProvider('test-cg');
    const publishDeps = capturedAckCollectorDeps[0] as ACKCollectorDepsCapture;
    await expect(
      publishDeps.sendP2P!('peer-a', '/dkg/test/storage-ack', payload),
    ).rejects.toThrow('no valid addresses for peer');
    expect(sendRequestOwned).toHaveBeenCalledWith(
      'peer-a',
      '/dkg/test/storage-ack',
      payload,
      { timeoutMs: 60_000 },
    );
  });

  it('normalizes legacy handler-only ACK timing before publish sendP2P wiring', async () => {
    const boot = await bootProviderAgent({ ackHandlerDeadlineMs: 55_000 });
    agent = boot.agent;
    const internals = boot.internals;
    const response = new Uint8Array([9]);
    const sendRequestOwned = vi.fn(async () => ({
      delivered: true,
      response,
    }));
    internals.messenger = { sendRequestOwned };
    const payload = new Uint8Array([1]);

    internals.createV10ACKProvider('test-cg');
    const publishDeps = capturedAckCollectorDeps[0] as ACKCollectorDepsCapture;
    await expect(publishDeps.sendP2P!('peer-a', '/dkg/test/storage-ack', payload)).resolves.toEqual(response);

    expect(sendRequestOwned).toHaveBeenCalledWith('peer-a', '/dkg/test/storage-ack', payload, {
      timeoutMs: 60_000,
    });
  });

  it('accepts matching single legacy aliases with storageAckTiming without rehydrating aliases', async () => {
    const boot = await bootProviderAgent({
      storageAckTiming: { handlerDeadlineMs: 55_000, sendTimeoutMs: 60_000 },
      ackSendTimeoutMs: 60_000,
    });
    agent = boot.agent;

    expect(boot.internals.config.storageAckTiming).toMatchObject({
      handlerDeadlineMs: 55_000,
      sendTimeoutMs: 60_000,
      maxConcurrentCollections: 1,
    });
    expect(boot.internals.config.ackHandlerDeadlineMs).toBeUndefined();
    expect(boot.internals.config.ackSendTimeoutMs).toBeUndefined();
  });

  it('rejects an incomplete resolved handoff before startup can apply environment defaults', async () => {
    const timing = { ...resolveStorageAckTiming() };
    Reflect.deleteProperty(timing, 'handlerDeadlineMs');
    await expect(DKGAgent.create({
      name: 'ACKTimingIncompleteHandoffTest', storageAckTiming: timing,
    })).rejects.toThrow(/requires all resolved timing values/);
  });

  it.each([
    ['handlerDeadlineMs', { ackHandlerDeadlineMs: 15_000 }],
    ['sendTimeoutMs', { ackSendTimeoutMs: 20_000 }],
  ] as const)('does not repair a missing resolved %s through a legacy alias', async (field, alias) => {
    const timing = { ...resolveStorageAckTiming() };
    Reflect.deleteProperty(timing, field);
    await expect(DKGAgent.create({
      name: 'ACKTimingMissingHandoffTest', storageAckTiming: timing, ...alias,
    })).rejects.toThrow(/requires all resolved timing values/);
  });

  it('rejects conflicting storageAckTiming and legacy ACK timing aliases', async () => {
    await expect(DKGAgent.create({
      name: 'ACKTimingConflictingAliasesTest',
      storageAckTiming: { handlerDeadlineMs: 55_000, sendTimeoutMs: 60_000 },
      ackSendTimeoutMs: 20_000,
    })).rejects.toThrow(/DKGAgentConfig\.storageAckTiming must not conflict/);
  });

  it.each([
    { deadline: 55_000, nested: undefined, expected: 15_000, timeout: 20_000 },
    { deadline: 0, nested: undefined, expected: 15_000, timeout: 20_000 },
    { deadline: 55_000, nested: 12_000, expected: 12_000, timeout: 20_000 },
  ])('ignores the unused top-level StorageACK deadline ($expected ms)', async ({ deadline, nested, expected, timeout }) => {
    const boot = await bootProviderAgent({
      storageAckHandlerDeadlineMs: deadline,
      ...(nested === undefined ? {} : { storageAckTiming: { handlerDeadlineMs: nested } }),
    });
    agent = boot.agent;
    expect(boot.internals.config.storageAckTiming).toMatchObject({ handlerDeadlineMs: expected, sendTimeoutMs: timeout });
    expect(boot.internals.config).not.toHaveProperty('storageAckHandlerDeadlineMs');
  });

  it('ignores the unused deadline variable without changing the configured sender', async () => {
    vi.stubEnv('DKG_STORAGE_ACK_HANDLER_DEADLINE_MS', '65000');
    const boot = await bootProviderAgent({ storageAckTiming: { handlerDeadlineMs: 10_000, sendTimeoutMs: 20_000 } });
    agent = boot.agent;
    expect(boot.internals.config.storageAckTiming).toMatchObject({ handlerDeadlineMs: 10_000, sendTimeoutMs: 20_000 });
  });

  it('preserves a zero legacy deadline with independent collection concurrency and a fallback', async () => {
    const boot = await bootProviderAgent({
      storageAckHandlerDeadlineMs: 55_000, ackHandlerDeadlineMs: 0,
      storageAckTiming: { maxConcurrentCollections: 3 },
    });
    agent = boot.agent;
    expect(boot.internals.config.storageAckTiming).toMatchObject({
      handlerDeadlineMs: 0, sendTimeoutMs: 20_000, maxConcurrentCollections: 3,
    });
  });

  it.each([[0, 20_000], [55_000, 60_000]])(
    'uses the resolved daemon deadline %i after an environment change', async (deadline, timeoutMs) => {
      const timing = resolveStorageAckTiming(undefined, 'storageAck', {
        fallbackHandlerDeadlineMs: 55_000, environmentDeadline: String(deadline),
      });
      vi.stubEnv('DKG_STORAGE_ACK_HANDLER_DEADLINE_MS', '65000');
      const boot = await bootProviderAgent({ storageAckTiming: timing });
      agent = boot.agent;
      expect(boot.internals.config.storageAckTiming).toEqual(timing);
      const sendRequestOwned = vi.fn(async () => ({ delivered: true, response: new Uint8Array([9]) }));
      boot.internals.messenger = { sendRequestOwned };
      boot.internals.createV10ACKProvider('test-cg');
      const deps = capturedAckCollectorDeps[0] as ACKCollectorDepsCapture;
      const payload = new Uint8Array([1]);
      await deps.sendP2P!('peer-a', '/dkg/test/storage-ack', payload);
      expect(sendRequestOwned).toHaveBeenCalledWith('peer-a', '/dkg/test/storage-ack', payload, { timeoutMs });
    },
  );

  it.each([undefined, { maxConcurrentCollections: 2 }])(
    'validates the legacy deadline with timing %j even when the unused variable is set', async storageAckTiming => {
      vi.stubEnv('DKG_STORAGE_ACK_HANDLER_DEADLINE_MS', '65000');
      await expect(DKGAgent.create({
        name: 'ACKInvalidLegacy', ackHandlerDeadlineMs: -1, storageAckTiming,
      })).rejects.toThrow(/ackHandlerDeadlineMs must be a non-negative/);
      const boot = await bootProviderAgent({ ackHandlerDeadlineMs: 0, storageAckTiming });
      agent = boot.agent;
      expect(boot.internals.config.storageAckTiming.handlerDeadlineMs).toBe(0);
    },
  );

  it('does not let the environment hide a conflict between explicit handler aliases', async () => {
    vi.stubEnv('DKG_STORAGE_ACK_HANDLER_DEADLINE_MS', '65000');
    await expect(DKGAgent.create({
      name: 'ACKHandlerConflict', ackHandlerDeadlineMs: 65_000, storageAckTiming: { handlerDeadlineMs: 30_000 },
    })).rejects.toThrow(/DKGAgentConfig\.storageAckTiming must not conflict/);
  });

  it('preserves the legacy sender with a concurrency-only timing block', async () => {
    const boot = await bootProviderAgent({
      storageAckTiming: { maxConcurrentCollections: 3 }, ackSendTimeoutMs: 60_000,
    });
    agent = boot.agent;
    expect(boot.internals.config.storageAckTiming).toMatchObject({ maxConcurrentCollections: 3, sendTimeoutMs: 60_000 });
  });

  it('validates a legacy sender against the configured deadline even with nested concurrency', async () => {
    vi.stubEnv('DKG_STORAGE_ACK_HANDLER_DEADLINE_MS', '65000');
    const storageAckTiming = { maxConcurrentCollections: 3, handlerDeadlineMs: 65_000 };
    await expect(DKGAgent.create({
      name: 'ACKShortSender', storageAckTiming, ackSendTimeoutMs: 60_000,
    })).rejects.toThrow(/sendTimeoutMs must be at least 5000ms/);
    const boot = await bootProviderAgent({ storageAckTiming, ackSendTimeoutMs: 80_000 });
    agent = boot.agent;
    expect(boot.internals.config.storageAckTiming).toMatchObject({ handlerDeadlineMs: 65_000, sendTimeoutMs: 80_000 });
  });

  it('checks a legacy sender against the explicit legacy deadline', async () => {
    await expect(bootProviderAgent({
      ackHandlerDeadlineMs: 55_000, ackSendTimeoutMs: 20_000,
    })).rejects.toThrow(/sendTimeoutMs/);
  });

  it('preserves legacy ackHandlerDeadlineMs: 0 as a disabled handler deadline', async () => {
    const boot = await bootProviderAgent({ ackHandlerDeadlineMs: 0, storageAckHandlerDeadlineMs: 55_000 });
    agent = boot.agent;
    const internals = boot.internals;
    const response = new Uint8Array([9]);
    const sendRequestOwned = vi.fn(async () => ({
      delivered: true,
      response,
    }));
    internals.messenger = { sendRequestOwned };
    const payload = new Uint8Array([1]);

    internals.createV10ACKProvider('test-cg');
    const publishDeps = capturedAckCollectorDeps[0] as ACKCollectorDepsCapture;
    await expect(publishDeps.sendP2P!('peer-a', '/dkg/test/storage-ack', payload)).resolves.toEqual(response);

    expect(internals.config.storageAckTiming).toMatchObject({
      handlerDeadlineMs: 0,
      sendTimeoutMs: 20_000,
      maxConcurrentCollections: 1,
    });
    expect(sendRequestOwned).toHaveBeenCalledWith('peer-a', '/dkg/test/storage-ack', payload, {
      timeoutMs: 20_000,
    });
  });

  it('rejects failed ACK transport sends from the agent-owned transport factory', async () => {
    const boot = await bootProviderAgent({ ackSendTimeoutMs: 60_000 });
    agent = boot.agent;
    const internals = boot.internals;
    const payload = new Uint8Array([1]);

    const queuedSend = vi.fn(async () => ({
      delivered: false,
      error: 'queued',
    }));
    internals.messenger = { sendRequestOwned: queuedSend };
    await expect(
      internals.createACKTransportFactory()().sendP2P('peer-a', '/dkg/test/storage-ack', payload),
    ).rejects.toThrow(/substrate send already in flight \(transport\): queued/);
    expect(queuedSend).toHaveBeenCalledWith('peer-a', '/dkg/test/storage-ack', payload, {
      timeoutMs: 60_000,
    });

    const missingResponseSend = vi.fn(async () => ({
      delivered: true,
    }));
    internals.messenger = { sendRequestOwned: missingResponseSend };
    await expect(
      internals.createACKTransportFactory()().sendP2P('peer-a', '/dkg/test/storage-ack', payload),
    ).rejects.toThrow(/substrate delivered \(transport\) without response/);
  });

  it('rejects misaligned direct agent ACK timing before boot side effects', async () => {
    await expect(DKGAgent.create({
      name: 'ACKTimingInvalidPairTest',
      ackHandlerDeadlineMs: 60_000,
      ackSendTimeoutMs: 30_000,
    })).rejects.toThrow(/DKGAgentConfig\.storageAckTiming\.sendTimeoutMs must be at least 5000ms/);
  });

  it('delegates StorageACK curation config to the named target-policy resolver', async () => {
    const primary = ethers.Wallet.createRandom();
    const ackSigner = ethers.Wallet.createRandom();
    const chain = new MockChainAdapter('mock:31337', primary.address);
    chain.seedIdentity(primary.address, 42n);

    agent = await DKGAgent.create({
      name: 'ACKCurationFastPathTest',
      listenHost: '127.0.0.1',
      listenPort: 0,
      chainAdapter: chain,
      nodeRole: 'core',
      ackSignerKey: ackSigner.privateKey,
    });
    await agent.start();

    const resolver = vi.spyOn(agent, 'resolveCgCurationForAck').mockResolvedValue(true);

    const handlerConfig = capturedStorageACKHandlerConfigs.find(
      (config): config is StorageACKHandlerConfigCapture =>
        typeof (config as StorageACKHandlerConfigCapture).isCgCurated === 'function',
    );
    expect(handlerConfig?.isCgCurated).toBeTypeOf('function');

    // StorageACKHandler uses this one callback from both handler() and
    // updateHandler(). The source SWM graph must not enter the target-policy
    // resolver; only the PublishIntent's target cgId determines curation.
    await expect(handlerConfig!.isCgCurated!('101', 'private-looking-source')).resolves.toBe(true);
    expect(resolver).toHaveBeenCalledOnce();
    expect(resolver).toHaveBeenCalledWith('101', expect.any(Object));
  });

  describe('StorageACK finality gate wiring', () => {
    async function startCore(config: Record<string, unknown> = {}) {
      const primary = ethers.Wallet.createRandom();
      const ackSigner = ethers.Wallet.createRandom();
      const chain = new MockChainAdapter('mock:31337', primary.address);
      chain.seedIdentity(primary.address, 42n);
      const gatedChain = chain as MockChainAdapter & {
        isContextGraphActiveOnChain: (id: bigint) => Promise<boolean>;
        getContextGraphAccessPolicy: (id: bigint) => Promise<number>;
        getContextGraphNameHash: (id: bigint) => Promise<string | null>;
      };
      gatedChain.isContextGraphActiveOnChain = async () => true;
      gatedChain.getContextGraphAccessPolicy = async () => 0;
      gatedChain.getContextGraphNameHash = async (id) => (
        id === 42n ? ethers.keccak256(ethers.toUtf8Bytes('wired-public-cg')).toLowerCase() : null
      );
      agent = await DKGAgent.create({
        name: 'ACKFinalityGateWiringTest',
        listenHost: '127.0.0.1',
        listenPort: 0,
        chainAdapter: chain,
        nodeRole: 'core',
        ackSignerKey: ackSigner.privateKey,
        ...config,
      });
      await agent.start();
      const handlerConfig = capturedStorageACKHandlerConfigs.find(
        (captured): captured is StorageACKHandlerConfigCapture =>
          typeof (captured as StorageACKHandlerConfigCapture).ensureVmPromotion === 'function',
      );
      expect(handlerConfig?.ensureVmPromotion).toBeTypeOf('function');
      // The update path's prior-version nudge and chain-version read are wired too.
      expect(handlerConfig?.onPriorVersionAwaitingPromotion).toBeTypeOf('function');
      expect(handlerConfig?.readKnowledgeAssetRootCount).toBeTypeOf('function');
      return handlerConfig!.ensureVmPromotion!;
    }

    it('hands the real StorageACKHandler a gate that commits a started core to VM promotion', async () => {
      const gate = await startCore();

      expect(agent!.getVmPromotionStatus()).toMatchObject({
        vmReconcilerEnabled: true,
        storageAckGate: 'ready',
        storageAckHandler: 'registered',
      });
      await expect(gate({ contextGraphId: '42', swmGraphId: 'wired-public-cg', operation: 'publish' }))
        .resolves.toEqual({ ok: true });
      await expect(gate({ contextGraphId: '42', swmGraphId: 'wired-public-cg', operation: 'update' }))
        .resolves.toEqual({ ok: true });
    });

    it('makes a started core with VM reconcile off refuse every public StorageACK', async () => {
      const gate = await startCore({ vmReconcilerEnabled: false });

      expect(agent!.getVmPromotionStatus()).toMatchObject({
        vmReconcilerEnabled: false,
        storageAckGate: 'declining',
      });
      await expect(gate({ contextGraphId: '42', operation: 'publish' }))
        .resolves.toMatchObject({ ok: false, code: 'CORE_VM_PROMOTION_DISABLED' });
    });
  });
});
