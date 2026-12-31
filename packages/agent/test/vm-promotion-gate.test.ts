/**
 * Core VM-promotion guarantees:
 *
 *   1. Chain-driven VM reconcile has its own switch: the periodic peer-sync
 *      switch no longer turns Phase D core-hosted recording off.
 *   2. The StorageACK finality gate answers `ok` only after the namespace is
 *      durably recorded core-hosted, and declines otherwise.
 *   3. Retention keys on the node-local signed-ACK ledger: ledgered copies
 *      outlive the SWM TTL until promoted at their version; unledgered ones
 *      (declined, synced, gossip-chosen ids) do not.
 *   4. The ACK promotion audit backfills namespaces ACKed while VM reconcile
 *      was off (public only, idempotently, without starving on unresolvable
 *      graphs) and watches ledgered copies that do not reach VM.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { metrics } from '@opentelemetry/api';
import {
  AggregationTemporality,
  InMemoryMetricExporter,
  MeterProvider,
  PeriodicExportingMetricReader,
} from '@opentelemetry/sdk-metrics';
import { MockChainAdapter, activeRpcRequestContext } from '@origintrail-official/dkg-chain';
import {
  DKG_ONTOLOGY,
  GRAPH_KA_CONTENT_SCOPE_VERSION,
  PROTOCOL_STORAGE_ACK_V2,
  PROTOCOL_STORAGE_UPDATE_ACK_V2,
  TypedEventBus,
  decodeStorageACK,
  encodePublishIntent,
  encodeUpdateIntent,
  isStorageACKDecline,
  MemoryLayer,
  STORAGE_ACK_DECLINE_CODES,
  SYSTEM_CONTEXT_GRAPHS,
  contextGraphDataGraphUri,
  contextGraphMetaGraphUri,
  contextGraphMetaUri,
  contextGraphSharedMemoryMetaUri,
  createGraphKnowledgeAssetScope,
  knowledgeAssetLayerGraphUri,
  rebuildMetrics,
} from '@origintrail-official/dkg-core';
import {
  STORAGE_ACK_LEDGER_GRAPH,
  STORAGE_ACK_LEDGER_PREDICATES as LEDGER,
  StorageACKHandler,
  computeFlatKCMerkleLeafCountV10,
  computeFlatKCRootV10,
  storageAckLedgerMarkUpdate,
  swmKaWriteLockKey,
  withKeyedLocks,
  generateKnowledgeAssetShareMetadata,
  storageAckLedgerEntryQuads,
  storeKnowledgeAssetWorkspaceHead,
  xsdDateTimeLiteral,
  generateSubGraphRegistration,
  hasSubGraphRegistration,
} from '@origintrail-official/dkg-publisher';
import {
  GraphManager,
  GraphSetIndexStore,
  OxigraphStore,
  activeDefaultStoreWorkPriority,
  type Quad,
  type TripleStore,
  type UpdateOptions,
} from '@origintrail-official/dkg-storage';
import { DKGAgent } from '../src/index.js';
import type { VmReconcileSchedulingRuntime } from '../src/vm-reconcile-dispatcher.js';
import { DKGAgentBase } from '../src/dkg-agent-base.js';
import type { ContextGraphSubscriptionRecord } from '../src/dkg-agent-types.js';
import type { RollingSubscriptionChecks } from '../src/context-graph-subscription-rolling-checks.js';
import {
  holdsCoreHostedOwnerDefinition,
  noteCoreHostedOwnerShare,
  pendingCoreHostedDefinitionHint,
  pendingCoreHostedDefinitionRefresh,
} from '../src/core-hosted-definition.js';
import { relayedShareRequest, signedEnvelope } from './_helpers/relayed-share-fixtures.js';

const AUTHOR = '0x1111111111111111111111111111111111111111';
const DKG = 'http://dkg.io/ontology/';
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

function ual(n: number): string {
  return `did:dkg:otp:20430/${AUTHOR}/${n}`;
}

function kaId(n: number): bigint {
  return (BigInt(AUTHOR) << 96n) | BigInt(n);
}

function recorder<A extends unknown[], R>(impl: (...args: A) => R) {
  const calls: A[] = [];
  const fn = (...args: A): R => {
    calls.push(args);
    return impl(...args);
  };
  return Object.assign(fn, { calls });
}

type Chain = MockChainAdapter & {
  getContextGraphAccessPolicy: (id: bigint) => Promise<number>;
  isContextGraphActiveOnChain: (id: bigint) => Promise<boolean>;
  getKAContextGraphId: (kaId: bigint) => Promise<bigint>;
  getMerkleRootCount: (kaId: bigint) => Promise<bigint>;
  getContextGraphNameHash: (id: bigint) => Promise<string | null>;
};

/**
 * On-chain names the tests' graphs committed (id -> name): the gate only
 * binds an ACK namespace that is its graph's committed name.
 */
const COMMITTED_NAMES = new Map<bigint, string>([
  [42n, 'public-cg'],
  [43n, 'curated-cg'],
  [45n, 'flaky-store-cg'],
  [46n, 'dormant-cg'],
  [48n, 'burst-cg'],
  [55n, 'update-e2e-cg'],
  [56n, 'sub-e2e-cg'],
]);

function nameHash(name: string): string {
  return ethers.keccak256(ethers.toUtf8Bytes(name)).toLowerCase();
}

type AuditStatus = Record<string, number | string | boolean | null>;

interface Internals {
  store: TripleStore;
  chain: Chain;
  started: boolean;
  vmReconcileRuntimeReady: boolean;
  subscribedContextGraphs: Map<string, {
    subscribed: boolean;
    coreHosted?: boolean;
    onChainId?: string;
  }>;
  vmReconcileScheduling: unknown;
  ensureVmReconcileScheduling(): VmReconcileSchedulingRuntime<unknown>;
  recordCoreHostedPublicCg(cgId: string, swmGraphId?: string, options?: { durable?: boolean }): Promise<string>;
  ensureStorageAckVmPromotion(request: {
    contextGraphId: string;
    swmGraphId?: string;
    operation: 'publish' | 'update';
    publisherPeerId?: string;
  }): Promise<{ ok: boolean; code?: string; message?: string }>;
  ensureStorageAckLedgerReady(): Promise<boolean>;
  runVmPromotionAudit(): Promise<AuditStatus>;
  vmReconcileEnabled(): boolean;
  cleanupExpiredSharedMemory(): Promise<number>;
  recordStorageAckDecline(code: string, now?: number): void;
  storageAckDeclinesLastHour(now?: number): Record<string, number>;
  reconcileStorageAckCopy(candidate: unknown, onChainId: string): Promise<boolean>;
  promotePendingStorageAckUpdates(now?: number): Promise<{ checked: number; promoted: number }>;
  promoteStorageAckPriorVersion(request: {
    contextGraphId: string;
    swmGraphId: string;
    kaUal: string;
    assertionVersion: string;
  }): void;
  storageAckPriorVersionFlights: Map<string, Promise<unknown>>;
  storageAckLedgerReady: boolean;
  storageAckDormantSince: Map<string, number>;
  vmPromotionBackfillBackoff: Map<string, unknown>;
  contextGraphSubscriptionDormancyById: Map<string, string>;
  contextGraphSubscriptionRollingChecks: RollingSubscriptionChecks;
  contextGraphSubscriptionRehydrationPromotionRuntime?: { request(): boolean; close(): Promise<void> };
  writeLocks: Map<string, Promise<void>>;
  readStorageAckKnowledgeAssetRootCount(kaUal: string, signal?: AbortSignal): Promise<bigint>;
  reconcileChainOrdinal(
    localCgId: string,
    onChainCgId: bigint,
    ordinal: number,
    headBlock: number | undefined,
  ): Promise<{ status: string }>;
}

interface SeededCopy {
  op: string;
  metaGraph: string;
  assertionGraph: string;
  head: string;
}

describe('core VM-promotion guarantees', () => {
  let agent: DKGAgent | null = null;
  const saved: ContextGraphSubscriptionRecord[] = [];
  let failSaves = false;
  const restoreStatics: Array<() => void> = [];

  afterEach(async () => {
    if (agent) {
      await agent.stop().catch(() => undefined);
      agent = null;
    }
    saved.length = 0;
    failSaves = false;
    for (const restore of restoreStatics.splice(0)) restore();
  });

  function setStatic(name: string, value: number): void {
    const statics = DKGAgentBase as unknown as Record<string, number>;
    const previous = statics[name];
    statics[name] = value;
    restoreStatics.push(() => { statics[name] = previous!; });
  }

  async function boot(config: Record<string, unknown> = {}): Promise<Internals> {
    const chain = new MockChainAdapter('otp:20430');
    agent = await DKGAgent.create({
      name: 'VmPromotionGate',
      chainAdapter: chain,
      nodeRole: 'core',
      contextGraphSubscriptionStore: {
        loadAll: async () => [],
        save: async (record) => {
          if (failSaves) throw new Error('subscription store unavailable');
          saved.push(record);
        },
        delete: async () => undefined,
      },
      ...config,
    });
    (agent as unknown as { node: unknown }).node = {
      peerId: '12D3KooWVmPromotionGate',
      libp2p: { getPeers: () => [] },
    };
    const internals = agent as unknown as Internals;
    internals.chain.isContextGraphActiveOnChain = async () => true;
    internals.chain.getContextGraphAccessPolicy = async () => 0;
    internals.chain.getContextGraphNameHash = async (id) => {
      const name = COMMITTED_NAMES.get(id);
      return name === undefined ? null : nameHash(name);
    };
    return internals;
  }

  async function seedCopy(
    store: TripleStore,
    input: {
      namespace: string;
      n: number;
      ageMs: number;
      version?: number;
      confirmedVersion?: number;
      ledger?: 'signed' | 'none';
      target?: string;
      registered?: boolean;
      subGraphName?: string;
      /** Share operation id prefix; anything but `storage-ack-` is an ordinary share. */
      opPrefix?: string;
    },
  ): Promise<SeededCopy> {
    const version = input.version ?? 1;
    const metaGraph = contextGraphSharedMemoryMetaUri(input.namespace, input.subGraphName);
    const shareOperationId = `${input.opPrefix ?? 'storage-ack-'}${input.namespace}-${input.n}-${version}`;
    const publishedAt = new Date(Date.now() - input.ageMs);
    const metadata = generateKnowledgeAssetShareMetadata({
      shareOperationId,
      contextGraphId: input.namespace,
      kaUal: ual(input.n),
      assertionVersion: version,
      publicTripleCount: 1,
      privateTripleCount: 0,
      publisherPeerId: 'publisher-peer',
      accessPolicy: 'public',
      allowedPeers: [],
      timestamp: publishedAt,
      subGraphName: input.subGraphName,
    }, metaGraph);
    await store.insert(metadata);
    await storeKnowledgeAssetWorkspaceHead({
      store,
      graphManager: new GraphManager(store),
      contextGraphId: input.namespace,
      kaUal: ual(input.n),
      assertionVersion: version,
      shareOperationId,
      subGraphName: input.subGraphName,
    });
    const assertionGraph = knowledgeAssetLayerGraphUri(
      input.namespace,
      MemoryLayer.SharedWorkingMemory,
      createGraphKnowledgeAssetScope(ual(input.n), version),
      input.subGraphName,
    );
    await store.insert([{
      subject: `urn:entity:${input.n}`,
      predicate: 'http://schema.org/name',
      object: `"ka ${input.n} v${version}"`,
      graph: assertionGraph,
    }]);
    const op = metadata[0]!.subject;
    if ((input.ledger ?? 'signed') === 'signed') {
      await store.insert(storageAckLedgerEntryQuads({
        operationSubject: op,
        namespace: input.namespace,
        metaGraph,
        contextGraphId: input.target ?? '55',
        kaUal: ual(input.n),
        assertionVersion: version,
        operation: version > 1 ? 'update' : 'publish',
        signedAt: publishedAt,
        subGraphName: input.subGraphName,
      }));
      if (input.registered) {
        await store.insert([{
          subject: op,
          predicate: LEDGER.registeredAt,
          object: xsdDateTimeLiteral(new Date()),
          graph: STORAGE_ACK_LEDGER_GRAPH,
        }]);
      }
    }
    if (input.confirmedVersion !== undefined) {
      await store.insert([
        { subject: ual(input.n), predicate: `${DKG}status`, object: '"confirmed"', graph: contextGraphMetaUri(input.namespace) },
        {
          subject: ual(input.n),
          predicate: `${DKG}assertionVersion`,
          object: `"${input.confirmedVersion}"^^<http://www.w3.org/2001/XMLSchema#integer>`,
          graph: contextGraphMetaUri(input.namespace),
        },
      ]);
    }
    return { op, metaGraph, assertionGraph, head: `${ual(input.n)}#dkg-swm-head` };
  }

  async function count(store: TripleStore, graph: string, subject?: string): Promise<number> {
    const pattern = subject ? `<${subject}> ?p ?o` : '?s ?p ?o';
    const result = await store.query(`SELECT * WHERE { GRAPH <${graph}> { ${pattern} } }`);
    return result.type === 'bindings' ? result.bindings.length : 0;
  }

  async function ledgerHas(store: TripleStore, op: string, predicate: string): Promise<boolean> {
    const result = await store.query(
      `ASK { GRAPH <${STORAGE_ACK_LEDGER_GRAPH}> { <${op}> <${predicate}> ?value } }`,
    );
    return result.type === 'boolean' && result.value;
  }

  describe('switch decoupling', () => {
    it('records a public graph core-hosted while only the peer-sync reconciler is off', async () => {
      const internals = await boot({ syncReconcilerEnabled: false });

      expect(internals.vmReconcileEnabled()).toBe(true);
      await expect(internals.recordCoreHostedPublicCg('42', 'public-cg')).resolves.toBe('recorded');

      expect(internals.subscribedContextGraphs.get('public-cg')).toMatchObject({
        coreHosted: true,
        subscribed: false,
        onChainId: '42',
      });
      expect(saved.find((record) => record.id === 'public-cg')?.coreHosted).toBe(true);
    });

    it('records nothing once chain-driven VM reconcile itself is switched off', async () => {
      const internals = await boot({ vmReconcilerEnabled: false });

      await expect(internals.recordCoreHostedPublicCg('42', 'public-cg'))
        .resolves.toBe('vm-reconcile-disabled');
      expect(internals.subscribedContextGraphs.has('public-cg')).toBe(false);
    });
  });

  describe('StorageACK finality gate', () => {
    it('commits only after the core-hosted row is durably written, once per graph', async () => {
      const internals = await boot();
      const policy = recorder(async () => 0);
      internals.chain.getContextGraphAccessPolicy = policy;

      await expect(internals.ensureStorageAckVmPromotion({
        contextGraphId: '42',
        swmGraphId: 'public-cg',
        operation: 'publish',
      })).resolves.toEqual({ ok: true });
      const writesAfterFirst = saved.filter((record) => record.id === 'public-cg').length;
      expect(writesAfterFirst).toBeGreaterThan(0);
      expect(saved.at(-1)).toMatchObject({ id: 'public-cg', coreHosted: true, onChainId: '42' });

      await expect(internals.ensureStorageAckVmPromotion({
        contextGraphId: '42',
        swmGraphId: 'public-cg',
        operation: 'update',
      })).resolves.toEqual({ ok: true });
      // The steady state costs neither chain reads nor store writes per ACK.
      expect(policy.calls).toHaveLength(1);
      expect(saved.filter((record) => record.id === 'public-cg')).toHaveLength(writesAfterFirst);
    });

    it('records the row under the ACK copy namespace: the numeric id for a direct publish', async () => {
      const internals = await boot();
      internals.subscribedContextGraphs.set('member-name', { subscribed: true, onChainId: '42' });

      await expect(internals.ensureStorageAckVmPromotion({ contextGraphId: '42', operation: 'publish' }))
        .resolves.toEqual({ ok: true });

      expect(internals.subscribedContextGraphs.get('42')).toMatchObject({ coreHosted: true, onChainId: '42' });
      expect(internals.subscribedContextGraphs.get('member-name')?.coreHosted).toBeUndefined();
    });

    it('shares one policy read and store write across a burst of first ACKs for a graph', async () => {
      const internals = await boot();
      let releasePolicy!: () => void;
      const policyGate = new Promise<void>((resolve) => { releasePolicy = resolve; });
      const policy = recorder(async () => {
        await policyGate;
        return 0;
      });
      internals.chain.getContextGraphAccessPolicy = policy;

      const burst = Array.from({ length: 5 }, () => internals.ensureStorageAckVmPromotion({
        contextGraphId: '48',
        swmGraphId: 'burst-cg',
        operation: 'publish',
      }));
      releasePolicy();

      await expect(Promise.all(burst)).resolves.toEqual(Array.from({ length: 5 }, () => ({ ok: true })));
      expect(policy.calls).toHaveLength(1);
    });

    it('declines permanently when VM reconcile is switched off', async () => {
      const internals = await boot({ vmReconcilerEnabled: false });

      await expect(internals.ensureStorageAckVmPromotion({ contextGraphId: '42', operation: 'publish' }))
        .resolves.toMatchObject({ ok: false, code: STORAGE_ACK_DECLINE_CODES.CORE_VM_PROMOTION_DISABLED });
    });

    it('declines permanently for a curated graph and records nothing', async () => {
      const internals = await boot();
      internals.chain.getContextGraphAccessPolicy = async () => 1;

      await expect(internals.ensureStorageAckVmPromotion({
        contextGraphId: '43',
        swmGraphId: 'curated-cg',
        operation: 'publish',
      })).resolves.toMatchObject({ ok: false, code: STORAGE_ACK_DECLINE_CODES.CORE_VM_PROMOTION_DISABLED });
      expect(internals.subscribedContextGraphs.has('curated-cg')).toBe(false);
    });

    it('declines permanently when the namespace reconciles another live graph', async () => {
      const internals = await boot();
      internals.subscribedContextGraphs.set('shared-name', { subscribed: true, onChainId: '7' });

      await expect(internals.ensureStorageAckVmPromotion({
        contextGraphId: '42',
        swmGraphId: 'shared-name',
        operation: 'publish',
      })).resolves.toMatchObject({ ok: false, code: STORAGE_ACK_DECLINE_CODES.CORE_VM_PROMOTION_DISABLED });
      expect(internals.subscribedContextGraphs.get('shared-name')).toEqual({ subscribed: true, onChainId: '7' });
    });

    it('declines transiently while the graph is not live on chain', async () => {
      const internals = await boot();
      internals.chain.isContextGraphActiveOnChain = async () => false;

      await expect(internals.ensureStorageAckVmPromotion({ contextGraphId: '44', operation: 'publish' }))
        .resolves.toMatchObject({ ok: false, code: STORAGE_ACK_DECLINE_CODES.CORE_VM_PROMOTION_UNAVAILABLE });
    });

    it('declines transiently while the namespace row is dormant, without touching it', async () => {
      const internals = await boot();
      (internals as any).contextGraphSubscriptionDormancyById.set('dormant-cg', 'authorityUnavailable');

      await expect(internals.ensureStorageAckVmPromotion({
        contextGraphId: '46',
        swmGraphId: 'dormant-cg',
        operation: 'publish',
      })).resolves.toMatchObject({ ok: false, code: STORAGE_ACK_DECLINE_CODES.CORE_VM_PROMOTION_UNAVAILABLE });
      expect(internals.subscribedContextGraphs.has('dormant-cg')).toBe(false);
      expect(saved).toHaveLength(0);
    });

    it('keys dormancy under the namespace the recorder uses, however the request spells the id', async () => {
      const internals = await boot();
      internals.contextGraphSubscriptionDormancyById.set('46', 'authorityUnavailable');

      await expect(internals.ensureStorageAckVmPromotion({ contextGraphId: '046', operation: 'publish' }))
        .resolves.toMatchObject({ ok: false, code: STORAGE_ACK_DECLINE_CODES.CORE_VM_PROMOTION_UNAVAILABLE });
      expect([...internals.storageAckDormantSince.keys()]).toEqual(['46']);
    });

    it('declines transiently when the core-hosted row cannot be persisted, then recovers', async () => {
      const internals = await boot();
      failSaves = true;

      await expect(internals.ensureStorageAckVmPromotion({
        contextGraphId: '45',
        swmGraphId: 'flaky-store-cg',
        operation: 'publish',
      })).resolves.toMatchObject({ ok: false, code: STORAGE_ACK_DECLINE_CODES.CORE_VM_PROMOTION_UNAVAILABLE });

      failSaves = false;
      await expect(internals.ensureStorageAckVmPromotion({
        contextGraphId: '45',
        swmGraphId: 'flaky-store-cg',
        operation: 'publish',
      })).resolves.toEqual({ ok: true });
      expect(saved.at(-1)).toMatchObject({ id: 'flaky-store-cg', coreHosted: true });
    });

    it('declines transiently while a started agent has not armed VM reconcile yet', async () => {
      const internals = await boot();
      internals.started = true;
      internals.vmReconcileRuntimeReady = false;

      await expect(internals.ensureStorageAckVmPromotion({ contextGraphId: '42', operation: 'publish' }))
        .resolves.toMatchObject({ ok: false, code: STORAGE_ACK_DECLINE_CODES.CORE_VM_PROMOTION_UNAVAILABLE });
      internals.started = false;
    });

    it('counts StorageACK declines per code over the last hour', async () => {
      const internals = await boot();
      const now = Date.now();
      internals.recordStorageAckDecline('CORE_VM_PROMOTION_UNAVAILABLE', now - 2 * HOUR);
      internals.recordStorageAckDecline('CORE_VM_PROMOTION_UNAVAILABLE', now - 30 * 60_000);
      internals.recordStorageAckDecline('CORE_VM_PROMOTION_UNAVAILABLE', now);
      internals.recordStorageAckDecline('BYTESIZE_UNDERCLAIM', now);

      expect(internals.storageAckDeclinesLastHour(now)).toEqual({
        CORE_VM_PROMOTION_UNAVAILABLE: 2,
        BYTESIZE_UNDERCLAIM: 1,
      });
    });
  });

  describe('retention of StorageACK copies', () => {
    it('keeps ledgered unpromoted copies past the TTL and expires promoted, stamped and unledgered ones', async () => {
      const internals = await boot({ sharedMemoryTtlMs: 60_000 });
      await internals.ensureStorageAckLedgerReady();
      const cg = 'ttl-ack-cg';
      const retained = await seedCopy(internals.store, { namespace: cg, n: 20, ageMs: HOUR });
      const promoted = await seedCopy(internals.store, { namespace: cg, n: 21, ageMs: HOUR, confirmedVersion: 1 });
      const stamped = await seedCopy(internals.store, { namespace: cg, n: 22, ageMs: HOUR });
      await internals.store.insert([{
        subject: stamped.op,
        predicate: LEDGER.unregisteredAt,
        object: xsdDateTimeLiteral(new Date()),
        graph: STORAGE_ACK_LEDGER_GRAPH,
      }]);
      // A declined request, a gossip-chosen id or an SWM-synced copy: no ledger row.
      const unsigned = await seedCopy(internals.store, { namespace: cg, n: 23, ageMs: HOUR, ledger: 'none' });

      await internals.cleanupExpiredSharedMemory();

      expect(await count(internals.store, retained.metaGraph, retained.op)).toBeGreaterThan(0);
      expect(await count(internals.store, retained.metaGraph, retained.head)).toBeGreaterThan(0);
      expect(await count(internals.store, retained.assertionGraph)).toBe(1);
      for (const expired of [promoted, stamped, unsigned]) {
        expect(await count(internals.store, expired.metaGraph, expired.op)).toBe(0);
        expect(await count(internals.store, expired.metaGraph, expired.head)).toBe(0);
        expect(await count(internals.store, expired.assertionGraph)).toBe(0);
      }
      // The ledger row goes with the copy.
      expect(await count(internals.store, STORAGE_ACK_LEDGER_GRAPH, stamped.op)).toBe(0);
    });

    it('releases an update copy only once VM holds its version, not an older one', async () => {
      const internals = await boot({ sharedMemoryTtlMs: 60_000 });
      await internals.ensureStorageAckLedgerReady();
      const cg = 'ttl-update-cg';
      const update = await seedCopy(internals.store, {
        namespace: cg, n: 24, ageMs: HOUR, version: 2, confirmedVersion: 1,
      });

      await internals.cleanupExpiredSharedMemory();
      expect(await count(internals.store, update.metaGraph, update.op)).toBeGreaterThan(0);

      await internals.store.deleteByPattern({ graph: contextGraphMetaUri(cg), subject: ual(24) });
      await internals.store.insert([
        { subject: ual(24), predicate: `${DKG}status`, object: '"confirmed"', graph: contextGraphMetaUri(cg) },
        {
          subject: ual(24),
          predicate: `${DKG}assertionVersion`,
          object: '"2"^^<http://www.w3.org/2001/XMLSchema#integer>',
          graph: contextGraphMetaUri(cg),
        },
      ]);
      await internals.cleanupExpiredSharedMemory();
      expect(await count(internals.store, update.metaGraph, update.op)).toBe(0);
    });

    it('applies the ceiling only to copies without a known target that were never seen registered on chain', async () => {
      const internals = await boot({ sharedMemoryTtlMs: 60_000 });
      await internals.ensureStorageAckLedgerReady();
      const cg = 'ttl-ceiling-cg';
      const unproven = await seedCopy(internals.store, { namespace: cg, n: 25, ageMs: 100 * DAY });
      await internals.store.deleteByPattern({ graph: STORAGE_ACK_LEDGER_GRAPH, subject: unproven.op, predicate: LEDGER.contextGraphId });
      const registered = await seedCopy(internals.store, {
        namespace: cg, n: 26, ageMs: 100 * DAY, registered: true,
      });

      await internals.cleanupExpiredSharedMemory();

      expect(await count(internals.store, unproven.metaGraph, unproven.op)).toBe(0);
      expect(await count(internals.store, registered.metaGraph, registered.op)).toBeGreaterThan(0);
      expect(await count(internals.store, registered.assertionGraph)).toBe(1);
    });

    it('keeps a head shared with a retained ACK copy when an older alias operation expires', async () => {
      const internals = await boot({ sharedMemoryTtlMs: 60_000 });
      await internals.ensureStorageAckLedgerReady();
      const cg = 'ttl-alias-cg';
      const retained = await seedCopy(internals.store, { namespace: cg, n: 30, ageMs: HOUR });
      const originatorOp = `urn:dkg:share:${cg}:originator-30`;
      await internals.store.insert([
        { subject: originatorOp, predicate: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type', object: `${DKG}WorkspaceOperation`, graph: retained.metaGraph },
        { subject: originatorOp, predicate: `${DKG}shareOperationId`, object: '"originator-30"', graph: retained.metaGraph },
        { subject: originatorOp, predicate: `${DKG}publishedAt`, object: `"${new Date(Date.now() - 2 * HOUR).toISOString()}"^^<http://www.w3.org/2001/XMLSchema#dateTime>`, graph: retained.metaGraph },
        { subject: originatorOp, predicate: `${DKG}contentScopeVersion`, object: '"2"^^<http://www.w3.org/2001/XMLSchema#integer>', graph: retained.metaGraph },
        { subject: originatorOp, predicate: `${DKG}kaUal`, object: ual(30), graph: retained.metaGraph },
        // The head carries both operation ids as aliases.
        { subject: retained.head, predicate: `${DKG}shareOperationId`, object: '"originator-30"', graph: retained.metaGraph },
      ]);

      await internals.cleanupExpiredSharedMemory();

      expect(await count(internals.store, retained.metaGraph, originatorOp)).toBe(0);
      expect(await count(internals.store, retained.metaGraph, retained.op)).toBeGreaterThan(0);
      expect(await count(internals.store, retained.metaGraph, retained.head)).toBeGreaterThan(0);
      expect(await count(internals.store, retained.assertionGraph)).toBe(1);
    });

    it('grandfathers pre-ledger copies once, and never copies stored after the ledger started', async () => {
      const internals = await boot({ sharedMemoryTtlMs: 60_000 });
      const historical = await seedCopy(internals.store, { namespace: 'legacy-cg', n: 31, ageMs: HOUR, ledger: 'none' });

      await expect(internals.ensureStorageAckLedgerReady()).resolves.toBe(true);
      expect(await ledgerHas(internals.store, historical.op, LEDGER.grandfathered)).toBe(true);
      const later = await seedCopy(internals.store, { namespace: 'legacy-cg', n: 32, ageMs: HOUR, ledger: 'none' });
      await internals.cleanupExpiredSharedMemory();

      expect(await count(internals.store, historical.metaGraph, historical.op)).toBeGreaterThan(0);
      expect(await count(internals.store, later.metaGraph, later.op)).toBe(0);
    });

    it('visits an undeclared slash-named namespace it holds ledgered copies for', async () => {
      // `<curator>/<name>` SWM ids are listed as context graphs only with a
      // declaration; the ledger makes cleanup visit them regardless.
      const internals = await boot({ sharedMemoryTtlMs: 60_000 });
      await internals.ensureStorageAckLedgerReady();
      const namespace = `${AUTHOR}/remapped-project`;
      const promoted = await seedCopy(internals.store, { namespace, n: 34, ageMs: HOUR, confirmedVersion: 1 });
      const owed = await seedCopy(internals.store, { namespace, n: 35, ageMs: HOUR });

      await internals.cleanupExpiredSharedMemory();

      expect(await count(internals.store, promoted.metaGraph, promoted.op)).toBe(0);
      expect(await count(internals.store, owed.metaGraph, owed.op)).toBeGreaterThan(0);
    });

    it('keeps young pre-ledger ACK copies while the ledger is not ready, and still expires other shares', async () => {
      const internals = await boot({ sharedMemoryTtlMs: 60_000 }) as Internals & Record<string, any>;
      internals.ensureStorageAckLedgerReady = async () => false;
      const preLedger = await seedCopy(internals.store, { namespace: 'pre-ledger-cg', n: 20, ageMs: HOUR, ledger: 'none' });
      const share = await seedCopy(internals.store, {
        namespace: 'pre-ledger-cg', n: 21, ageMs: HOUR, ledger: 'none', opPrefix: 'share-',
      });

      await internals.cleanupExpiredSharedMemory();

      expect(await count(internals.store, preLedger.metaGraph, preLedger.op)).toBeGreaterThan(0);
      expect(await count(internals.store, preLedger.metaGraph, preLedger.head)).toBeGreaterThan(0);
      expect(await count(internals.store, preLedger.assertionGraph)).toBe(1);
      expect(await count(internals.store, share.metaGraph, share.op)).toBe(0);
      expect(await count(internals.store, share.metaGraph, share.head)).toBe(0);
    });

    it('does not retain copies on a node that never signed them', async () => {
      const internals = await boot({ sharedMemoryTtlMs: 60_000, nodeRole: 'edge' });
      const synced = await seedCopy(internals.store, { namespace: 'edge-cg', n: 33, ageMs: HOUR, ledger: 'none' });

      await internals.cleanupExpiredSharedMemory();

      expect(await count(internals.store, synced.metaGraph, synced.op)).toBe(0);
    });
  });

  describe('ACK promotion audit', () => {
    it('normalizes positional IDs and skips namespace RPC when disabled or closed', async () => {
      const agent = await boot() as Internals & Record<string, any>;
      const name = vi.fn(async () => null);
      agent.chain.getContextGraphNameHash = name;
      const record = (id: string, local?: string) => (agent as any).recordCoreHostedPublicCg(id, local, {
        namespaceVerified: true, durable: true, nudge: false,
      });
      agent.chain.getContextGraphAccessPolicy = async () => 0;
      await expect(record('007')).resolves.toBe('recorded');
      expect(agent.subscribedContextGraphs.has('007')).toBe(false);
      expect(saved.length).toBeGreaterThan(0);
      for (const row of saved) expect(row).toMatchObject({ id: '7', onChainId: '7' });
      expect(agent.subscribedContextGraphs.get('7')?.onChainId).toBe('7');
      vi.spyOn(agent, 'vmReconcileEnabled').mockReturnValue(false);
      await expect(record('008', 'named')).resolves.toBe('vm-reconcile-disabled');
      agent.coreHostRecordingsClosed = true;
      await expect(record('008', 'named')).resolves.toBe('closed');
      expect(name).not.toHaveBeenCalled();
    });

    it('leaves a stale ledger binding untouched when the replacement names a different graph', async () => {
      const agent = await boot() as Internals & Record<string, any>;
      const namespace = nameHash('literal named graph');
      const stale = nameHash('retired graph');
      agent.chain.getContextGraphAccessPolicy = async () => 0;
      agent.chain.getKAContextGraphId = async () => 0n;
      agent.chain.isContextGraphActiveOnChain = async id => id === 7n;
      const name = vi.fn(async () => nameHash('another graph'));
      agent.chain.getContextGraphNameHash = name;
      await agent.ensureStorageAckLedgerReady();
      await seedCopy(agent.store, { namespace, n: 85, ageMs: 0, target: '7' });
      const before = agent.setContextGraphSubscription(namespace, {
        syncMode: 'always-on', subscribed: false, synced: false, coreHosted: false,
        onChainId: '5', onChainHash: stale, lastReconciledOrdinal: 17,
      }, { persist: false });
      const generation = agent.contextGraphBindingState.capture(namespace);
      const cursor = { watermark: 17, ahead: new Map(), scanOrdinal: 18 };
      agent.reconcileCursors.set(namespace, cursor);
      expect(await agent.runVmPromotionAudit()).toMatchObject({ backfilledGraphs: 0, unresolvedGraphs: 1 });
      expect(name).toHaveBeenCalledWith(7n);
      expect(agent.contextGraphBindingState.capture(namespace)).toBe(generation);
      expect(agent.subscribedContextGraphs.get(namespace)).toBe(before);
      expect(agent.reconcileCursors.get(namespace)).toBe(cursor);
      expect(agent.wireIdToLocalCgId.get(stale)).toBe(namespace);
      expect(saved.some(record => record.id === namespace)).toBe(false);
    });

    it('cancels a stalled local namespace lookup without losing the caller-verified fallback', async () => {
      const agent = await boot({ authorityReadTimeoutMs: 50 }) as Internals & Record<string, any>;
      agent.chain.getContextGraphAccessPolicy = async () => 0;
      agent.chain.getContextGraphNameHash = async () => null;
      const aborted = vi.fn();
      agent.getContextGraphOnChainId = (_name: string, { signal }: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => signal.addEventListener('abort', () => {
          aborted();
          reject(signal.reason);
        }, { once: true }));
      await expect((agent as any).recordCoreHostedPublicCg('7', 'demo', {
        namespaceVerified: true, nudge: false,
      })).resolves.toBe('recorded');
      expect(aborted).toHaveBeenCalledOnce();
    });

    it.each(['retired', 'live', 'contradiction', 'timeout'])('checks a verified positional rebind against a %s predecessor', async scenario => {
      const agent = await boot({ authorityReadTimeoutMs: 50 }) as Internals & Record<string, any>;
      agent.chain.getContextGraphAccessPolicy = async () => 0;
      agent.chain.isContextGraphActiveOnChain = async id => id === 7n || scenario === 'live';
      const stall = vi.fn(() => new Promise<string>(() => {}));
      agent.chain.getContextGraphNameHash = scenario === 'timeout' ? stall
        : scenario === 'contradiction' ? async () => nameHash('other') : undefined;
      agent.setContextGraphSubscription('demo', {
        subscribed: false, coreHosted: true, synced: false, syncMode: 'always-on', onChainId: '5',
        onChainHash: nameHash('demo'), lastReconciledOrdinal: 8,
      }, { persist: false });
      const before = agent.subscribedContextGraphs.get('demo');
      const outcome = await agent.recordCoreHostedPublicCg('7', 'demo', {
        namespaceVerified: true, durable: true, nudge: false,
      });
      expect(before).toMatchObject({ onChainId: '5', lastReconciledOrdinal: 8 });
      if (scenario === 'timeout') expect(stall).toHaveBeenCalledWith(7n);
      if (scenario === 'retired' || scenario === 'timeout') {
        expect(outcome).toBe('recorded');
        expect(saved.at(-1)).toMatchObject({ id: 'demo', onChainId: '7', lastReconciledOrdinal: 0 });
      } else {
        expect(outcome).toBe(scenario === 'live' ? 'namespace-conflict' : 'binding-pending');
        expect(agent.subscribedContextGraphs.get('demo')).toBe(before);
        expect(saved).toEqual([]);
      }
    });

    it.each(['replacement', 'candidate'])('commits the named ACK after a %s without stale progress', async scenario => {
      const a = await boot() as Internals & Record<string, any>;
      const namespace = 'ack-retry';
      const commitment = nameHash(namespace);
      const member = scenario === 'candidate';
      a.chain.getContextGraphNameHash = vi.fn(async () => commitment);
      a.chain.getContextGraphAccessPolicy = async () => 0;
      a.chain.isContextGraphActiveOnChain = async id => id === 7n;
      a.setContextGraphSubscription(namespace, {
        subscribed: member, coreHosted: !member, synced: false, syncMode: 'always-on', onChainHash: commitment,
        ...(!member && { onChainId: '5', lastReconciledOrdinal: 17 }),
      }, { persist: false });
      const row = a.subscribedContextGraphs.get(namespace);
      const state = a.contextGraphBindingState;
      if (member) {
        state.bindReverseCandidate(namespace, row, '7', commitment);
        expect(state.currentBindingFor(namespace, row)).toMatchObject({ bindingKind: 'reverse-name-hash', onChainId: '7' });
      }
      a.reconcileCursors.set(namespace, { watermark: 17, ahead: new Map(), scanOrdinal: 18 });
      const request = { contextGraphId: '7', swmGraphId: namespace, operation: 'publish' as const };
      if (!member) {
        failSaves = true;
        await expect(a.ensureStorageAckVmPromotion(request)).resolves.toMatchObject({
          ok: false, code: STORAGE_ACK_DECLINE_CODES.CORE_VM_PROMOTION_UNAVAILABLE,
        });
        expect(saved).toEqual([]);
        failSaves = false;
      }
      await expect(a.ensureStorageAckVmPromotion(request)).resolves.toEqual({ ok: true });
      expect(a.chain.getContextGraphNameHash).toHaveBeenCalledWith(7n);
      const current = a.subscribedContextGraphs.get(namespace);
      expect(state.currentBindingFor(namespace, current)).toMatchObject({ bindingKind: 'authoritative', onChainId: '7' });
      expect(current).toMatchObject({ subscribed: member, coreHosted: true, onChainId: '7' });
      if (member) expect(state.currentBindingFor(namespace, row)).toBeUndefined();
      expect(a.reconcileCursors.has(namespace)).toBe(false);
      expect(saved.at(-1)).toMatchObject({ id: namespace, onChainId: '7', coreHosted: true,
        ...(!member && { lastReconciledOrdinal: 0 }) });
    });

    it('backs off a stalled namespace lookup while backfilling the next graph', async () => {
      const agent = await boot({ authorityReadTimeoutMs: 50 }) as Internals & Record<string, any>;
      const namespace = 'a-stalled';
      agent.chain.getContextGraphAccessPolicy = async () => 0;
      agent.chain.getKAContextGraphId = async () => 0n;
      agent.chain.isContextGraphActiveOnChain = async id => id !== 5n;
      let finish!: (value: string) => void;
      const delayed = new Promise<string>(resolve => { finish = resolve; });
      const name = vi.fn(async (id: bigint) => id === 7n ? delayed : nameHash('z-next'));
      agent.chain.getContextGraphNameHash = name;
      await agent.ensureStorageAckLedgerReady();
      await seedCopy(agent.store, { namespace, n: 85, ageMs: 0, target: '7' });
      await seedCopy(agent.store, { namespace: 'z-next', n: 86, ageMs: 0, target: '8' });
      agent.setContextGraphSubscription(namespace, {
        syncMode: 'always-on', subscribed: false, synced: false, coreHosted: false,
        onChainId: '5', onChainHash: nameHash('earlier'), lastReconciledOrdinal: 17,
      }, { persist: false });
      expect(await agent.runVmPromotionAudit()).toMatchObject({ backfilledGraphs: 1, unresolvedGraphs: 1 });
      expect(name).toHaveBeenCalledWith(7n);
      expect(agent.vmPromotionBackfillBackoff.has(namespace)).toBe(true);
      finish(nameHash(namespace));
      await new Promise<void>(resolve => setImmediate(resolve));
      await agent.resolveHostingNamespace('7', namespace);
      expect(name.mock.calls.filter(([id]) => id === 7n)).toHaveLength(2);
      expect(agent.subscribedContextGraphs.get(namespace)?.onChainId).toBe('5');
      expect(saved.at(-1)).toMatchObject({ id: 'z-next', onChainId: '8', coreHosted: true });
    });

    it.each(['5', '005'])('repairs a stale wire hash from retired ledger graph %s without a new ACK', async retired => {
      const agent = await boot() as Internals & Record<string, any>;
      const namespace = nameHash('literal named graph');
      const stale = nameHash('retired graph');
      const current = nameHash(namespace);
      agent.chain.getContextGraphAccessPolicy = async () => 0;
      agent.chain.getKAContextGraphId = async () => 0n;
      agent.chain.isContextGraphActiveOnChain = async id => id === 7n;
      const name = vi.fn(async (id: bigint) => id === 7n ? current : null);
      agent.chain.getContextGraphNameHash = name;
      await agent.ensureStorageAckLedgerReady();
      await seedCopy(agent.store, { namespace, n: 85, ageMs: 0, target: '7' });
      agent.setContextGraphSubscription(namespace, {
        syncMode: 'always-on', subscribed: false, synced: false, coreHosted: false,
        onChainId: retired, onChainHash: stale, lastReconciledOrdinal: 17,
      }, { persist: false });
      agent.reconcileCursors.set(namespace, { watermark: 17, ahead: new Map(), scanOrdinal: 18 });
      expect(await agent.runVmPromotionAudit()).toMatchObject({ backfilledGraphs: 1, unresolvedGraphs: 0 });
      expect(agent.reconcileCursors.has(namespace)).toBe(false);
      const rebound = saved.filter(record => record.id === namespace && record.onChainId === '7');
      expect(rebound.length).toBeGreaterThan(0);
      for (const record of rebound) expect(record).toMatchObject({
        onChainHash: current, coreHosted: true, lastReconciledOrdinal: 0,
      });
      expect(name).toHaveBeenCalledWith(7n);
      expect(agent.subscribedContextGraphs.get(namespace)).toMatchObject({
        onChainId: '7', onChainHash: current, coreHosted: true, lastReconciledOrdinal: 0,
      });
      expect(agent.wireIdToLocalCgId.get(current)).toBe(namespace);
      expect(agent.wireIdToLocalCgId.has(stale)).toBe(false);
    });

    it('backfills public namespaces holding ACK copies, skips curated ones, and is idempotent', async () => {
      const internals = await boot() as Internals & Record<string, any>;
      const policy = recorder(async (id: bigint) => (id === 56n ? 1 : 0));
      internals.chain.getContextGraphAccessPolicy = policy;
      internals.chain.getKAContextGraphId = async () => 0n;
      // A grandfathered cleartext namespace (no signed target) resolves through
      // the ontology on adapters without a finalized authority index, as a
      // claim this chain proves (#2777): slot 57 commits the namespace's name,
      // as this node read it from its chain.
      internals.onChainContextGraphFacts.set('57', {
        onChainId: '57',
        nameHash: nameHash('named-public'),
        owner: null,
        accessPolicy: 0,
        publishPolicy: null,
        publishAuthority: null,
        createdAt: null,
        active: true,
        observedAtBlock: 1,
      });
      await internals.store.insert([{
        subject: 'did:dkg:context-graph:named-public',
        predicate: `${DKG_ONTOLOGY.DKG_CONTEXT_GRAPH}OnChainId`,
        object: '"57"',
        graph: contextGraphDataGraphUri(SYSTEM_CONTEXT_GRAPHS.ONTOLOGY),
      }]);
      await seedCopy(internals.store, { namespace: 'named-public', n: 3, ageMs: 60_000, ledger: 'none' });
      await internals.ensureStorageAckLedgerReady();
      await seedCopy(internals.store, { namespace: 'signed-public', n: 1, ageMs: 0, target: '55' });
      await seedCopy(internals.store, { namespace: 'signed-curated', n: 2, ageMs: 0, target: '56' });

      const first = await internals.runVmPromotionAudit();

      expect(first).toMatchObject({ namespacesWithAckCopies: 3, backfilledGraphs: 2, unresolvedGraphs: 0 });
      expect(internals.subscribedContextGraphs.get('signed-public')).toMatchObject({ coreHosted: true, onChainId: '55' });
      expect(internals.subscribedContextGraphs.get('named-public')).toMatchObject({ coreHosted: true, onChainId: '57' });
      expect(internals.subscribedContextGraphs.has('signed-curated')).toBe(false);
      expect([...new Set(saved.map((record) => record.id))].sort()).toEqual(['named-public', 'signed-public']);

      const policyReads = policy.calls.length;
      const writes = saved.length;
      const second = await internals.runVmPromotionAudit();

      expect(second).toMatchObject({ backfilledGraphs: 2 });
      expect(policy.calls).toHaveLength(policyReads);
      expect(saved).toHaveLength(writes);
    });

    it('prunes ledger rows whose copy is gone and keeps the rows of live copies', async () => {
      const internals = await boot();
      await internals.ensureStorageAckLedgerReady();
      const live = await seedCopy(internals.store, { namespace: 'prune-cg', n: 40, ageMs: 0 });
      const gone = await seedCopy(internals.store, { namespace: 'prune-cg', n: 41, ageMs: 0 });
      await internals.store.deleteByPattern({ graph: gone.metaGraph, subject: gone.op });

      await internals.runVmPromotionAudit();

      expect(await ledgerHas(internals.store, live.op, LEDGER.signedAt)).toBe(true);
      expect(await count(internals.store, STORAGE_ACK_LEDGER_GRAPH, gone.op)).toBe(0);
    });

    it('pages past namespaces it cannot resolve instead of retrying them every pass', async () => {
      setStatic('VM_PROMOTION_BACKFILL_PAGE_SIZE', 4);
      setStatic('VM_PROMOTION_AUDIT_MAX_RECORDS', 2);
      const internals = await boot();
      internals.chain.getKAContextGraphId = async () => 0n;
      await internals.ensureStorageAckLedgerReady();
      // Six namespaces the chain says are not live, sorting ahead of one that is.
      for (let index = 0; index < 6; index += 1) {
        await seedCopy(internals.store, { namespace: `a-dead-${index}`, n: 100 + index, ageMs: 0, target: `${900 + index}` });
      }
      await seedCopy(internals.store, { namespace: 'z-live', n: 200, ageMs: 0, target: '77' });
      internals.chain.isContextGraphActiveOnChain = async (id) => id === 77n;

      for (let pass = 0; pass < 5 && !internals.subscribedContextGraphs.has('z-live'); pass += 1) {
        await internals.runVmPromotionAudit();
      }

      expect(internals.subscribedContextGraphs.get('z-live')).toMatchObject({ coreHosted: true, onChainId: '77' });
    });

    it('pages past a full page holding a system namespace instead of restarting at the first page', async () => {
      setStatic('VM_PROMOTION_BACKFILL_PAGE_SIZE', 2);
      const internals = await boot();
      internals.chain.getKAContextGraphId = async () => 0n;
      await internals.ensureStorageAckLedgerReady();
      // Sorted ledger namespaces: the first page is `aaa-public` and the
      // system graph `agents`, which the backfill never records.
      await seedCopy(internals.store, { namespace: 'aaa-public', n: 140, ageMs: 0, target: '42' });
      await seedCopy(internals.store, { namespace: 'agents', n: 141, ageMs: 0, target: '44' });
      await seedCopy(internals.store, { namespace: 'zz-later', n: 142, ageMs: 0, target: '77' });

      for (let pass = 0; pass < 4 && !internals.subscribedContextGraphs.has('zz-later'); pass += 1) {
        await internals.runVmPromotionAudit();
      }

      expect(internals.subscribedContextGraphs.get('aaa-public')).toMatchObject({ coreHosted: true, onChainId: '42' });
      expect(internals.subscribedContextGraphs.get('zz-later')).toMatchObject({ coreHosted: true, onChainId: '77' });
    });

    it('marks ACKed copies registered on chain, promotes them per asset, and never lets them expire', async () => {
      const internals = await boot({ sharedMemoryTtlMs: DAY });
      await internals.ensureStorageAckLedgerReady();
      await internals.recordCoreHostedPublicCg('55', 'watched-cg');
      internals.chain.getKAContextGraphId = async (id) => (id === kaId(10) ? 55n : 0n);
      internals.chain.getMerkleRootCount = async (id) => (id === kaId(10) ? 1n : 0n);
      const reconciled: string[] = [];
      (internals as any).reconcileStorageAckCopy = async (candidate: { kaUal: string }) => {
        reconciled.push(candidate.kaUal);
        return false;
      };
      const stalled = await seedCopy(internals.store, { namespace: 'watched-cg', n: 10, ageMs: 2 * HOUR });

      const status = await internals.runVmPromotionAudit();

      expect(status).toMatchObject({ staleUnpromotedCopies: 1, stalledOnChain: 1, retriesTriggered: 1 });
      expect(reconciled).toEqual([ual(10)]);
      expect(await ledgerHas(internals.store, stalled.op, LEDGER.registeredAt)).toBe(true);
    });

    it('has the sweep count the graph\'s assets on the chain, since the index may have missed one', async () => {
      const internals = await boot({ sharedMemoryTtlMs: DAY });
      await internals.ensureStorageAckLedgerReady();
      await internals.recordCoreHostedPublicCg('55', 'watched-cg');
      internals.chain.getKAContextGraphId = async () => 55n;
      internals.chain.getMerkleRootCount = async () => 1n;
      (internals as any).reconcileStorageAckCopy = async () => false;
      await seedCopy(internals.store, { namespace: 'watched-cg', n: 10, ageMs: 2 * HOUR });
      const scheduling = internals.ensureVmReconcileScheduling();
      const listed = { count: 1n, lastKaId: 10n, blockNumber: 100 };
      const agreed = () => scheduling.liveCounts.agreedOn('watched-cg', 55n, listed);
      scheduling.liveCounts.compare('watched-cg', 55n)(listed);
      expect(agreed()).toBe(true);
      const swept: unknown[] = [];
      vi.spyOn(scheduling, 'triggerPeriodic').mockImplementation((key) => { swept.push([key, agreed()]); });

      await internals.runVmPromotionAudit();

      expect(swept).toEqual([['watched-cg', false]]);
    });

    it('stamps a copy chain-absent only on a second observation, past the TTL', async () => {
      setStatic('VM_PROMOTION_AUDIT_INTERVAL_MS', 1);
      const internals = await boot({ sharedMemoryTtlMs: DAY });
      await internals.ensureStorageAckLedgerReady();
      await internals.recordCoreHostedPublicCg('55', 'absent-cg');
      internals.chain.getKAContextGraphId = async () => 0n;
      internals.chain.getMerkleRootCount = async () => 0n;
      const old = await seedCopy(internals.store, { namespace: 'absent-cg', n: 11, ageMs: 2 * DAY });
      const young = await seedCopy(internals.store, { namespace: 'absent-cg', n: 12, ageMs: 2 * HOUR });

      await internals.runVmPromotionAudit();
      expect(await ledgerHas(internals.store, old.op, LEDGER.absentSeenAt)).toBe(true);
      expect(await ledgerHas(internals.store, old.op, LEDGER.unregisteredAt)).toBe(false);

      await new Promise((resolve) => setTimeout(resolve, 5));
      const status = await internals.runVmPromotionAudit();

      expect(status).toMatchObject({ notRegisteredOnChain: 2, expiredUnregisteredCopies: 1 });
      expect(await ledgerHas(internals.store, old.op, LEDGER.unregisteredAt)).toBe(true);
      // A younger copy may belong to a publish still in flight.
      expect(await ledgerHas(internals.store, young.op, LEDGER.absentSeenAt)).toBe(false);
      expect(await ledgerHas(internals.store, young.op, LEDGER.unregisteredAt)).toBe(false);
    });

    it('never stamps on an ambiguous chain answer', async () => {
      setStatic('VM_PROMOTION_AUDIT_INTERVAL_MS', 1);
      const internals = await boot({ sharedMemoryTtlMs: DAY });
      await internals.ensureStorageAckLedgerReady();
      await internals.recordCoreHostedPublicCg('55', 'ambiguous-cg');
      internals.chain.getKAContextGraphId = async () => 0n;
      // Registered nowhere, yet the asset has a root: not proof of absence.
      internals.chain.getMerkleRootCount = async () => 1n;
      const copy = await seedCopy(internals.store, { namespace: 'ambiguous-cg', n: 13, ageMs: 2 * DAY });

      await internals.runVmPromotionAudit();
      await new Promise((resolve) => setTimeout(resolve, 5));
      await internals.runVmPromotionAudit();

      expect(await ledgerHas(internals.store, copy.op, LEDGER.absentSeenAt)).toBe(false);
      expect(await ledgerHas(internals.store, copy.op, LEDGER.unregisteredAt)).toBe(false);
    });

    it('rotates the watchdog through every copy within its chain-read budget', async () => {
      setStatic('VM_PROMOTION_AUDIT_PAGE_SIZE', 5);
      setStatic('VM_PROMOTION_AUDIT_MAX_CHAIN_CHECKS', 2);
      const internals = await boot({ sharedMemoryTtlMs: DAY });
      await internals.ensureStorageAckLedgerReady();
      await internals.recordCoreHostedPublicCg('55', 'busy-cg');
      const reads = recorder(async () => 0n);
      internals.chain.getKAContextGraphId = reads;
      internals.chain.getMerkleRootCount = async () => 0n;
      const copies: SeededCopy[] = [];
      for (let index = 0; index < 12; index += 1) {
        copies.push(await seedCopy(internals.store, { namespace: 'busy-cg', n: 300 + index, ageMs: 2 * HOUR + index * 60_000 }));
      }

      const queries = vi.spyOn(internals.store, 'query');
      await internals.runVmPromotionAudit();
      expect(reads.calls).toHaveLength(2);
      expect(queries.mock.calls.filter(([, options]) =>
        options?.source === 'agent.vmPromotionAudit.promotedBatch')).toHaveLength(1);
      expect(queries.mock.calls.some(([, options]) =>
        options?.source === 'agent.vmPromotionAudit.promoted')).toBe(false);

      for (let pass = 0; pass < 12; pass += 1) await internals.runVmPromotionAudit();
      const examined = new Set(reads.calls.map(([id]) => id));
      // Every copy, old or new, got a chain read within a bounded number of passes.
      for (let index = 0; index < 12; index += 1) {
        expect(examined.has(kaId(300 + index))).toBe(true);
      }
    });

  });

  describe('durable update path', () => {
    const NAMESPACE = 'update-e2e-cg';
    const TARGET = '55';
    const N = 77;
    const PEER = { toString: () => 'publisher-peer' };

    function wire(quads: readonly Quad[]): Uint8Array {
      return new TextEncoder().encode(quads.map((quad) =>
        `<${quad.subject}> <${quad.predicate}> ${quad.object} <${quad.graph}> .`).join('\n'));
    }

    function content(value: string, layer: MemoryLayer, version: number, subGraphName?: string): Quad[] {
      return [{
        subject: 'urn:entity:e2e',
        predicate: 'http://schema.org/name',
        object: `"${value}"`,
        graph: knowledgeAssetLayerGraphUri(NAMESPACE, layer, createGraphKnowledgeAssetScope(ual(N), version), subGraphName),
      }];
    }

    function realHandler(internals: Internals): StorageACKHandler {
      return new StorageACKHandler(internals.store, {
        nodeRole: 'core',
        nodeIdentityId: 17n,
        signerWallet: ethers.Wallet.createRandom(),
        contextGraphSharedMemoryUri: (cgId: string) => `did:dkg:context-graph:${cgId}/_shared_memory`,
        chainId: 31337n,
        kav10Address: '0x000000000000000000000000000000000000c10a',
        isCgCurated: async () => false,
        ensureVmPromotion: (request) => internals.ensureStorageAckVmPromotion(request),
        onPriorVersionAwaitingPromotion: (request) => internals.promoteStorageAckPriorVersion(request),
        readKnowledgeAssetRootCount: (kaUal, signal) =>
          internals.readStorageAckKnowledgeAssetRootCount(kaUal, signal),
      }, new TypedEventBus());
    }

    async function ack(handler: StorageACKHandler, value: string, version: number, subGraphName?: string) {
      if (version === 1) {
        const quads = content(value, MemoryLayer.SharedWorkingMemory, 1, subGraphName);
        return decodeStorageACK(await handler.handler(encodePublishIntent({
          merkleRoot: computeFlatKCRootV10(quads, []),
          contextGraphId: TARGET,
          swmGraphId: NAMESPACE,
          ...(subGraphName ? { subGraphName } : {}),
          publisherPeerId: 'publisher-peer',
          publicByteSize: wire(quads).length,
          isPrivate: false,
          kaCount: 1,
          rootEntities: [],
          stagingQuads: wire(quads),
          merkleLeafCount: computeFlatKCMerkleLeafCountV10(quads, []),
          contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION,
          kaUal: ual(N),
          assertionVersion: '1',
          publicTripleCount: 1,
          privateTripleCount: 0,
          accessPolicy: 'public',
          allowedPeers: [],
        }), PEER));
      }
      // The default public update ships its payload inline from the publisher's VM graph.
      const quads = content(value, MemoryLayer.VerifiableMemory, version, subGraphName);
      return decodeStorageACK(await handler.updateHandler(encodeUpdateIntent({
        kaId: kaId(N).toString(),
        contextGraphId: TARGET,
        swmGraphId: NAMESPACE,
        ...(subGraphName ? { subGraphName } : {}),
        preUpdateMerkleRootCount: version - 1,
        newMerkleRoot: computeFlatKCRootV10(quads, []),
        newByteSize: wire(quads).length,
        newTokenAmount: '1000',
        mintAmount: 0,
        burnTokenIds: [],
        newMerkleLeafCount: computeFlatKCMerkleLeafCountV10(quads, []),
        publisherPeerId: 'publisher-peer',
        stagingQuads: wire(quads),
        contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION,
        kaUal: ual(N),
        assertionVersion: String(version),
        publicTripleCount: 1,
        privateTripleCount: 0,
      }), PEER));
    }

    function landOnChain(internals: Internals, value: string, version: number): void {
      const root = computeFlatKCRootV10(content(value, MemoryLayer.SharedWorkingMemory, version), []);
      const chain = internals.chain as unknown as {
        __registerKC(input: { kaId: bigint; contextGraphId: bigint; merkleRootHex: string; chunks: [] }): void;
        collections: Map<bigint, { merkleRoot: Uint8Array; updateContext: { merkleRootsCount: bigint } }>;
      };
      if (version === 1) {
        chain.__registerKC({
          kaId: kaId(N),
          contextGraphId: BigInt(TARGET),
          merkleRootHex: ethers.hexlify(root),
          chunks: [],
        });
        return;
      }
      const entry = chain.collections.get(kaId(N))!;
      entry.merkleRoot = root;
      entry.updateContext = { ...entry.updateContext, merkleRootsCount: BigInt(version) };
    }

    async function vmState(store: TripleStore): Promise<{ version: string | undefined; values: string[] }> {
      const meta = await store.query(`SELECT ?version WHERE { GRAPH <${contextGraphMetaUri(NAMESPACE)}> {
        <${ual(N)}> <${DKG}status> "confirmed" ; <${DKG}assertionVersion> ?version .
      } }`);
      const version = meta.type === 'bindings' ? meta.bindings[0]?.['version'] : undefined;
      // The per-KA VM graph is not versioned: an update replaces its content.
      const data = await store.query(
        `SELECT ?o WHERE { GRAPH <${knowledgeAssetLayerGraphUri(
          NAMESPACE,
          MemoryLayer.VerifiableMemory,
          createGraphKnowledgeAssetScope(ual(N), 1),
        )}> { ?s ?p ?o } }`,
      );
      const values = data.type === 'bindings' ? data.bindings.map((row) => row['o']!) : [];
      return { version, values };
    }

    it('carries an ACKed update into VM once it lands on chain, through the real handler and finalization', async () => {
      const internals = await boot({ sharedMemoryTtlMs: 60_000 });
      await internals.ensureStorageAckLedgerReady();
      const handler = realHandler(internals);

      // v1: ACKed, registered, promoted per asset.
      expect(isStorageACKDecline(await ack(handler, 'first', 1))).toBe(false);
      landOnChain(internals, 'first', 1);
      await internals.runVmPromotionAudit();
      expect(await internals.reconcileStorageAckCopy({
        operationSubject: 'unused', namespace: NAMESPACE, kaUal: ual(N), assertionVersion: 1n,
        signedAtMs: 0, contextGraphId: TARGET, registered: true,
      }, TARGET)).toBe(true);
      expect((await vmState(internals.store)).values).toEqual(['"first"']);

      // v2: ACKed as a durable copy; nothing lands yet, so nothing moves.
      expect(isStorageACKDecline(await ack(handler, 'second', 2))).toBe(false);
      const later = Date.now() + 2 * 60_000;
      await expect(internals.promotePendingStorageAckUpdates(later)).resolves.toMatchObject({ promoted: 0 });
      expect((await vmState(internals.store)).values).toEqual(['"first"']);

      // The update lands on chain: the pending-update lane promotes it.
      landOnChain(internals, 'second', 2);
      await expect(internals.promotePendingStorageAckUpdates(later + DAY)).resolves.toMatchObject({ promoted: 1 });

      const vm = await vmState(internals.store);
      expect(vm.version).toBe('"2"^^<http://www.w3.org/2001/XMLSchema#integer>');
      expect(vm.values).toContain('"second"');
      expect(vm.values).not.toContain('"first"');
    });

    it.each([['a publish', 1], ['an update', 2]] as const)('signs %s for a sub-graph, unless its name is another context graph here', async (_label, version) => {
      const internals = await boot({ sharedMemoryTtlMs: 60_000 });
      await internals.ensureStorageAckLedgerReady();
      const handler = realHandler(internals);
      const child = `${NAMESPACE}/drafts`;
      agent!.setContextGraphSubscription(child, { subscribed: true, synced: true, metaSynced: true });

      const refused = await ack(handler, 'text', version, 'drafts');
      expect(refused).toMatchObject({
        declineCode: STORAGE_ACK_DECLINE_CODES.CORE_VM_PROMOTION_DISABLED,
        declineMessage: expect.stringContaining('bound to another context graph on this core'),
      });
      expect(await internals.store.listGraphsByPrefix!(contextGraphDataGraphUri(child))).toEqual([]);

      expect(isStorageACKDecline(await ack(handler, 'text', version, 'notes'))).toBe(false);
      expect((await internals.store.listGraphsByPrefix!(`${contextGraphDataGraphUri(NAMESPACE)}/notes`)).length).toBeGreaterThan(0);
    });

    it('signs for a graph inside the id of another one, unless its name is or may be a sub-graph there', async () => {
      const internals = await boot();
      const node = agent!;
      const outer = 'gate-outer';
      const ask = (id: string, contextGraphId: string) => internals.ensureStorageAckVmPromotion({ contextGraphId, swmGraphId: id, operation: 'publish' });
      internals.chain.getContextGraphNameHash = async (id) => nameHash({ 60: outer, 70: `${outer}/late`, 71: `${outer}/used`, 72: `${outer}/late` }[Number(id)] ?? 'gate-early/inner');
      node.setContextGraphSubscription(outer, { subscribed: true, synced: true, metaSynced: true, onChainId: '60' });
      // Registered after the outer graph, whose records are not here: asked again later, nothing kept.
      await expect(ask(`${outer}/late`, '70')).resolves.toMatchObject({ ok: false, code: STORAGE_ACK_DECLINE_CODES.CORE_VM_PROMOTION_UNAVAILABLE });
      expect(node.getSubscribedContextGraphs().get(`${outer}/late`)?.coreHosted).not.toBe(true);
      const uri = contextGraphDataGraphUri(outer);
      await internals.store.insert([{ subject: uri, predicate: DKG_ONTOLOGY.DKG_REGISTRATION_STATUS, object: '"registered"', graph: `${uri}/_meta` }]);
      await node.createSubGraph(outer, 'used');
      await expect(ask(`${outer}/used`, '71')).resolves.toMatchObject({
        ok: false, code: STORAGE_ACK_DECLINE_CODES.CORE_VM_PROMOTION_DISABLED, message: expect.stringContaining('bound to another context graph on this core'),
      });
      await expect(ask(`${outer}/late`, '70')).resolves.toEqual({ ok: true });
      // The outer graph is not registered: the registration of the inner one decides at once.
      node.setContextGraphSubscription('gate-early', { subscribed: true, synced: false });
      await expect(ask('gate-early/inner', '73')).resolves.toEqual({ ok: true });
    });

    it('signs for a graph inside the id of another one without its records when that one is private to others', async () => {
      const internals = await boot();
      const names: Record<string, string> = {
        60: 'gate-private', 61: 'gate-public', 62: 'gate-unread', 70: 'gate-private/reports', 71: 'gate-public/reports', 72: 'gate-unread/reports', 90: 'gate-plain',
      };
      internals.chain.getContextGraphNameHash = async (id) => nameHash(names[id.toString()]);
      let answers = false;
      // One wallet owns them all: a registration can be handed on, so that decides nothing.
      const authorities = vi.fn(async (id: bigint) => {
        if (id === 62n && !answers) throw new Error('no answer');
        return { owner: '0xowner', active: true, accessPolicy: id === 61n ? 0 : 1, participantAgents: [] };
      });
      (internals.chain as unknown as { getContextGraphLiveAuthority: unknown }).getContextGraphLiveAuthority = authorities;
      for (const outer of ['60', '61', '62']) agent!.setContextGraphSubscription(names[outer], { subscribed: true, synced: false, onChainId: outer });
      const ask = (contextGraphId: string) =>
        internals.ensureStorageAckVmPromotion({ contextGraphId, swmGraphId: names[contextGraphId], operation: 'publish' });
      const reads = (id: bigint) => authorities.mock.calls.filter(([asked]) => asked === id).length;
      const later = { ok: false, code: STORAGE_ACK_DECLINE_CODES.CORE_VM_PROMOTION_UNAVAILABLE };

      await expect(ask('90')).resolves.toEqual({ ok: true });
      expect(authorities).not.toHaveBeenCalled();
      await expect(ask('70')).resolves.toEqual({ ok: true });
      for (const answer of await Promise.all([ask('71'), ask('71')])) expect(answer).toMatchObject(later);
      await expect(ask('71')).resolves.toMatchObject(later);
      expect([reads(60n), reads(61n)]).toEqual([1, 1]);
      // Without an answer it stays open, and the chain is asked again after a pause.
      for (let i = 0; i < 2; i += 1) await expect(ask('72')).resolves.toMatchObject(later);
      expect(reads(62n)).toBe(1);
      answers = true;
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);
      await expect(ask('72')).resolves.toEqual({ ok: true });
      clock.mockRestore();
    });

    it.each([
      ['the outer one first', ['gate-org', 'gate-org/data']], ['the inner one first', ['gate-org/data', 'gate-org']],
    ])('signs for the sub-graph of a registered graph when an id of that name is only announced, with %s', async (_label, order) => {
      const internals = await boot();
      agent!.gossip = {
        subscribe: vi.fn(), unsubscribe: vi.fn(), onMessage: vi.fn(), offMessage: vi.fn(), publish: vi.fn(async () => undefined),
      } as unknown as DKGAgent['gossip'];
      internals.chain.getContextGraphNameHash = async () => nameHash('gate-org');
      const settle = () => new Promise<void>((resolve) => { setTimeout(resolve, 50); });
      for (const id of order) {
        agent!.recordDiscoveredContextGraph(id, { name: id });
        await settle();
        const uri = contextGraphDataGraphUri(id);
        await internals.store.insert([{ subject: uri, predicate: DKG_ONTOLOGY.DKG_REGISTRATION_STATUS, object: '"unregistered"', graph: `${uri}/_meta` }]);
      }
      expect(agent!.getSubscribedContextGraphs().get('gate-org/data')?.subscribed).toBe(true);
      agent!.recordDiscoveredContextGraph('gate-org', { name: 'gate-org', onChainId: '60' });
      for (const subGraphName of ['data', 'other']) {
        await expect(internals.ensureStorageAckVmPromotion({
          contextGraphId: '60', swmGraphId: 'gate-org', operation: 'publish', subGraphName,
        } as never), subGraphName).resolves.toEqual({ ok: true });
      }
    });

    it('signs for an id that is only a wallet address, and for its sub-graphs only when it is known to be that wallet\'s', async () => {
      const internals = await boot();
      agent!.gossip = {
        subscribe: vi.fn(), unsubscribe: vi.fn(), onMessage: vi.fn(), offMessage: vi.fn(), publish: vi.fn(async () => undefined),
      } as unknown as DKGAgent['gossip'];
      const [handed, followed] = ['a1', 'a2'].map((end) => `0x${'0'.repeat(38)}${end}`);
      const names: Record<string, string> = { 80: handed, 81: followed, 82: `${handed}/reports` };
      internals.chain.getContextGraphNameHash = async (id) => nameHash(names[id.toString()]);
      // Registered by somebody else and handed to the wallet: the owner says nothing here.
      (internals.chain as unknown as { getContextGraphLiveAuthority: unknown }).getContextGraphLiveAuthority =
        async () => ({ owner: handed, active: true, accessPolicy: 0, participantAgents: [] });
      const ask = (contextGraphId: string, subGraphName?: string) => internals.ensureStorageAckVmPromotion(
        { contextGraphId, swmGraphId: names[contextGraphId], operation: 'publish', ...(subGraphName ? { subGraphName } : {}) } as never);
      const refused = { ok: false, code: STORAGE_ACK_DECLINE_CODES.CORE_VM_PROMOTION_DISABLED };
      for (const id of ['80', '81']) await expect(ask(id), id).resolves.toEqual({ ok: true });
      await expect(ask('80', 'reports')).resolves.toMatchObject(refused);
      await expect(ask('81', 'notes')).resolves.toMatchObject(refused);
      agent!.subscribeToContextGraph(followed);
      await expect(ask('81', 'notes')).resolves.toEqual({ ok: true });
      // The wallet's own graph of that name is signed for.
      await expect(ask('82')).resolves.toEqual({ ok: true });
    });

    it('reads the latest root and its publisher together for a per-asset promotion', async () => {
      // Views issued in one turn share one batched request, so the pair costs one.
      const internals = await boot();
      await internals.ensureStorageAckLedgerReady();
      const handler = realHandler(internals);
      expect(isStorageACKDecline(await ack(handler, 'first', 1))).toBe(false);
      landOnChain(internals, 'first', 1);
      const chain = internals.chain;
      const readRoot = chain.getLatestMerkleRoot.bind(chain);
      const readPublisher = chain.getLatestMerkleRootPublisher.bind(chain);
      const asked: string[] = [];
      chain.getLatestMerkleRoot = async (id: bigint) => {
        asked.push('root');
        await new Promise<void>((resolve) => { setImmediate(resolve); });
        asked.push('root answered');
        return readRoot(id);
      };
      chain.getLatestMerkleRootPublisher = async (id: bigint) => {
        asked.push('publisher');
        return readPublisher(id);
      };

      expect(await internals.reconcileStorageAckCopy({
        operationSubject: 'unused', namespace: NAMESPACE, kaUal: ual(N), assertionVersion: 1n,
        signedAtMs: 0, contextGraphId: TARGET, registered: true,
      }, TARGET)).toBe(true);

      expect(asked.slice(0, 3)).toEqual(['root', 'publisher', 'root answered']);
      expect((await vmState(internals.store)).values).toEqual(['"first"']);
    });

    it('tells the reconcile how far a per-asset promotion has seen the chain, or nothing when it cannot', async () => {
      const internals = await boot();
      landOnChain(internals, 'first', 1);
      const reconcile = vi.fn(async (_input: Record<string, unknown>) => 'no-swm');
      Object.assign(internals, { getOrCreateFinalizationHandler: () => ({ handleChainReconciledKC: reconcile }) });
      const promote = () => internals.reconcileStorageAckCopy({ namespace: NAMESPACE, kaUal: ual(N) }, TARGET);

      await promote();
      expect(reconcile.mock.calls[0]![0]).not.toHaveProperty('minFinalizedBlock');

      // A head without a confirmation depth does not tell which block is final.
      Object.assign(internals.chain, { getBlockNumber: async () => 77 });
      await promote();
      expect(reconcile.mock.calls[1]![0]).toMatchObject({ versionBlock: 77 });
      expect(reconcile.mock.calls[1]![0]).not.toHaveProperty('minFinalizedBlock');

      Object.assign(internals.chain, { getFinalityConfirmations: () => 3 });
      await promote();
      expect(reconcile.mock.calls[2]![0]).toMatchObject({ versionBlock: 77, minFinalizedBlock: 75 });
    });

    it('releases an update copy the chain moved past, and then accepts the next update', async () => {
      const internals = await boot();
      await internals.ensureStorageAckLedgerReady();
      const handler = realHandler(internals);
      expect(isStorageACKDecline(await ack(handler, 'first', 1))).toBe(false);
      landOnChain(internals, 'first', 1);
      expect(await internals.reconcileStorageAckCopy({
        operationSubject: 'unused', namespace: NAMESPACE, kaUal: ual(N), assertionVersion: 1n,
        signedAtMs: 0, contextGraphId: TARGET, registered: true,
      }, TARGET)).toBe(true);
      expect(isStorageACKDecline(await ack(handler, 'second', 2))).toBe(false);
      // v2 lands, then v3 lands through other cores before this one promotes v2.
      landOnChain(internals, 'second', 2);
      landOnChain(internals, 'third', 3);

      const lane = await internals.promotePendingStorageAckUpdates(Date.now() + 2 * 60_000);

      expect(lane).toMatchObject({ superseded: 1, promoted: 0 });
      const released = await internals.store.query(`ASK { GRAPH <${STORAGE_ACK_LEDGER_GRAPH}> {
        ?op <${LEDGER.supersededAt}> ?at ; <${LEDGER.assertionVersion}> ?v . FILTER(?v = 2)
      } }`);
      expect(released).toMatchObject({ type: 'boolean', value: true });
      // The copy no longer holds the head: v4 is signed straight away.
      expect(isStorageACKDecline(await ack(handler, 'fourth', 4))).toBe(false);
    });

    it('releases a same-version copy that never landed when the publisher retries with new content', async () => {
      const internals = await boot();
      await internals.ensureStorageAckLedgerReady();
      const handler = realHandler(internals);
      expect(isStorageACKDecline(await ack(handler, 'first-attempt', 1))).toBe(false);

      // While the first copy's transaction may still be pending, the retry waits.
      const early = await ack(handler, 'edited-retry', 1);
      expect(early.declineCode).toBe(STORAGE_ACK_DECLINE_CODES.CORE_TEMPORARILY_UNAVAILABLE);
      // Past the pending-transaction window it replaces the held copy.
      const held = await internals.store.query(`SELECT ?op WHERE { GRAPH <${STORAGE_ACK_LEDGER_GRAPH}> {
        ?op <${LEDGER.kaUal}> <${ual(N)}>
      } }`);
      const heldOp = held.type === 'bindings' ? held.bindings[0]?.['op'] : undefined;
      await internals.store.update!(storageAckLedgerMarkUpdate(heldOp!, LEDGER.signedAt, new Date(Date.now() - 6 * 60_000)));
      expect(isStorageACKDecline(await ack(handler, 'edited-retry', 1))).toBe(false);

      // Once that version landed with some content, different content is refused.
      landOnChain(internals, 'edited-retry', 1);
      const late = await ack(handler, 'third-try', 1);
      expect(late.declineCode).toBe(STORAGE_ACK_DECLINE_CODES.CONFLICTING_KA_ASSERTION);
    });

    it('releases a copy whose version landed with different content', async () => {
      const internals = await boot();
      await internals.ensureStorageAckLedgerReady();
      const handler = realHandler(internals);
      expect(isStorageACKDecline(await ack(handler, 'first', 1))).toBe(false);
      landOnChain(internals, 'first', 1);
      expect(await internals.reconcileStorageAckCopy({
        operationSubject: 'unused', namespace: NAMESPACE, kaUal: ual(N), assertionVersion: 1n,
        signedAtMs: 0, contextGraphId: TARGET, registered: true,
      }, TARGET)).toBe(true);
      expect(isStorageACKDecline(await ack(handler, 'second', 2))).toBe(false);
      // Version 2 lands through other cores with content this core never held.
      landOnChain(internals, 'rival', 2);

      const lane = await internals.promotePendingStorageAckUpdates(Date.now() + 2 * 60_000);

      expect(lane).toMatchObject({ superseded: 1, promoted: 0 });
      // The held copy no longer blocks the next update.
      expect(isStorageACKDecline(await ack(handler, 'third', 3))).toBe(false);
    });

    it('promotes the version an update waits on, so the publisher retry is signed', async () => {
      const internals = await boot();
      await internals.ensureStorageAckLedgerReady();
      const handler = realHandler(internals);
      expect(isStorageACKDecline(await ack(handler, 'first', 1))).toBe(false);
      // v1 is on chain (an update requires it) but this core has not promoted it yet.
      landOnChain(internals, 'first', 1);

      // The promotion a waiting publisher depends on runs ahead of the
      // background catch-up: foreground RPC class at authority priority,
      // normal store lane.
      const lanes: Array<{ requestClass: string; admissionPriority?: string; store?: string }> = [];
      const readRoot = internals.chain.getLatestMerkleRoot.bind(internals.chain);
      internals.chain.getLatestMerkleRoot = async (id: bigint) => {
        const rpc = activeRpcRequestContext();
        lanes.push({
          requestClass: rpc.requestClass,
          ...(rpc.admissionPriority ? { admissionPriority: rpc.admissionPriority } : {}),
          ...(activeDefaultStoreWorkPriority() ? { store: activeDefaultStoreWorkPriority() } : {}),
        });
        return readRoot(id);
      };

      const declined = await ack(handler, 'second', 2);
      expect(declined.declineCode).toBe(STORAGE_ACK_DECLINE_CODES.CORE_TEMPORARILY_UNAVAILABLE);
      await Promise.all(internals.storageAckPriorVersionFlights.values());
      expect(lanes.length).toBeGreaterThan(0);
      for (const lane of lanes) {
        expect(lane).toEqual({ requestClass: 'foreground', admissionPriority: 'authority', store: 'normal' });
      }

      expect((await vmState(internals.store)).values).toEqual(['"first"']);
      expect(isStorageACKDecline(await ack(handler, 'second', 2))).toBe(false);
    });
  });

  it('runs the update path through a started core\'s own StorageACK handler', async () => {
    const primary = ethers.Wallet.createRandom();
    const chain = new MockChainAdapter('otp:20430', primary.address);
    chain.seedIdentity(primary.address, 42n);
    const chainStubs = chain as unknown as Chain;
    chainStubs.isContextGraphActiveOnChain = async () => true;
    chainStubs.getContextGraphAccessPolicy = async () => 0;
    chainStubs.getContextGraphNameHash = async (id) => (id === 55n ? nameHash('update-e2e-cg') : null);
    agent = await DKGAgent.create({
      name: 'StartedCoreUpdatePath',
      listenHost: '127.0.0.1',
      listenPort: 0,
      chainAdapter: chain,
      nodeRole: 'core',
      ackSignerKey: ethers.Wallet.createRandom().privateKey,
    });
    await agent.start();
    const internals = agent as unknown as Internals;
    // start() arms the ACK promotion audit and the pending-update lane.
    const promotionTimers = agent as unknown as {
      vmPromotionAuditStartupTimer: unknown;
      vmPromotionUpdateTimer: unknown;
    };
    expect(promotionTimers.vmPromotionAuditStartupTimer).not.toBeNull();
    expect(promotionTimers.vmPromotionUpdateTimer).not.toBeNull();
    const handlers = (agent as unknown as {
      messenger: { handlers: Map<string, (payload: Uint8Array, peerId: string) => Promise<Uint8Array>> };
    }).messenger.handlers;
    const publishAck = handlers.get(PROTOCOL_STORAGE_ACK_V2)!;
    const updateAck = handlers.get(PROTOCOL_STORAGE_UPDATE_ACK_V2)!;
    expect(publishAck).toBeTypeOf('function');
    expect(updateAck).toBeTypeOf('function');
    const n = 88;
    const graphFor = (layer: MemoryLayer, version: number) => knowledgeAssetLayerGraphUri(
      'update-e2e-cg', layer, createGraphKnowledgeAssetScope(ual(n), version),
    );
    const quadsFor = (value: string, layer: MemoryLayer, version: number): Quad[] => [{
      subject: 'urn:entity:started', predicate: 'http://schema.org/name', object: `"${value}"`, graph: graphFor(layer, version),
    }];
    const wire = (quads: readonly Quad[]) => new TextEncoder().encode(
      quads.map((q) => `<${q.subject}> <${q.predicate}> ${q.object} <${q.graph}> .`).join('\n'),
    );
    const v1 = quadsFor('first', MemoryLayer.SharedWorkingMemory, 1);
    const published = decodeStorageACK(await publishAck(encodePublishIntent({
      merkleRoot: computeFlatKCRootV10(v1, []),
      contextGraphId: '55',
      swmGraphId: 'update-e2e-cg',
      publisherPeerId: 'publisher-peer',
      publicByteSize: wire(v1).length,
      isPrivate: false,
      kaCount: 1,
      rootEntities: [],
      stagingQuads: wire(v1),
      merkleLeafCount: computeFlatKCMerkleLeafCountV10(v1, []),
      contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION,
      kaUal: ual(n),
      assertionVersion: '1',
      publicTripleCount: 1,
      privateTripleCount: 0,
      accessPolicy: 'public',
      allowedPeers: [],
    }), 'publisher-peer'));
    expect(published.declineMessage).toBeFalsy();
    expect(isStorageACKDecline(published)).toBe(false);
    (chain as unknown as {
      __registerKC(input: { kaId: bigint; contextGraphId: bigint; merkleRootHex: string; chunks: [] }): void;
    }).__registerKC({ kaId: kaId(n), contextGraphId: 55n, merkleRootHex: ethers.hexlify(computeFlatKCRootV10(v1, [])), chunks: [] });
    const v2 = quadsFor('second', MemoryLayer.VerifiableMemory, 2);
    const updateIntent = encodeUpdateIntent({
      kaId: kaId(n).toString(),
      contextGraphId: '55',
      swmGraphId: 'update-e2e-cg',
      preUpdateMerkleRootCount: 1,
      newMerkleRoot: computeFlatKCRootV10(v2, []),
      newByteSize: wire(v2).length,
      newTokenAmount: '1000',
      mintAmount: 0,
      burnTokenIds: [],
      newMerkleLeafCount: computeFlatKCMerkleLeafCountV10(v2, []),
      publisherPeerId: 'publisher-peer',
      stagingQuads: wire(v2),
      contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION,
      kaUal: ual(n),
      assertionVersion: '2',
      publicTripleCount: 1,
      privateTripleCount: 0,
    });

    const first = decodeStorageACK(await updateAck(updateIntent, 'publisher-peer'));
    expect(first.declineCode).toBe(STORAGE_ACK_DECLINE_CODES.CORE_TEMPORARILY_UNAVAILABLE);
    await Promise.all(internals.storageAckPriorVersionFlights.values());
    const retried = decodeStorageACK(await updateAck(updateIntent, 'publisher-peer'));

    expect(retried.declineMessage).toBeFalsy();
    expect(isStorageACKDecline(retried)).toBe(false);
    const ledgered = await internals.store.query(`ASK { GRAPH <${STORAGE_ACK_LEDGER_GRAPH}> {
      ?op <${LEDGER.operation}> "update" ; <${LEDGER.kaUal}> <${ual(n)}>
    } }`);
    expect(ledgered).toMatchObject({ type: 'boolean', value: true });

    // Stopping waits (bounded) for promotion work still in flight.
    let drained = false;
    (internals as unknown as { vmPromotionUpdateInFlight: Promise<void> }).vmPromotionUpdateInFlight =
      new Promise<void>((resolve) => setTimeout(() => { drained = true; resolve(); }, 20));
    await agent!.stop();
    agent = null;
    expect(drained).toBe(true);
    expect(promotionTimers.vmPromotionAuditStartupTimer).toBeNull();
    expect(promotionTimers.vmPromotionUpdateTimer).toBeNull();
  });

  it('does not arm the ACK promotion audit on a started core with VM reconcile off', async () => {
    const primary = ethers.Wallet.createRandom();
    const chain = new MockChainAdapter('otp:20430', primary.address);
    chain.seedIdentity(primary.address, 42n);
    agent = await DKGAgent.create({
      name: 'StartedCoreVmReconcileOff',
      listenHost: '127.0.0.1',
      listenPort: 0,
      chainAdapter: chain,
      nodeRole: 'core',
      vmReconcilerEnabled: false,
    });
    await agent.start();
    const promotionTimers = agent as unknown as {
      vmPromotionAuditStartupTimer: unknown;
      vmPromotionUpdateTimer: unknown;
    };

    expect(promotionTimers.vmPromotionAuditStartupTimer).toBeNull();
    expect(promotionTimers.vmPromotionUpdateTimer).toBeNull();
  });

  describe('sub-graph copies', () => {
    const NAMESPACE = 'sub-e2e-cg';
    const TARGET = '56';
    const SUB = 'research';
    const PEER = { toString: () => 'publisher-peer' };

    function content(n: number, value: string, layer: MemoryLayer, version: number): Quad[] {
      return [{
        subject: `urn:entity:sub-${n}`,
        predicate: 'http://schema.org/name',
        object: `"${value}"`,
        graph: knowledgeAssetLayerGraphUri(NAMESPACE, layer, createGraphKnowledgeAssetScope(ual(n), version), SUB),
      }];
    }

    function wire(quads: readonly Quad[]): Uint8Array {
      return new TextEncoder().encode(quads.map((quad) =>
        `<${quad.subject}> <${quad.predicate}> ${quad.object} <${quad.graph}> .`).join('\n'));
    }

    function handlerFor(internals: Internals): StorageACKHandler {
      return new StorageACKHandler(internals.store, {
        nodeRole: 'core',
        nodeIdentityId: 17n,
        signerWallet: ethers.Wallet.createRandom(),
        contextGraphSharedMemoryUri: (cgId: string) => `did:dkg:context-graph:${cgId}/_shared_memory`,
        chainId: 31337n,
        kav10Address: '0x000000000000000000000000000000000000c10a',
        isCgCurated: async () => false,
        ensureVmPromotion: (request) => internals.ensureStorageAckVmPromotion(request),
        onPriorVersionAwaitingPromotion: (request) => internals.promoteStorageAckPriorVersion(request),
        readKnowledgeAssetRootCount: (kaUal, signal) =>
          internals.readStorageAckKnowledgeAssetRootCount(kaUal, signal),
      }, new TypedEventBus());
    }

    async function ack(handler: StorageACKHandler, n: number, value: string, version: number) {
      if (version === 1) {
        const quads = content(n, value, MemoryLayer.SharedWorkingMemory, 1);
        return decodeStorageACK(await handler.handler(encodePublishIntent({
          merkleRoot: computeFlatKCRootV10(quads, []),
          contextGraphId: TARGET,
          swmGraphId: NAMESPACE,
          subGraphName: SUB,
          publisherPeerId: 'publisher-peer',
          publicByteSize: wire(quads).length,
          isPrivate: false,
          kaCount: 1,
          rootEntities: [],
          stagingQuads: wire(quads),
          merkleLeafCount: computeFlatKCMerkleLeafCountV10(quads, []),
          contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION,
          kaUal: ual(n),
          assertionVersion: '1',
          publicTripleCount: 1,
          privateTripleCount: 0,
          accessPolicy: 'public',
          allowedPeers: [],
        }), PEER));
      }
      const quads = content(n, value, MemoryLayer.VerifiableMemory, version);
      return decodeStorageACK(await handler.updateHandler(encodeUpdateIntent({
        kaId: kaId(n).toString(),
        contextGraphId: TARGET,
        swmGraphId: NAMESPACE,
        subGraphName: SUB,
        preUpdateMerkleRootCount: version - 1,
        newMerkleRoot: computeFlatKCRootV10(quads, []),
        newByteSize: wire(quads).length,
        newTokenAmount: '1000',
        mintAmount: 0,
        burnTokenIds: [],
        newMerkleLeafCount: computeFlatKCMerkleLeafCountV10(quads, []),
        publisherPeerId: 'publisher-peer',
        stagingQuads: wire(quads),
        contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION,
        kaUal: ual(n),
        assertionVersion: String(version),
        publicTripleCount: 1,
        privateTripleCount: 0,
      }), PEER));
    }

    function landOnChain(internals: Internals, n: number, value: string, version: number): void {
      const root = computeFlatKCRootV10(content(n, value, MemoryLayer.SharedWorkingMemory, version), []);
      const chain = internals.chain as unknown as {
        __registerKC(input: { kaId: bigint; contextGraphId: bigint; merkleRootHex: string; chunks: [] }): void;
        collections: Map<bigint, { merkleRoot: Uint8Array; updateContext: { merkleRootsCount: bigint } }>;
      };
      if (version === 1) {
        chain.__registerKC({ kaId: kaId(n), contextGraphId: BigInt(TARGET), merkleRootHex: ethers.hexlify(root), chunks: [] });
        return;
      }
      const entry = chain.collections.get(kaId(n))!;
      entry.merkleRoot = root;
      entry.updateContext = { ...entry.updateContext, merkleRootsCount: BigInt(version) };
    }

    async function vmValues(store: TripleStore, n: number): Promise<string[]> {
      const data = await store.query(`SELECT ?o WHERE { GRAPH <${knowledgeAssetLayerGraphUri(
        NAMESPACE,
        MemoryLayer.VerifiableMemory,
        createGraphKnowledgeAssetScope(ual(n), 1),
        SUB,
      )}> { ?s ?p ?o } }`);
      return data.type === 'bindings' ? data.bindings.map((row) => row['o']!) : [];
    }

    it('promotes a hosted-only sub-graph publish through the ordinal walk', async () => {
      const internals = await boot();
      await internals.ensureStorageAckLedgerReady();
      const handler = handlerFor(internals);
      expect(isStorageACKDecline(await ack(handler, 81, 'sub-publish', 1))).toBe(false);
      landOnChain(internals, 81, 'sub-publish', 1);

      await internals.reconcileChainOrdinal(NAMESPACE, BigInt(TARGET), 0, undefined);

      expect(await vmValues(internals.store, 81)).toEqual(['"sub-publish"']);
    });

    it('promotes the prior version of a sub-graph update and then the update itself', async () => {
      const internals = await boot();
      await internals.ensureStorageAckLedgerReady();
      const handler = handlerFor(internals);
      expect(isStorageACKDecline(await ack(handler, 82, 'v1', 1))).toBe(false);
      landOnChain(internals, 82, 'v1', 1);

      const declined = await ack(handler, 82, 'v2', 2);
      expect(declined.declineCode).toBe(STORAGE_ACK_DECLINE_CODES.CORE_TEMPORARILY_UNAVAILABLE);
      await Promise.all(internals.storageAckPriorVersionFlights.values());
      expect(await vmValues(internals.store, 82)).toEqual(['"v1"']);

      expect(isStorageACKDecline(await ack(handler, 82, 'v2', 2))).toBe(false);
      landOnChain(internals, 82, 'v2', 2);
      await expect(internals.promotePendingStorageAckUpdates(Date.now() + 2 * 60_000))
        .resolves.toMatchObject({ promoted: 1 });
      expect(await vmValues(internals.store, 82)).toEqual(['"v2"']);
    });
  });

  describe('ACK namespace binding', () => {
    it('refuses a numeric namespace that is another graph', async () => {
      const internals = await boot();

      await expect(internals.ensureStorageAckVmPromotion({
        contextGraphId: '42', swmGraphId: '57', operation: 'publish',
      })).resolves.toMatchObject({ ok: false, code: STORAGE_ACK_DECLINE_CODES.CORE_VM_PROMOTION_DISABLED });
      expect(internals.subscribedContextGraphs.has('57')).toBe(false);
    });

    it("refuses a name that is not the graph's committed on-chain name", async () => {
      const internals = await boot();

      await expect(internals.ensureStorageAckVmPromotion({
        contextGraphId: '42', swmGraphId: 'burst-cg', operation: 'publish',
      })).resolves.toMatchObject({ ok: false, code: STORAGE_ACK_DECLINE_CODES.CORE_VM_PROMOTION_DISABLED });
      expect(internals.subscribedContextGraphs.has('burst-cg')).toBe(false);
    });

    it('accepts a graph without a committed name only through a local binding', async () => {
      const internals = await boot() as Internals & Record<string, any>;
      // An ontology claim is not a local binding (#2777): the shared ontology
      // graph carries claims from every network, and a slot that commits no
      // name proves none of them. Nothing contradicts it either: retryable.
      await internals.store.insert([{
        subject: 'did:dkg:context-graph:locally-bound',
        predicate: `${DKG_ONTOLOGY.DKG_CONTEXT_GRAPH}OnChainId`,
        object: '"60"',
        graph: contextGraphDataGraphUri(SYSTEM_CONTEXT_GRAPHS.ONTOLOGY),
      }]);
      await expect(internals.ensureStorageAckVmPromotion({
        contextGraphId: '60', swmGraphId: 'locally-bound', operation: 'publish',
      })).resolves.toMatchObject({ ok: false, code: STORAGE_ACK_DECLINE_CODES.CORE_VM_PROMOTION_UNAVAILABLE });

      // This node's own subscription to the graph under that id is one.
      internals.setContextGraphSubscription('locally-bound', {
        syncMode: 'always-on',
        subscribed: true,
        synced: false,
        onChainId: '60',
      });
      await expect(internals.ensureStorageAckVmPromotion({
        contextGraphId: '60', swmGraphId: 'locally-bound', operation: 'publish',
      })).resolves.toEqual({ ok: true });
      // Nothing confirms or contradicts the name yet: retryable.
      await expect(internals.ensureStorageAckVmPromotion({
        contextGraphId: '61', swmGraphId: 'unknown-name', operation: 'publish',
      })).resolves.toMatchObject({ ok: false, code: STORAGE_ACK_DECLINE_CODES.CORE_VM_PROMOTION_UNAVAILABLE });
    });

    it("binds the creator's own unbound subscription of a freshly registered graph from a verified ACK", async () => {
      // The publishing node created and subscribed the graph before it was
      // registered, so its member row has no on-chain id yet.
      const internals = await boot();
      internals.subscribedContextGraphs.set('public-cg', { subscribed: true });

      await expect(internals.ensureStorageAckVmPromotion({
        contextGraphId: '42', swmGraphId: 'public-cg', operation: 'publish',
      })).resolves.toEqual({ ok: true });

      expect(internals.subscribedContextGraphs.get('public-cg')).toMatchObject({
        subscribed: true, coreHosted: true, onChainId: '42',
      });
    });

    it("declines transiently until a brand-new graph's registration is visible, then binds", async () => {
      const internals = await boot();
      let registered = false;
      internals.chain.getContextGraphNameHash = async (id) => (
        id === 62n && registered ? nameHash('brand-new-cg') : null
      );
      const request = { contextGraphId: '62', swmGraphId: 'brand-new-cg', operation: 'publish' as const };

      await expect(internals.ensureStorageAckVmPromotion(request))
        .resolves.toMatchObject({ ok: false, code: STORAGE_ACK_DECLINE_CODES.CORE_VM_PROMOTION_UNAVAILABLE });
      registered = true;
      await expect(internals.ensureStorageAckVmPromotion(request)).resolves.toEqual({ ok: true });
    });

    it('declines transiently when the committed name cannot be read', async () => {
      const internals = await boot();
      internals.chain.getContextGraphNameHash = async () => { throw new Error('rpc down'); };

      await expect(internals.ensureStorageAckVmPromotion({
        contextGraphId: '42', swmGraphId: 'public-cg', operation: 'publish',
      })).resolves.toMatchObject({ ok: false, code: STORAGE_ACK_DECLINE_CODES.CORE_VM_PROMOTION_UNAVAILABLE });
    });
  });

  describe('name-hash placeholders (#2744)', () => {
    /** A Core that saw ContextGraphCreated first holds the graph under its name hash, hosted by an earlier release. */
    async function bootWithHostedPlaceholder(): Promise<Internals & Record<string, any>> {
      const internals = await boot() as Internals & Record<string, any>;
      const hash = nameHash('public-cg');
      expect(internals.stageOnChainContextGraphBindingFromNameHash(hash, '42')).toBe(hash);
      internals.setContextGraphSubscription(hash, {
        ...internals.subscribedContextGraphs.get(hash),
        syncMode: 'always-on',
        coreHosted: true,
      });
      return internals;
    }

    it('adopts the placeholder when the gate records the verified cleartext namespace', async () => {
      const internals = await bootWithHostedPlaceholder();

      await expect(internals.ensureStorageAckVmPromotion({
        contextGraphId: '42', swmGraphId: 'public-cg', operation: 'publish',
      })).resolves.toEqual({ ok: true });

      expect(internals.subscribedContextGraphs.has(nameHash('public-cg'))).toBe(false);
      expect(internals.subscribedContextGraphs.get('public-cg')).toMatchObject({
        coreHosted: true, onChainId: '42', onChainHash: nameHash('public-cg'),
      });
    });

    it('adopts the placeholder when the backfill records a cleartext namespace holding ACK copies', async () => {
      const internals = await bootWithHostedPlaceholder();
      await internals.ensureStorageAckLedgerReady();
      await seedCopy(internals.store, { namespace: 'public-cg', n: 97, ageMs: 0, target: '42' });

      await internals.runVmPromotionAudit();

      expect(internals.subscribedContextGraphs.has(nameHash('public-cg'))).toBe(false);
      expect(internals.subscribedContextGraphs.get('public-cg')).toMatchObject({ coreHosted: true, onChainId: '42' });
    });
  });

  describe('the definition of a graph the gate records as hosted', () => {
    const OWNER_SIGNER = new ethers.Wallet(`0x${'95'.repeat(32)}`);
    const OWNER_WALLET = OWNER_SIGNER.address.toLowerCase();
    const OWNER_NODE = '12D3KooWOwnerNodeOfTheAckedGraph';
    const OWNED_GRAPH = `${OWNER_WALLET}/acked-graph`;
    const OWNED_GRAPH_ID = 57n;

    /** The owner's `_meta`: its public declaration and the sub-graph `reports`. */
    function ownerMeta(): Quad[] {
      const meta = contextGraphMetaGraphUri(OWNED_GRAPH);
      const root = contextGraphDataGraphUri(OWNED_GRAPH);
      return [
        { subject: root, predicate: DKG_ONTOLOGY.RDF_TYPE, object: DKG_ONTOLOGY.DKG_CONTEXT_GRAPH, graph: meta },
        { subject: root, predicate: DKG_ONTOLOGY.DKG_ACCESS_POLICY, object: '"public"', graph: meta },
        { subject: root, predicate: DKG_ONTOLOGY.DKG_CURATOR, object: `did:dkg:agent:${OWNER_WALLET}`, graph: meta },
        ...generateSubGraphRegistration({
          contextGraphId: OWNED_GRAPH,
          subGraphName: 'reports',
          createdBy: OWNER_NODE,
          timestamp: new Date('2026-10-19T00:00:00.000Z'),
        }),
      ];
    }

    /** A share into the graph naming the owner's node, in the envelope the owner's wallet signs. */
    async function ownerShare(): Promise<Uint8Array> {
      const payload = await relayedShareRequest({ contextGraphId: OWNED_GRAPH, publisherPeerId: OWNER_NODE });
      return signedEnvelope(payload, OWNER_SIGNER, { contextGraphId: OWNED_GRAPH });
    }

    /**
     * The Core's view right after the owner created the graph: the owner's
     * node serves its `_meta` while connected, but the agent registry lists
     * no node for the owner wallet and the peer selection's window does not
     * reach it. Returns the peers asked for the `_meta`.
     */
    function connectOwnerNode(internals: Internals): { asked: string[]; connect(connected: boolean): void } {
      const stop = new AbortController();
      const asked: string[] = [];
      let connected = true;
      const surface = internals as unknown as Record<string, unknown>;
      surface.node = {
        peerId: '12D3KooWVmPromotionGate',
        stopSignal: stop.signal,
        libp2p: {
          getPeers: () => [],
          getConnections: () => (connected ? [{ remotePeer: { toString: () => OWNER_NODE } }] : []),
        },
      };
      surface.resolveRfc64UnregisteredAuthoritySeedPeersV1 = () => [];
      surface.runContextGraphSyncWithBackpressure = async (...args: unknown[]) => (args[4] as () => Promise<unknown>)();
      surface.fetchSyncPages = async (_ctx: unknown, remotePeerId: string) => {
        asked.push(remotePeerId);
        if (remotePeerId !== OWNER_NODE) throw new Error(`no route to ${remotePeerId.slice(-8)}`);
        return { quads: ownerMeta(), checkpointKey: `meta-${remotePeerId}`, resumedFromOffset: 0, completed: true };
      };
      COMMITTED_NAMES.set(OWNED_GRAPH_ID, OWNED_GRAPH);
      restoreStatics.push(() => {
        COMMITTED_NAMES.delete(OWNED_GRAPH_ID);
        stop.abort();
      });
      return { asked, connect: (value) => { connected = value; } };
    }

    it('asks the owner\'s node at once when the owner\'s signed share tied it before the first StorageACK', async () => {
      const internals = await boot();
      const owner = connectOwnerNode(internals);
      // The owner's share reaches the Core before its first StorageACK; the graph is not hosted yet.
      noteCoreHostedOwnerShare(internals, await ownerShare(), OWNER_NODE);
      expect(pendingCoreHostedDefinitionHint(internals, OWNED_GRAPH)).toBeUndefined();
      expect(owner.asked).toEqual([]);

      await expect(internals.ensureStorageAckVmPromotion({
        contextGraphId: OWNED_GRAPH_ID.toString(),
        swmGraphId: OWNED_GRAPH,
        operation: 'publish',
        publisherPeerId: OWNER_NODE,
      })).resolves.toEqual({ ok: true });
      await pendingCoreHostedDefinitionRefresh(internals, OWNED_GRAPH);

      expect(owner.asked).toEqual([OWNER_NODE]);
      await expect(holdsCoreHostedOwnerDefinition(internals.store, OWNED_GRAPH, OWNER_WALLET)).resolves.toBe(true);
      await expect(hasSubGraphRegistration(internals.store, OWNED_GRAPH, 'reports')).resolves.toBe(true);
    });

    it('asks no requester the owner did not tie, and the tied node of a later StorageACK while the definition is missing', async () => {
      const internals = await boot();
      const owner = connectOwnerNode(internals);
      const request = { contextGraphId: OWNED_GRAPH_ID.toString(), swmGraphId: OWNED_GRAPH, operation: 'publish' as const };

      // A local self-ACK names no requester; the owner's node asks for the next ACK, but nothing ties it yet.
      await expect(internals.ensureStorageAckVmPromotion(request)).resolves.toEqual({ ok: true });
      await pendingCoreHostedDefinitionRefresh(internals, OWNED_GRAPH);
      await expect(internals.ensureStorageAckVmPromotion({ ...request, operation: 'update', publisherPeerId: OWNER_NODE }))
        .resolves.toEqual({ ok: true });
      expect(pendingCoreHostedDefinitionHint(internals, OWNED_GRAPH)).toBeUndefined();
      expect(owner.asked).toEqual([]);
      await expect(holdsCoreHostedOwnerDefinition(internals.store, OWNED_GRAPH, OWNER_WALLET)).resolves.toBe(false);

      // Its signed share ties it while it is away; its StorageACK once it is back asks it for the definition.
      owner.connect(false);
      noteCoreHostedOwnerShare(internals, await ownerShare(), OWNER_NODE);
      expect(pendingCoreHostedDefinitionHint(internals, OWNED_GRAPH)).toBeUndefined();
      owner.connect(true);
      await expect(internals.ensureStorageAckVmPromotion({ ...request, operation: 'update', publisherPeerId: OWNER_NODE }))
        .resolves.toEqual({ ok: true });
      await pendingCoreHostedDefinitionHint(internals, OWNED_GRAPH);
      expect(owner.asked).toEqual([OWNER_NODE]);
      await expect(hasSubGraphRegistration(internals.store, OWNED_GRAPH, 'reports')).resolves.toBe(true);

      // Held: the ACKs after it cost no fetch.
      await expect(internals.ensureStorageAckVmPromotion({ ...request, publisherPeerId: OWNER_NODE })).resolves.toEqual({ ok: true });
      expect(pendingCoreHostedDefinitionHint(internals, OWNED_GRAPH)).toBeUndefined();
      expect(owner.asked).toEqual([OWNER_NODE]);
    });
  });

  describe('gate, audit and lane edge paths', () => {
    function ledgerRow(op: string, fields: Record<string, string>): Quad[] {
      return Object.entries(fields).map(([predicate, object]) => ({
        subject: op, predicate, object, graph: STORAGE_ACK_LEDGER_GRAPH,
      }));
    }

    it('maps an invalid graph id and a failing core-hosted record to declines', async () => {
      const internals = await boot() as Internals & Record<string, any>;

      await expect(internals.ensureStorageAckVmPromotion({ contextGraphId: '0', operation: 'publish' }))
        .resolves.toMatchObject({ ok: false, code: STORAGE_ACK_DECLINE_CODES.CORE_VM_PROMOTION_DISABLED });
      await expect(internals.ensureStorageAckVmPromotion({ contextGraphId: 'not-a-graph', operation: 'publish' }))
        .resolves.toMatchObject({ ok: false, code: STORAGE_ACK_DECLINE_CODES.CORE_VM_PROMOTION_DISABLED });
      internals.recordResolvedCoreHosting = async () => { throw new Error('store down'); };
      await expect(internals.ensureStorageAckVmPromotion({ contextGraphId: '42', swmGraphId: 'public-cg', operation: 'publish' }))
        .resolves.toMatchObject({ ok: false, code: STORAGE_ACK_DECLINE_CODES.CORE_VM_PROMOTION_UNAVAILABLE });
    });

    it('checks a name without a committed hash against local bindings, failing closed on a read error', async () => {
      const internals = await boot() as Internals & Record<string, any>;
      internals.getContextGraphOnChainId = async (name: string) => (name === 'bound-elsewhere' ? '99' : null);

      await expect(internals.ensureStorageAckVmPromotion({ contextGraphId: '63', swmGraphId: 'bound-elsewhere', operation: 'publish' }))
        .resolves.toMatchObject({ ok: false, code: STORAGE_ACK_DECLINE_CODES.CORE_VM_PROMOTION_DISABLED });
      internals.getContextGraphOnChainId = async () => { throw new Error('ontology unavailable'); };
      await expect(internals.ensureStorageAckVmPromotion({ contextGraphId: '64', swmGraphId: 'unreadable', operation: 'publish' }))
        .resolves.toMatchObject({ ok: false, code: STORAGE_ACK_DECLINE_CODES.CORE_VM_PROMOTION_UNAVAILABLE });
    });

    it('arms the audit and the update lane on their timers, and clears them', async () => {
      const internals = await boot() as Internals & Record<string, any>;
      const audits: number[] = [];
      const updates: number[] = [];
      internals.runVmPromotionAudit = async () => { audits.push(Date.now()); return {}; };
      internals.runPendingStorageAckUpdates = async () => { updates.push(Date.now()); };
      vi.useFakeTimers();
      try {
        internals.armVmPromotionAudit();
        vi.advanceTimersByTime(7 * 60_000);
        expect(audits.length).toBeGreaterThanOrEqual(1);
        vi.advanceTimersByTime(DKGAgentBase.VM_PROMOTION_AUDIT_INTERVAL_MS);
        expect(audits.length).toBeGreaterThanOrEqual(2);
        expect(updates.length).toBeGreaterThanOrEqual(1);
        internals.clearVmPromotionAuditTimers();
        const settled = audits.length;
        vi.advanceTimersByTime(2 * DKGAgentBase.VM_PROMOTION_AUDIT_INTERVAL_MS);
        expect(audits.length).toBe(settled);
      } finally {
        vi.useRealTimers();
      }
    });

    it('works on a store without SPARQL updates: keeps young copies, prunes and marks row by row', async () => {
      const internals = await boot({ sharedMemoryTtlMs: 60_000 }) as Internals & Record<string, any>;
      const copy = await seedCopy(internals.store, { namespace: 'no-update-cg', n: 120, ageMs: HOUR });
      const orphanOp = 'urn:dkg:share:no-update-cg:storage-ack-gone';
      await internals.store.insert(ledgerRow(orphanOp, {
        [LEDGER.signedAt]: xsdDateTimeLiteral(new Date()),
        [LEDGER.metaGraph]: copy.metaGraph,
      }));
      const update = internals.store.update;
      (internals.store as any).update = undefined;
      try {
        await expect(internals.ensureStorageAckLedgerReady()).resolves.toBe(false);
        // Not ready: every young `storage-ack-` copy is kept.
        await internals.cleanupExpiredSharedMemory();
        expect(await count(internals.store, copy.metaGraph, copy.op)).toBeGreaterThan(0);
        await expect(internals.pruneStorageAckLedgerOrphans()).resolves.toBe(1);
        await internals.markStorageAckLedger(copy.op, LEDGER.registeredAt, Date.now());
        expect(await ledgerHas(internals.store, copy.op, LEDGER.registeredAt)).toBe(true);
      } finally {
        (internals.store as any).update = update;
      }
    });

    it('names the ledger graph on every ledger update, so the graph-set index never rescans for them', async () => {
      let scans = 0;
      const counted = new Proxy(new OxigraphStore(), {
        get(target, prop, receiver) {
          const value = Reflect.get(target, prop, receiver);
          if (typeof value !== 'function') return value;
          if (prop === 'listGraphs' || prop === 'listGraphsSorted') {
            return (...args: unknown[]) => {
              scans += 1;
              return value.apply(target, args);
            };
          }
          return value.bind(target);
        },
      }) as TripleStore;
      const indexed = new GraphSetIndexStore(counted, { revalidateMs: 100_000, now: () => 1_000 });
      const ledgerUpdates: Array<{ sparql: string; options?: UpdateOptions }> = [];
      const update = indexed.update.bind(indexed);
      indexed.update = async (sparql: string, options?: UpdateOptions) => {
        if (sparql.includes(STORAGE_ACK_LEDGER_GRAPH)) ledgerUpdates.push({ sparql, options });
        await update(sparql, options);
      };
      const internals = await boot({ store: indexed, sharedMemoryTtlMs: 60_000 }) as Internals & Record<string, any>;
      const preLedger = await seedCopy(indexed, { namespace: 'indexed-cg', n: 130, ageMs: HOUR, ledger: 'none' });
      const gone = await seedCopy(indexed, { namespace: 'indexed-cg', n: 131, ageMs: 0 });
      await indexed.deleteByPattern({ graph: gone.metaGraph, subject: gone.op });
      await indexed.listGraphs();
      const scansBefore = scans;

      await expect(internals.ensureStorageAckLedgerReady()).resolves.toBe(true);
      await expect(internals.pruneStorageAckLedgerOrphans()).resolves.toBe(0);
      await internals.markStorageAckLedger(preLedger.op, LEDGER.absentSeenAt, Date.now());

      expect(await ledgerHas(indexed, preLedger.op, LEDGER.grandfathered)).toBe(true);
      expect(await ledgerHas(indexed, preLedger.op, LEDGER.absentSeenAt)).toBe(true);
      expect(await count(indexed, STORAGE_ACK_LEDGER_GRAPH, gone.op)).toBe(0);
      expect(await indexed.listGraphs()).toContain(STORAGE_ACK_LEDGER_GRAPH);
      expect(scans).toBe(scansBefore);

      // The audit's own "seen" mark goes through the same declaration.
      await internals.runVmPromotionAudit();
      const sources = ledgerUpdates.map(({ options }) => options?.source);
      expect(new Set(sources)).toEqual(new Set([
        'agent.storageAckLedger.grandfather',
        'agent.storageAckLedger.orphans',
        'agent.storageAckLedger.mark',
        'agent.storageAckLedger.seen',
      ]));
      for (const { options } of ledgerUpdates) {
        expect(options?.touchedGraphs).toEqual([STORAGE_ACK_LEDGER_GRAPH]);
      }
    });

    it('records an audit failure without throwing', async () => {
      const internals = await boot() as Internals & Record<string, any>;
      internals.pruneStorageAckLedgerOrphans = async () => { throw new Error('store down'); };

      const status = await internals.runVmPromotionAudit();

      expect(status.lastError).toBe('store down');
    });

    it('backfills a numeric namespace by its own id and backs off one it cannot resolve', async () => {
      const internals = await boot() as Internals & Record<string, any>;
      internals.chain.getKAContextGraphId = async () => 0n;
      await seedCopy(internals.store, { namespace: '77', n: 121, ageMs: 60_000, ledger: 'none' });
      await seedCopy(internals.store, { namespace: 'unresolvable-name', n: 122, ageMs: 60_000, ledger: 'none' });
      await internals.ensureStorageAckLedgerReady();

      const status = await internals.runVmPromotionAudit();

      expect(internals.subscribedContextGraphs.get('77')).toMatchObject({ coreHosted: true, onChainId: '77' });
      expect(status).toMatchObject({ unresolvedGraphs: 1 });
    });

    it('retries a namespace bound to another live graph, and records it once that graph is gone', async () => {
      const internals = await boot();
      internals.chain.getKAContextGraphId = async () => 0n;
      await internals.ensureStorageAckLedgerReady();
      internals.subscribedContextGraphs.set('rebound-cg', { subscribed: false, onChainId: '7' });
      await seedCopy(internals.store, { namespace: 'rebound-cg', n: 130, ageMs: 0, target: '42' });
      let previousLive = true;
      internals.chain.isContextGraphActiveOnChain = async (id) => id !== 7n || previousLive;

      expect(await internals.runVmPromotionAudit()).toMatchObject({ unresolvedGraphs: 1 });
      expect(internals.subscribedContextGraphs.get('rebound-cg')).toMatchObject({ onChainId: '7' });

      previousLive = false;
      internals.vmPromotionBackfillBackoff.clear();
      const status = await internals.runVmPromotionAudit();

      expect(internals.subscribedContextGraphs.get('rebound-cg')).toMatchObject({ coreHosted: true, onChainId: '42' });
      expect(status).toMatchObject({ unresolvedGraphs: 0 });
    });

    it('exports the stalled gauge and the backfill and retry counters operators watch', async () => {
      const exporter = new InMemoryMetricExporter(AggregationTemporality.CUMULATIVE);
      const meterProvider = new MeterProvider({
        readers: [new PeriodicExportingMetricReader({ exporter, exportIntervalMillis: 60_000 })],
      });
      metrics.disable();
      expect(metrics.setGlobalMeterProvider(meterProvider)).toBe(true);
      rebuildMetrics();
      try {
        const internals = await boot({ sharedMemoryTtlMs: DAY });
        await internals.ensureStorageAckLedgerReady();
        await internals.recordCoreHostedPublicCg('55', 'watched-cg');
        internals.chain.getKAContextGraphId = async (id) => (id === kaId(10) ? 55n : 0n);
        internals.chain.getMerkleRootCount = async (id) => (id === kaId(10) ? 1n : 0n);
        (internals as any).reconcileStorageAckCopy = async () => false;
        await seedCopy(internals.store, { namespace: 'watched-cg', n: 10, ageMs: 2 * HOUR });
        await seedCopy(internals.store, { namespace: 'metric-backfill-cg', n: 11, ageMs: 0, target: '42' });

        await internals.runVmPromotionAudit();
        await meterProvider.forceFlush();

        const points = new Map<string, number>();
        for (const resourceMetrics of exporter.getMetrics()) {
          for (const scopeMetrics of resourceMetrics.scopeMetrics) {
            for (const metric of scopeMetrics.metrics) {
              for (const point of metric.dataPoints) {
                if (typeof point.value === 'number') points.set(metric.descriptor.name, point.value);
              }
            }
          }
        }
        expect(points.get('dkg.vm_promotion.stalled_acks')).toBe(1);
        expect(points.get('dkg.vm_promotion.backfill_recorded_total')).toBe(1);
        expect(points.get('dkg.vm_promotion.retries_total')).toBe(1);
      } finally {
        await meterProvider.shutdown().catch(() => {});
        metrics.disable();
        rebuildMetrics();
      }
    });

    it('resolves cleartext namespaces through the finalized authority index, falling back and retrying singly', async () => {
      const internals = await boot() as Internals & Record<string, any>;
      internals.chain.contextGraphAuthorityIndexRevisionReader = { whenIdle: async () => undefined };
      const snapshot = (active: boolean, id: bigint) => ({
        kind: 'resolved-snapshot', finalizedSnapshot: { active }, expectedOnChainId: id,
      });
      const calls: string[][] = [];
      internals.resolveFinalizedContextGraphAuthorityTargetsV1 = async (ids: readonly string[]) => {
        calls.push([...ids]);
        if (ids.includes('idx-broken')) throw new Error(ids.length > 1 ? 'ambiguous batch' : 'unreadable');
        if (ids.includes('idx-legacy')) return { kind: 'legacy' };
        const known = new Map<string, unknown>([['idx-live', snapshot(true, 4242n)], ['idx-closed', snapshot(false, 4343n)]]);
        return { kind: 'finalized-index', targets: new Map([...known].filter(([id]) => ids.includes(id))) };
      };
      internals.getContextGraphOnChainId = async (id: string) => (id === 'idx-legacy' ? '4444' : null);

      // The index's id is taken; an inactive snapshot is skipped.
      await expect(internals.resolveStorageAckNamespaceTargets(['idx-live', 'idx-closed']))
        .resolves.toEqual(new Map([['idx-live', '4242']]));
      // No finalized index yet: local bindings answer.
      await expect(internals.resolveStorageAckNamespaceTargets(['idx-legacy']))
        .resolves.toEqual(new Map([['idx-legacy', '4444']]));
      // One unreadable name does not block the rest of the batch.
      calls.length = 0;
      await expect(internals.resolveStorageAckNamespaceTargets(['idx-broken', 'idx-live']))
        .resolves.toEqual(new Map([['idx-live', '4242']]));
      expect(calls).toEqual([['idx-broken', 'idx-live'], ['idx-broken'], ['idx-live']]);
    });

    it('lists the sub-graphs a namespace holds ledgered copies in', async () => {
      const internals = await boot() as Internals & Record<string, any>;
      await internals.store.insert(ledgerRow('urn:dkg:share:sub-list-cg:op-1', {
        [LEDGER.namespace]: '"sub-list-cg"',
        [LEDGER.subGraphName]: '"research"',
      }));

      await expect(internals.storageAckLedgerNamespaceSubGraphs('sub-list-cg')).resolves.toEqual(['research']);
      internals.store.query = async () => { throw new Error('store down'); };
      await expect(internals.storageAckLedgerNamespaceSubGraphs('sub-list-cg')).resolves.toEqual([]);
      await expect(internals.storageAckLedgerSubGraphName('sub-list-cg', ual(1))).resolves.toBeUndefined();
    });

    it('passes over malformed, promoted, backed-off and targetless rows in both lanes', async () => {
      setStatic('VM_PROMOTION_UPDATE_MAX_CHECKS', 1);
      const internals = await boot({ sharedMemoryTtlMs: DAY }) as Internals & Record<string, any>;
      await internals.ensureStorageAckLedgerReady();
      const old = new Date(Date.now() - 2 * HOUR);
      // A row with a version the lanes cannot read.
      await internals.store.insert(ledgerRow('urn:dkg:share:edge-cg:storage-ack-bad', {
        [LEDGER.signedAt]: xsdDateTimeLiteral(old),
        [LEDGER.namespace]: '"edge-cg"',
        [LEDGER.kaUal]: ual(130),
        [LEDGER.assertionVersion]: '"zero"',
        [LEDGER.operation]: '"update"',
      }));
      // Promoted already; not a graph-scoped UAL; and one with no target at all.
      await seedCopy(internals.store, { namespace: 'edge-cg', n: 131, ageMs: 2 * HOUR, version: 2, confirmedVersion: 2 });
      await internals.store.insert(ledgerRow('urn:dkg:share:edge-cg:storage-ack-notaual', {
        [LEDGER.signedAt]: xsdDateTimeLiteral(old),
        [LEDGER.namespace]: '"edge-cg"',
        [LEDGER.kaUal]: 'urn:not-a-ual:1',
        [LEDGER.assertionVersion]: '"2"^^<http://www.w3.org/2001/XMLSchema#integer>',
        [LEDGER.operation]: '"update"',
        [LEDGER.contextGraphId]: '"55"',
      }));
      await internals.store.insert(ledgerRow('urn:dkg:share:targetless-cg:storage-ack-x', {
        [LEDGER.signedAt]: xsdDateTimeLiteral(old),
        [LEDGER.namespace]: '"targetless-cg"',
        [LEDGER.kaUal]: ual(132),
        [LEDGER.assertionVersion]: '"2"^^<http://www.w3.org/2001/XMLSchema#integer>',
        [LEDGER.operation]: '"update"',
      }));
      await seedCopy(internals.store, { namespace: 'edge-cg', n: 133, ageMs: 2 * HOUR, version: 2 });
      internals.chain.getMerkleRootCount = async () => 1n;

      const first = await internals.promotePendingStorageAckUpdates();
      const second = await internals.promotePendingStorageAckUpdates();
      const audit = await internals.runVmPromotionAudit();

      // Only chain-checkable rows spend the one-check budget; nothing promotes.
      expect(first.checked + second.checked).toBeGreaterThan(0);
      expect(first.promoted + second.promoted).toBe(0);
      expect(audit.auditedCopies).toBeGreaterThan(0);
      await internals.runPendingStorageAckUpdates();
    });

    it('resolves a copy target from the namespace row when the ledger has none', async () => {
      const internals = await boot() as Internals & Record<string, any>;
      internals.subscribedContextGraphs.set('hosted-name', { subscribed: false, coreHosted: true, onChainId: '70' });
      const candidate = {
        operationSubject: 'op', namespace: 'hosted-name', kaUal: ual(140), assertionVersion: 1n,
        signedAtMs: 0, registered: false,
      };

      expect(internals.storageAckCopyTarget(candidate)).toBe('70');
      expect(internals.storageAckCopyTarget({ ...candidate, namespace: '71' })).toBe('71');
      expect(internals.storageAckCopyTarget({ ...candidate, namespace: 'unknown' })).toBeUndefined();
      await expect(internals.classifyStorageAckCopy({ ...candidate, kaUal: 'urn:not-a-ual:1' }, '70'))
        .resolves.toBe('unknown');
    });

    it('handles prior-version requests it cannot run, a failing reconcile, and shutdown', async () => {
      const internals = await boot() as Internals & Record<string, any>;
      internals.promoteStorageAckPriorVersion({
        contextGraphId: '55', swmGraphId: 'update-e2e-cg', kaUal: ual(150), assertionVersion: 'not-a-version',
      });
      expect(internals.storageAckPriorVersionQueue.size + internals.storageAckPriorVersionFlights.size).toBe(0);
      internals.chain.getLatestMerkleRoot = async () => { throw new Error('rpc down'); };
      internals.promoteStorageAckPriorVersion({
        contextGraphId: '55', swmGraphId: 'update-e2e-cg', kaUal: ual(151), assertionVersion: '1',
      });
      await Promise.all(internals.storageAckPriorVersionFlights.values());
      expect(internals.storageAckPriorVersionFlights.size).toBe(0);
      internals.storageAckPriorVersionQueue.set('queued', { candidate: {}, onChainId: '55' });
      internals.coreHostRecordingsClosed = true;
      internals.drainStorageAckPriorVersionQueue();
      expect(internals.storageAckPriorVersionQueue.size).toBe(0);
    });

    it('refuses a chain-version read it cannot make', async () => {
      const internals = await boot() as Internals & Record<string, any>;
      await expect(internals.readStorageAckKnowledgeAssetRootCount('urn:not-a-ual:1')).rejects.toThrow();
      internals.chain.getKAContextGraphId = undefined;
      await expect(internals.readStorageAckKnowledgeAssetRootCount(ual(160))).rejects.toThrow(/cannot read/);
    });

    it('treats an unreadable liveness as live and an unrecorded row as not persisted', async () => {
      const internals = await boot() as Internals & Record<string, any>;
      await expect(internals.isCoreHostedGraphStillLive('not-a-number')).resolves.toBe(false);
      internals.chain.isContextGraphActiveOnChain = async () => { throw new Error('rpc down'); };
      await expect(internals.isCoreHostedGraphStillLive('5')).resolves.toBe(true);
      await expect(internals.persistCoreHostedPublicCgStrict('never-recorded', '5', internals.coreHostRecordingGeneration))
        .resolves.toBe('persist-failed');
    });

  });

  describe('dormant subscription rows', () => {
    it('declines finally when rehydration is disabled', async () => {
      const internals = await boot();
      internals.contextGraphSubscriptionDormancyById.set('dormant-cg', 'rehydrationDisabled');

      const verdict = await internals.ensureStorageAckVmPromotion({
        contextGraphId: '46', swmGraphId: 'dormant-cg', operation: 'publish',
      });

      expect(verdict).toMatchObject({ ok: false, code: STORAGE_ACK_DECLINE_CODES.CORE_VM_PROMOTION_DISABLED });
      expect(verdict.message).toContain('rehydrationDisabled');
    });

    it('asks rolling activation for a row the activation cap left dormant, ahead of its backlog', async () => {
      const internals = await boot();
      internals.contextGraphSubscriptionDormancyById.set('a-earlier-row', 'activationCap');
      internals.contextGraphSubscriptionDormancyById.set('dormant-cg', 'activationCap');
      const request = vi.fn(() => true);
      internals.contextGraphSubscriptionRehydrationPromotionRuntime = { request, close: async () => undefined };

      const verdict = await internals.ensureStorageAckVmPromotion({
        contextGraphId: '46', swmGraphId: 'dormant-cg', operation: 'publish',
      });

      expect(verdict).toMatchObject({ ok: false, code: STORAGE_ACK_DECLINE_CODES.CORE_VM_PROMOTION_UNAVAILABLE });
      expect(verdict.message).toContain('activationCap');
      expect(request).toHaveBeenCalledOnce();
      // Rolling activation checks it next, not the row that sorts first.
      const pass = internals.contextGraphSubscriptionRollingChecks.beginPass({
        pendingIds: new Set(['a-earlier-row', 'dormant-cg']),
        dormancyById: internals.contextGraphSubscriptionDormancyById as never,
        subscriptions: internals.subscribedContextGraphs,
        warn: () => undefined,
        debug: () => undefined,
      });
      await expect(pass.next(new AbortController().signal)).resolves.toBe('dormant-cg');
    });

    it('declines transiently for a while, then finally, when dormancy does not clear', async () => {
      const internals = await boot();
      internals.contextGraphSubscriptionDormancyById.set('dormant-cg', 'authorityUnavailable');
      const request = { contextGraphId: '46', swmGraphId: 'dormant-cg', operation: 'publish' as const };

      await expect(internals.ensureStorageAckVmPromotion(request))
        .resolves.toMatchObject({ ok: false, code: STORAGE_ACK_DECLINE_CODES.CORE_VM_PROMOTION_UNAVAILABLE });
      internals.storageAckDormantSince.set('dormant-cg', Date.now() - 11 * 60_000);
      await expect(internals.ensureStorageAckVmPromotion(request))
        .resolves.toMatchObject({ ok: false, code: STORAGE_ACK_DECLINE_CODES.CORE_VM_PROMOTION_DISABLED });
    });
  });

  describe('pending-update lane and ledger readiness', () => {
    it('pages past promoted rows so a new update is reached within a few runs', async () => {
      setStatic('VM_PROMOTION_UPDATE_PAGE_SIZE', 2);
      setStatic('VM_PROMOTION_UPDATE_MAX_CHECKS', 1);
      const internals = await boot();
      for (let n = 60; n < 66; n += 1) {
        await seedCopy(internals.store, {
          namespace: 'lane-cg', n, ageMs: 5 * 60_000, version: 2, confirmedVersion: 2, target: '55',
        });
      }
      await seedCopy(internals.store, { namespace: 'lane-cg', n: 90, ageMs: 5 * 60_000, version: 2, target: '55' });
      internals.chain.getMerkleRootCount = async () => 2n;
      const reconciled: string[] = [];
      (internals as any).reconcileStorageAckCopy = async (candidate: { kaUal: string }) => {
        reconciled.push(candidate.kaUal);
        return true;
      };

      for (let run = 0; run < 6 && reconciled.length === 0; run += 1) {
        await internals.promotePendingStorageAckUpdates();
      }

      expect(reconciled).toEqual([ual(90)]);
    });

    it('promotes updates while pre-ledger copies are not grandfathered yet', async () => {
      const internals = await boot();
      internals.storageAckLedgerReady = false;
      await seedCopy(internals.store, { namespace: 'lane-cg', n: 91, ageMs: 5 * 60_000, version: 2, target: '55' });
      internals.chain.getMerkleRootCount = async () => 2n;
      const reconciled: string[] = [];
      (internals as any).reconcileStorageAckCopy = async (candidate: { kaUal: string }) => {
        reconciled.push(candidate.kaUal);
        return true;
      };

      await internals.promotePendingStorageAckUpdates();

      expect(reconciled).toEqual([ual(91)]);
    });

    it('grandfathers once per store, and again only for a window another version may have run', async () => {
      const internals = await boot();
      const grandfatherRuns: string[] = [];
      const update = internals.store.update!.bind(internals.store);
      internals.store.update = (async (sparql: string, options?: unknown) => {
        if (sparql.includes(`<${LEDGER.grandfathered}> true`)) grandfatherRuns.push(sparql);
        return update(sparql, options as never);
      }) as typeof internals.store.update;

      await internals.ensureStorageAckLedgerReady();
      internals.storageAckLedgerReady = false;
      await internals.ensureStorageAckLedgerReady();
      expect(grandfatherRuns).toHaveLength(1);

      // The node last ran with a ledger two hours ago; meanwhile another
      // version stored a copy without one. An older unledgered copy (synced
      // long ago) is not in that window.
      await internals.store.update!(storageAckLedgerMarkUpdate(
        STORAGE_ACK_LEDGER_GRAPH, LEDGER.seenAt, new Date(Date.now() - 2 * HOUR),
      ));
      const duringRollback = await seedCopy(internals.store, { namespace: 'rollback-cg', n: 92, ageMs: HOUR, ledger: 'none' });
      const longAgo = await seedCopy(internals.store, { namespace: 'rollback-cg', n: 93, ageMs: 3 * HOUR, ledger: 'none' });
      internals.storageAckLedgerReady = false;
      await internals.ensureStorageAckLedgerReady();

      expect(grandfatherRuns).toHaveLength(2);
      expect(await ledgerHas(internals.store, duringRollback.op, LEDGER.grandfathered)).toBe(true);
      expect(await ledgerHas(internals.store, longAgo.op, LEDGER.grandfathered)).toBe(false);
    });

    it('releases a registered copy once a later version lands, and stops counting it as stalled', async () => {
      const internals = await boot({ sharedMemoryTtlMs: DAY });
      await internals.ensureStorageAckLedgerReady();
      await internals.recordCoreHostedPublicCg('55', 'released-cg');
      const copy = await seedCopy(internals.store, {
        namespace: 'released-cg', n: 94, ageMs: 2 * HOUR, version: 2, registered: true,
      });
      internals.chain.getMerkleRootCount = async () => 3n;

      const status = await internals.runVmPromotionAudit();

      expect(status).toMatchObject({ stalledOnChain: 0, supersededCopies: 1 });
      expect(await ledgerHas(internals.store, copy.op, LEDGER.supersededAt)).toBe(true);
    });
  });

  it('keeps a ledgered sub-graph copy past the TTL and expires an unledgered one', async () => {
    const internals = await boot({ sharedMemoryTtlMs: 60_000 });
    await internals.ensureStorageAckLedgerReady();
    const kept = await seedCopy(internals.store, {
      namespace: 'sub-ttl-cg', n: 96, ageMs: 2 * HOUR, subGraphName: 'research',
    });
    const expired = await seedCopy(internals.store, {
      namespace: 'sub-ttl-cg', n: 97, ageMs: 2 * HOUR, subGraphName: 'research', ledger: 'none',
    });

    await internals.cleanupExpiredSharedMemory();

    expect(kept.metaGraph).toBe('did:dkg:context-graph:sub-ttl-cg/research/_shared_memory_meta');
    expect(await count(internals.store, kept.metaGraph, kept.op)).toBeGreaterThan(0);
    expect(await count(internals.store, kept.metaGraph, kept.head)).toBeGreaterThan(0);
    expect(await count(internals.store, kept.assertionGraph)).toBe(1);
    expect(await count(internals.store, expired.metaGraph, expired.op)).toBe(0);
    expect(await count(internals.store, expired.metaGraph, expired.head)).toBe(0);
    expect(await count(internals.store, expired.assertionGraph)).toBe(0);
  });

  it('tears an expired sub-graph head down only under that sub-graph\'s per-KA write lock', async () => {
    const internals = await boot({ sharedMemoryTtlMs: 60_000 });
    await internals.ensureStorageAckLedgerReady();
    await seedCopy(internals.store, {
      namespace: 'lock-sub-cg', n: 98, ageMs: HOUR, subGraphName: 'research', ledger: 'none',
    });
    // A retained ledgered copy names the namespace to the cleanup walk.
    await seedCopy(internals.store, { namespace: 'lock-sub-cg', n: 99, ageMs: HOUR, subGraphName: 'research' });
    const sources: string[] = [];
    const query = internals.store.query.bind(internals.store);
    internals.store.query = (async (sparql: string, options?: { source?: string }) => {
      if (options?.source) sources.push(options.source);
      return query(sparql, options as never);
    }) as typeof internals.store.query;
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const holder = withKeyedLocks(
      internals.writeLocks,
      [swmKaWriteLockKey('lock-sub-cg', 'research', ual(98))],
      () => held,
    );

    const cleanup = internals.cleanupExpiredSharedMemory();
    for (let i = 0; i < 100 && !sources.includes('agent.swmCleanup.graphScopedMetadata'); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(sources).toContain('agent.swmCleanup.graphScopedMetadata');
    expect(sources).not.toContain('agent.swmCleanup.currentHeadOwner');
    release();
    await holder;
    await cleanup;
    expect(sources).toContain('agent.swmCleanup.currentHeadOwner');
  });

  it('tears an expired head down only under the per-KA write lock', async () => {
    const internals = await boot({ sharedMemoryTtlMs: 60_000 });
    await internals.ensureStorageAckLedgerReady();
    await seedCopy(internals.store, { namespace: 'lock-cg', n: 95, ageMs: HOUR, ledger: 'none' });
    const sources: string[] = [];
    const query = internals.store.query.bind(internals.store);
    internals.store.query = (async (sparql: string, options?: { source?: string }) => {
      if (options?.source) sources.push(options.source);
      return query(sparql, options as never);
    }) as typeof internals.store.query;
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const holder = withKeyedLocks(internals.writeLocks, [swmKaWriteLockKey('lock-cg', undefined, ual(95))], () => held);

    const cleanup = internals.cleanupExpiredSharedMemory();
    for (let i = 0; i < 100 && !sources.includes('agent.swmCleanup.graphScopedMetadata'); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await new Promise((resolve) => setTimeout(resolve, 20));

    // A writer holding the lock (an ACK or share) is never interleaved with.
    expect(sources).toContain('agent.swmCleanup.graphScopedMetadata');
    expect(sources).not.toContain('agent.swmCleanup.currentHeadOwner');
    release();
    await holder;
    await cleanup;
    expect(sources).toContain('agent.swmCleanup.currentHeadOwner');
  });
});
