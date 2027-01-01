import { backgroundWorkRetirementOf } from '../src/background-work-retirement.js';
import { stubDurableSync } from './_helpers/stub-durable-sync.js';
import { describe, expect, it, vi } from 'vitest';
import {
  createGraphKnowledgeAssetScope,
  createOperationContext,
  DKGEvent,
  knowledgeAssetLayerGraphUri,
  MemoryLayer,
  PROTOCOL_SYNC,
  SYSTEM_CONTEXT_GRAPHS,
} from '@origintrail-official/dkg-core';
import { computeFlatKCRootV10, generateGraphKnowledgeAssetMetadata } from '@origintrail-official/dkg-publisher';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import {
  DKGAgent,
  FOREGROUND_CATCHUP_SYNC_PRIORITY,
} from '../src/index.js';
import type { ContextGraphMembershipStore, SwmSnapshotCoverage } from '../src/dkg-agent-types.js';
import {
  getSyncBackpressureSnapshot,
  resolveSyncGlobalBackpressure,
  SyncBackpressureBusyError,
  withGlobalSyncBackpressure,
} from '../src/sync/backpressure.js';
import type { SyncPhase } from '../src/sync/auth/request-build.js';
import {
  getSyncCheckpointKey,
  type SyncCheckpointScope,
} from '../src/sync/checkpoint/state.js';
import type { SyncPageResult } from '../src/sync/requester/page-fetch.js';
import {
  UNRESTRICTED_SYNC_WORK,
  createSyncFetchSharingIdentity,
  createSyncWorkAdmission,
} from '../src/sync/work-admission.js';
import {
  createChallengePinnedExactAssetSelection,
  createUalOnlyExactAssetSelection,
} from '../src/sync/exact-assets.js';
import { DKGAgentBase } from '../src/dkg-agent-base.js';
import {
  VmReconcileQueueClosedError,
  VmReconcileShutdownTimeoutError,
} from '../src/vm-reconcile-service.js';
import { exactAssetFetchSessionPolicy } from '../src/sync/requester/exact-durable-fetch.js';
import { createGraphScopedDurableManifestPlan } from '../src/sync/durable-integrity.js';
import { createDurableSyncAccumulator, finalizeDurableSyncCompletion } from '../src/sync/durable-progress.js';
import { settleDurableDataFromHoldings } from '../src/sync/requester/durable-data-holdings.js';
import { stubLifecycleFetch } from './_helpers/sync-fetch-coalescing.js';

const PEER_A = '12D3KooWSmU3owJvB9sFw8uApDgKrv2VBMecsGGvgAc4Gq6hB57M';
const PEER_B = '12D3KooWAbLiM6Xy2TfXtFpUrXqttnTSuctW8Lo1mkauaijsNrWw';
const DEFAULT_DEADLINE = Date.UTC(2100, 0, 1);

type FetchArgs = {
  remotePeerId?: string;
  contextGraphId?: string;
  includeSharedMemory?: boolean;
  phase?: SyncPhase;
  graphUri?: string;
  deadline?: number;
  snapshotRef?: string;
  sinceBatchId?: string;
  signal?: AbortSignal;
  recovery?: boolean;
  manifestDigest?: `sha256:${string}`;
  assetUals?: string[];
  returnAcceptedPrefixOnRetryableTransportFailure?: boolean;
  requesterScope?: SyncCheckpointScope;
  maxAcceptedQuads?: number;
  maxAcceptedHeapBytesEstimate?: number;
  workAdmission?: typeof UNRESTRICTED_SYNC_WORK;
};

const EXACT_UAL_7 = 'did:dkg:base:84532/0x0000000000000000000000000000000000000001/7';
const EXACT_UAL_8 = 'did:dkg:base:84532/0x0000000000000000000000000000000000000001/8';

const exactSelection = (...assetUals: string[]) =>
  createUalOnlyExactAssetSelection(assetUals);

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function flushMicrotasks(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

async function waitFor(condition: () => boolean, timeoutMs = 1_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition was not met before timeout');
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function cleanDurableSyncResult() {
  return {
    insertedTriples: 0,
    fetchedMetaTriples: 0,
    fetchedDataTriples: 0,
    insertedMetaTriples: 0,
    insertedDataTriples: 0,
    bytesReceived: 0,
    resumedPhases: 0,
    timedOutPhases: 0,
    completedPhases: 1,
    checkpointAdvances: 0,
    emptyResponses: 0,
    metaOnlyResponses: 0,
    dataRejectedMissingMeta: 0,
    rejectedKcs: 0,
    failedPeers: 0,
    failedPhases: 0,
    deniedPhases: 0,
  };
}

/**
 * A round's result as the settlement of a generation the store already held
 * produces it, with that peer's terminal boundary in the agent's checkpoints.
 */
function heldGenerationRoundResult(agent: DKGAgent, contextGraphId: string, remotePeerId: string) {
  const meta = [1, 2].flatMap((kaNumber) => {
    const ual = `did:dkg:hardhat:31337/0x00000000000000000000000000000000000000ef/${kaNumber}`;
    const graph = knowledgeAssetLayerGraphUri(
      contextGraphId,
      MemoryLayer.VerifiableMemory,
      createGraphKnowledgeAssetScope(ual, '1'),
    );
    const payload = [{ subject: `urn:held:${kaNumber}`, predicate: 'urn:held:value', object: '"v1"', graph }];
    return generateGraphKnowledgeAssetMetadata({
      ual, contextGraphId, merkleRoot: computeFlatKCRootV10(payload, []), publisherPeerId: 'publisher-peer',
      accessPolicy: 'public', timestamp: new Date(0), assertionVersion: '1', publicTripleCount: 1,
      privateTripleCount: 0, assertionGraph: graph,
    }, { status: 'tentative' });
  });
  const manifest = createGraphScopedDurableManifestPlan(meta, contextGraphId)!;
  const checkpoints = (agent as any).syncCheckpoints;
  const accumulator = createDurableSyncAccumulator();
  settleDurableDataFromHoldings({
    plan: { kind: 'held', assets: manifest.descriptors.length },
    remotePeerId,
    contextGraphId,
    manifest,
    accumulator,
    deleteCheckpoint: (key) => checkpoints.delete(key),
    setCheckpoint: (key, checkpoint) => checkpoints.setManifestBoundOffset(key, checkpoint.offset,
      checkpoint.binding!.manifestDigest, Date.now(), checkpoint.binding!.manifestPrefixDigest, checkpoint.binding!.terminal),
  });
  return finalizeDurableSyncCompletion(accumulator);
}

function cleanSharedMemorySyncResult() {
  return {
    insertedTriples: 0,
    fetchedMetaTriples: 0,
    fetchedDataTriples: 0,
    insertedMetaTriples: 0,
    insertedDataTriples: 0,
    bytesReceived: 0,
    resumedPhases: 0,
    timedOutPhases: 0,
    completedPhases: 1,
    checkpointAdvances: 0,
    emptyResponses: 0,
    droppedDataTriples: 0,
    failedPeers: 0,
    failedPhases: 0,
    deniedPhases: 0,
  };
}

function emptySyncPage(phase: string): SyncPageResult {
  return {
    quads: [],
    bytesReceived: 0,
    resumedFromOffset: 0,
    responderSessionStartedFresh: true,
    nextOffset: 0,
    checkpointKey: `checkpoint:${phase}`,
    completed: true,
    timedOut: false,
  };
}

async function createAgentWithSend(
  sendToPeer: (...args: unknown[]) => Promise<Uint8Array>,
  backpressure?: {
    syncGlobalMaxInflight: number;
    syncGlobalQueueLimit: number;
    syncContextGraphPriorities?: Record<string, number>;
  },
  contextGraphMembershipStore?: ContextGraphMembershipStore,
): Promise<DKGAgent> {
  const agent = await DKGAgent.create({
    name: 'SyncFetchCoalescing',
    listenHost: '127.0.0.1',
    chainAdapter: new MockChainAdapter(),
    rfc64CatalogActivation: { enabled: false },
    contextGraphMembershipStore,
    ...backpressure,
  });
  (agent as any).resolveRfc64CatalogReceiverAuthorityV1 = () => ({
    legacySyncAllowed: true,
  });
  (agent as any).messenger = { sendToPeer };
  (agent as any).buildSyncRequest = async () => new Uint8Array([1, 2, 3]);
  return agent;
}

describe('exact VM recovery lifecycle', () => {
  it('reopens reconcile and membership persistence admission on same-object restart', async () => {
    const membershipUpsert = vi.fn(async () => undefined);
    const agent = await createAgentWithSend(
      async () => new Uint8Array(0),
      undefined,
      {
        loadAll: async () => [],
        upsert: membershipUpsert,
        delete: async () => undefined,
      },
    );
    try {
      await agent.start();
      const initialGeneration = (agent as any).workLifetime.generation;
      await agent.stop();
      expect((agent as any).vmReconcileRotationClosed).toBe(true);
      expect((agent as any).workLifetime.generation).toBe(initialGeneration + 1);
      expect((agent as any).contextGraphMembershipPersistence.status().closed).toBe(true);

      await agent.start();
      expect((agent as any).vmReconcileRotationClosed).toBe(false);
      expect((agent as any).workLifetime.generation).toBe(initialGeneration + 1);
      expect((agent as any).vmReconcileScheduling.snapshot().closed).toBe(false);
      expect((agent as any).contextGraphMembershipPersistence.status().closed).toBe(false);
      const upsertsBeforeRestartProbe = membershipUpsert.mock.calls.length;
      await agent.upsertContextGraphMember({
        contextGraphId: 'restart-membership',
        principalType: 'node',
        principalId: PEER_A,
        status: 'active',
      }, { strict: true });
      expect(membershipUpsert).toHaveBeenCalledTimes(upsertsBeforeRestartProbe + 1);
    } finally {
      await agent.stop().catch(() => {});
    }
  });

  it.each(['configured-store', 'storeless'] as const)(
    'awaits strict membership reconciliation and propagates failure with a %s',
    async (storeCase) => {
      const membershipUpsert = vi.fn(async () => undefined);
      const agent = await createAgentWithSend(
        async () => new Uint8Array(0),
        undefined,
        storeCase === 'configured-store'
          ? {
              loadAll: async () => [],
              upsert: membershipUpsert,
              delete: async () => undefined,
            }
          : undefined,
      );
      const reconciliation = deferred<void>();
      const reconciliationFailure = new Error('responsibility reconciliation failed');
      const reconcile = vi.spyOn(agent, 'reconcileRfc64CatalogResponsibilityV1')
        .mockReturnValue(reconciliation.promise);
      try {
        let settled = false;
        const strictWrite = agent.upsertContextGraphMember({
          contextGraphId: `strict-membership-${storeCase}`,
          principalType: 'node',
          principalId: PEER_A,
          status: 'active',
        }, { strict: true });
        const failure = strictWrite.then(
          () => { settled = true; return undefined; },
          (error: unknown) => { settled = true; return error; },
        );

        await vi.waitFor(() => expect(reconcile).toHaveBeenCalledOnce());
        expect(membershipUpsert).toHaveBeenCalledTimes(
          storeCase === 'configured-store' ? 1 : 0,
        );
        expect(settled).toBe(false);

        reconciliation.reject(reconciliationFailure);
        expect(await failure).toBe(reconciliationFailure);
      } finally {
        reconciliation.resolve();
        await agent.stop().catch(() => {});
      }
    },
  );

  it('quarantines a physically active reconcile until shutdown is retried', async () => {
    const timeoutDescriptor = Object.getOwnPropertyDescriptor(
      DKGAgentBase,
      'VM_RECONCILE_SHUTDOWN_TIMEOUT_MS',
    )!;
    Object.defineProperty(DKGAgentBase, 'VM_RECONCILE_SHUTDOWN_TIMEOUT_MS', {
      ...timeoutDescriptor,
      value: 1,
    });
    const agent = await createAgentWithSend(async () => new Uint8Array(0));
    const targetEntered = deferred<void>();
    const releaseTarget = deferred<void>();
    const heal = vi.fn(async () => undefined);
    try {
      await agent.start();
      const oldDispatcher = (agent as any).vmReconcileScheduling;
      (agent as any).resolveVmReconcileTarget = async () => {
        targetEntered.resolve();
        await releaseTarget.promise;
        return {};
      };
      (agent as any).healStrandedScopedKCs = heal;

      const oldRun = (agent as any).runVmReconcileForCg('restart-retirement', 'manual');
      const oldOutcome = oldRun.catch((error: unknown) => error);
      await targetEntered.promise;
      await expect(agent.stop()).rejects.toBeInstanceOf(VmReconcileShutdownTimeoutError);
      expect(oldDispatcher.snapshot()).toMatchObject({ active: 0, closed: true });
      await expect(oldOutcome).resolves.toBeInstanceOf(VmReconcileQueueClosedError);
      await expect(agent.start()).rejects.toBeInstanceOf(VmReconcileShutdownTimeoutError);

      releaseTarget.resolve();
      await backgroundWorkRetirementOf(agent).pending('graph');
      expect(heal).not.toHaveBeenCalled();
      await agent.stop();

      await agent.start();
      const newDispatcher = (agent as any).vmReconcileScheduling;
      expect(newDispatcher).not.toBe(oldDispatcher);
      expect(newDispatcher.snapshot().closed).toBe(false);
    } finally {
      releaseTarget.resolve();
      await agent.stop().catch(() => {});
      Object.defineProperty(
        DKGAgentBase,
        'VM_RECONCILE_SHUTDOWN_TIMEOUT_MS',
        timeoutDescriptor,
      );
    }
  });
});

function fetchPages(agent: DKGAgent, args: FetchArgs = {}): Promise<SyncPageResult> {
  return (agent as any).fetchSyncPages(
    createOperationContext('sync'),
    args.remotePeerId ?? PEER_A,
    args.contextGraphId ?? 'coalesced-cg',
    args.includeSharedMemory ?? false,
    args.phase ?? 'data',
    args.graphUri ?? 'did:dkg:context-graph:coalesced-cg',
    args.deadline ?? DEFAULT_DEADLINE,
    {
      snapshotRef: args.snapshotRef,
      sinceBatchId: args.sinceBatchId,
      signal: args.signal,
      recovery: args.recovery,
      manifestDigest: args.manifestDigest,
      assetUals: args.assetUals,
      returnAcceptedPrefixOnRetryableTransportFailure:
        args.returnAcceptedPrefixOnRetryableTransportFailure,
      requesterScope: args.requesterScope,
      maxAcceptedQuads: args.maxAcceptedQuads,
      maxAcceptedHeapBytesEstimate: args.maxAcceptedHeapBytesEstimate,
      workAdmission: args.workAdmission,
    },
  );
}

describe('DKGAgent sync fetch coalescing', () => {
  it('normalizes the legacy positional fetch tail without losing snapshot scope', async () => {
    const buildSyncRequest = vi.fn(async () => new Uint8Array([1, 2, 3]));
    const agent = await createAgentWithSend(async () => new Uint8Array(0));
    (agent as any).buildSyncRequest = buildSyncRequest;

    try {
      await agent.fetchSyncPages(
        createOperationContext('sync'),
        PEER_A,
        'legacy-positional-cg',
        true,
        'snapshot',
        '',
        DEFAULT_DEADLINE,
        'legacy-snapshot-ref',
        'legacy-batch-id',
        undefined,
        true,
        true,
        [EXACT_UAL_7],
      );

      expect(buildSyncRequest).toHaveBeenCalledWith(
        'legacy-positional-cg',
        0,
        expect.any(Number),
        true,
        PEER_A,
        'snapshot',
        'legacy-snapshot-ref',
        'legacy-batch-id',
        undefined,
        true,
        [EXACT_UAL_7],
      );
    } finally {
      await agent.stop().catch(() => {});
    }
  });

  it('joins concurrent identical fetches onto one sync page sequence', async () => {
    const response = deferred<Uint8Array>();
    let sends = 0;
    const agent = await createAgentWithSend(async () => {
      sends++;
      return response.promise;
    });

    try {
      const first = fetchPages(agent);
      await flushMicrotasks();
      const second = fetchPages(agent);
      await flushMicrotasks();

      expect(sends).toBe(1);
      response.resolve(new Uint8Array(0));
      const [firstResult, secondResult] = await Promise.all([first, second]);
      expect(firstResult).toBe(secondResult);
      expect(firstResult.quads).toEqual([]);
    } finally {
      await agent.stop().catch(() => {});
    }
  });

  it('coalesces explicit unrestricted policies but isolates distinct budget owners', async () => {
    const response = deferred<Uint8Array>();
    let sends = 0;
    const agent = await createAgentWithSend(async () => {
      sends += 1;
      return response.promise;
    });

    try {
      const first = fetchPages(agent, { workAdmission: UNRESTRICTED_SYNC_WORK });
      await flushMicrotasks();
      const second = fetchPages(agent, { workAdmission: UNRESTRICTED_SYNC_WORK });
      await flushMicrotasks();
      expect(sends).toBe(1);

      const isolatedA = fetchPages(agent, {
        workAdmission: createSyncWorkAdmission(() => 1_000),
      });
      const isolatedB = fetchPages(agent, {
        workAdmission: createSyncWorkAdmission(() => 1_000),
      });
      await flushMicrotasks();
      expect(sends).toBe(3);

      response.resolve(new Uint8Array());
      await Promise.all([first, second, isolatedA, isolatedB]);
    } finally {
      await agent.stop().catch(() => {});
    }
  });

  it.each([
    {
      name: 'independently minted sharing identities',
      identities: [createSyncFetchSharingIdentity(), createSyncFetchSharingIdentity()],
      expectedSends: 2,
    },
    {
      name: 'one deliberately shared identity',
      identities: (() => {
        const identity = createSyncFetchSharingIdentity();
        return [identity, identity];
      })(),
      expectedSends: 1,
    },
  ])('preserves request ownership for $name', async ({ identities, expectedSends }) => {
    const responses = [deferred<Uint8Array>(), deferred<Uint8Array>()];
    let sends = 0;
    const agent = await createAgentWithSend(async () => responses[sends++]!.promise);
    try {
      const first = fetchPages(agent, {
        workAdmission: createSyncWorkAdmission(() => 1_000, {
          fetchSharingIdentity: identities[0],
        }),
      });
      await flushMicrotasks();
      const second = fetchPages(agent, {
        workAdmission: createSyncWorkAdmission(() => 1_000, {
          fetchSharingIdentity: identities[1],
        }),
      });
      let secondSettled = false;
      void second.then(() => { secondSettled = true; });
      await flushMicrotasks();
      expect(sends).toBe(expectedSends);
      responses[0]!.resolve(new Uint8Array());
      const firstResult = await first;
      await flushMicrotasks();
      expect(secondSettled).toBe(expectedSends === 1);
      responses[1]!.resolve(new Uint8Array());
      const secondResult = await second;
      expect(firstResult === secondResult).toBe(expectedSends === 1);
      expect(firstResult.quads).toEqual([]);
      expect(secondResult.quads).toEqual([]);
    } finally {
      for (const response of responses) response.resolve(new Uint8Array());
      await agent.stop();
    }
  });

  it('does not coalesce different sync identity keys', async () => {
    const cases: Array<{ name: string; base: FetchArgs; variant: FetchArgs }> = [
      { name: 'remotePeerId', base: {}, variant: { remotePeerId: PEER_B } },
      { name: 'contextGraphId', base: {}, variant: { contextGraphId: 'other-cg', graphUri: 'did:dkg:context-graph:other-cg' } },
      { name: 'includeSharedMemory', base: {}, variant: { includeSharedMemory: true, graphUri: 'did:dkg:context-graph:coalesced-cg/_shared_memory' } },
      { name: 'phase', base: {}, variant: { phase: 'meta', graphUri: 'did:dkg:context-graph:coalesced-cg/_meta' } },
      { name: 'graphUri', base: {}, variant: { graphUri: 'did:dkg:context-graph:coalesced-cg/_alternate' } },
      {
        name: 'snapshotRef',
        base: { includeSharedMemory: true, phase: 'snapshot', graphUri: '', snapshotRef: 'snapshot-a' },
        variant: { includeSharedMemory: true, phase: 'snapshot', graphUri: '', snapshotRef: 'snapshot-b' },
      },
      { name: 'sinceBatchId', base: { sinceBatchId: '10' }, variant: { sinceBatchId: '11' } },
      { name: 'recovery', base: { includeSharedMemory: true, recovery: false }, variant: { includeSharedMemory: true, recovery: true } },
      {
        name: 'manifestDigest',
        base: { manifestDigest: `sha256:${'aa'.repeat(32)}` },
        variant: { manifestDigest: `sha256:${'bb'.repeat(32)}` },
      },
      // Exact VM batches: different asset filters must never share a page
      // sequence, and an exact batch must never join a full sync.
      { name: 'assetUals', base: { assetUals: [EXACT_UAL_7] }, variant: { assetUals: [EXACT_UAL_8] } },
      { name: 'assetUals-vs-full', base: {}, variant: { assetUals: [EXACT_UAL_7] } },
      {
        name: 'returnAcceptedPrefixOnRetryableTransportFailure',
        base: {},
        variant: { returnAcceptedPrefixOnRetryableTransportFailure: true },
      },
      { name: 'requesterScope', base: {}, variant: { requesterScope: 'selected-swm-meta:test' } },
      { name: 'maxAcceptedQuads', base: {}, variant: { maxAcceptedQuads: 10 } },
      { name: 'maxAcceptedHeapBytesEstimate', base: {}, variant: { maxAcceptedHeapBytesEstimate: 4096 } },
    ];

    for (const testCase of cases) {
      const response = deferred<Uint8Array>();
      let sends = 0;
      const agent = await createAgentWithSend(async () => {
        sends++;
        return response.promise;
      });

      try {
        const first = fetchPages(agent, testCase.base);
        await flushMicrotasks();
        const second = fetchPages(agent, testCase.variant);
        await flushMicrotasks();

        expect(sends, testCase.name).toBe(2);
        response.resolve(new Uint8Array(0));
        await Promise.all([first, second]);
      } finally {
        await agent.stop().catch(() => {});
      }
    }
  });

  it('coalesces equivalent fetches whose callers computed different deadlines', async () => {
    const response = deferred<Uint8Array>();
    let sends = 0;
    const agent = await createAgentWithSend(async () => {
      sends++;
      return response.promise;
    });

    try {
      const first = fetchPages(agent, { deadline: DEFAULT_DEADLINE });
      await flushMicrotasks();
      const second = fetchPages(agent, { deadline: DEFAULT_DEADLINE + 1 });
      await flushMicrotasks();

      expect(sends).toBe(1);
      response.resolve(new Uint8Array(0));
      const [firstResult, secondResult] = await Promise.all([first, second]);
      expect(firstResult).toBe(secondResult);
    } finally {
      await agent.stop().catch(() => {});
    }
  });

  it('clears the in-flight entry after success and after failure', async () => {
    let sends = 0;
    let failParser = true;
    const agent = await createAgentWithSend(async () => {
      sends++;
      // The retry receives an explicit EOF. A nonempty, unparseable DATA page is not EOF.
      return new TextEncoder().encode(failParser ? '<not-valid-nquads>' : '');
    });
    (agent as any).getOrCreateSyncVerifyWorker = () => ({
      parseAndFilter: async () => {
        throw new Error('parse failed');
      },
    });

    try {
      await expect(fetchPages(agent)).rejects.toThrow('parse failed');
      expect(sends).toBe(1);

      failParser = false;
      await expect(fetchPages(agent)).resolves.toMatchObject({ quads: [] });
      expect(sends).toBe(2);

      await expect(fetchPages(agent)).resolves.toMatchObject({ quads: [] });
      expect(sends).toBe(3);
    } finally {
      await agent.stop().catch(() => {});
    }
  });

  it('isolates a signal-bounded fetch from a background shared fetch', async () => {
    const response = deferred<Uint8Array>();
    let sends = 0;
    const agent = await createAgentWithSend(async () => {
      sends++;
      return response.promise;
    });
    const abort = new AbortController();

    try {
      const first = fetchPages(agent);
      await flushMicrotasks();
      const second = fetchPages(agent, { signal: abort.signal });
      await flushMicrotasks();
      expect(sends).toBe(2);

      abort.abort(new Error('waiter aborted'));
      await expect(second).rejects.toMatchObject({ name: 'AbortError', message: 'waiter aborted' });

      response.resolve(new Uint8Array(0));
      await expect(first).resolves.toMatchObject({ quads: [] });
      expect(sends).toBe(2);
    } finally {
      await agent.stop().catch(() => {});
    }
  });

  it('aborts the shared fetch when the last waiter aborts', async () => {
    let sends = 0;
    let sendSignal: AbortSignal | undefined;
    const abortObserved = deferred<void>();
    const agent = await createAgentWithSend(async (...args: unknown[]) => {
      sends++;
      const options = args[3] as { signal?: AbortSignal };
      sendSignal = options.signal;
      return new Promise<Uint8Array>((_resolve, reject) => {
        const rejectAbort = () => {
          abortObserved.resolve();
          const err = new Error('shared fetch aborted');
          err.name = 'AbortError';
          reject(err);
        };
        if (options.signal?.aborted) {
          rejectAbort();
          return;
        }
        options.signal?.addEventListener('abort', rejectAbort, { once: true });
      });
    });
    const abort = new AbortController();

    try {
      const waiter = fetchPages(agent, { signal: abort.signal });
      await flushMicrotasks();
      expect(sends).toBe(1);
      expect(sendSignal?.aborted).toBe(false);

      abort.abort(new Error('only waiter aborted'));
      await expect(waiter).rejects.toMatchObject({ name: 'AbortError', message: 'only waiter aborted' });
      await abortObserved.promise;
      expect(sendSignal?.aborted).toBe(true);
    } finally {
      await agent.stop().catch(() => {});
    }
  });

  it('evicts an aborted shared lane before starting its replacement fetch', async () => {
    const responses = [deferred<Uint8Array>(), deferred<Uint8Array>()];
    const identity = createSyncFetchSharingIdentity();
    let sends = 0;
    const agent = await createAgentWithSend(async () => responses[sends++]!.promise);
    const stop = new AbortController();
    const node = (agent as any).node;
    const originalStopSignal = Object.getOwnPropertyDescriptor(node, 'stopSignal');
    Object.defineProperty(node, 'stopSignal', {
      configurable: true,
      get: () => stop.signal,
    });
    const workAdmission = () => createSyncWorkAdmission(() => 1_000, {
      fetchSharingIdentity: identity,
    });

    try {
      const first = fetchPages(agent, { workAdmission: workAdmission() });
      const firstOutcome = first.then(
        (value) => ({ status: 'fulfilled' as const, value }),
        (reason) => ({ status: 'rejected' as const, reason }),
      );
      await flushMicrotasks();
      expect(sends).toBe(1);

      // Node shutdown synchronously aborts the shared fetch controller while
      // this deliberately non-cooperative transport keeps its promise pending.
      // The stale entry therefore remains visible long enough for the next
      // caller to prove that it is evicted instead of joined.
      stop.abort(new Error('node stopping'));
      const replacement = fetchPages(agent, { workAdmission: workAdmission() });
      const replacementOutcome = replacement.then(
        (value) => ({ status: 'fulfilled' as const, value }),
        (reason) => ({ status: 'rejected' as const, reason }),
      );
      await flushMicrotasks();
      // The new fetch observes the already-aborted node signal before transport.
      // If it had joined the stale entry, it would remain blocked on response 0.
      expect(await replacementOutcome).toMatchObject({
        status: 'rejected',
        reason: { name: 'AbortError', message: 'node stopping' },
      });
      expect(sends).toBe(1);

      responses[0]!.resolve(new Uint8Array());
      expect(await firstOutcome).toMatchObject({
        status: 'rejected',
        reason: { name: 'AbortError', message: 'node stopping' },
      });
    } finally {
      if (originalStopSignal) {
        Object.defineProperty(node, 'stopSignal', originalStopSignal);
      } else {
        delete node.stopSignal;
      }
      for (const response of responses) response.resolve(new Uint8Array());
      await agent.stop().catch(() => {});
    }
  });

  it('joins concurrent direct durable syncs and clears the entry after settle', async () => {
    const firstMetaFetch = deferred<SyncPageResult>();
    let fetchCalls = 0;
    const agent = await createAgentWithSend(
      async () => new Uint8Array(0),
      { syncGlobalMaxInflight: 1, syncGlobalQueueLimit: 0 },
    );
    stubLifecycleFetch(agent, async ({ phase }) => {
      fetchCalls++;
      if (fetchCalls === 1) return firstMetaFetch.promise;
      return emptySyncPage(phase);
    });
    (agent as any).processDurableBatchInWorker = async () => ({
      verifiedData: [],
      verifiedMeta: [],
      totalFetchedDataQuads: 0,
      totalFetchedMetaQuads: 0,
      rejectedKcs: 0,
      emptyResponses: 1,
      metaOnlyResponses: 0,
      dataRejectedMissingMeta: 0,
    });

    try {
      const first = (agent as any).syncFromPeerDetailed(PEER_A, ['coalesced-cg']);
      const second = (agent as any).syncFromPeerDetailed(PEER_A, ['coalesced-cg']);
      await waitFor(() => fetchCalls === 1);
      expect(fetchCalls).toBe(1);

      firstMetaFetch.resolve(emptySyncPage('meta'));
      const [firstResult, secondResult] = await Promise.all([first, second]);
      expect(firstResult).toBe(secondResult);
      expect(fetchCalls).toBe(2);

      const third = (agent as any).syncFromPeerDetailed(PEER_A, ['coalesced-cg']);
      await expect(third).resolves.toMatchObject({ failedPeers: 0 });
      expect(fetchCalls).toBe(4);
    } finally {
      await agent.stop().catch(() => {});
    }
  });

  it('does not join direct durable syncs with different admission priorities', async () => {
    let fetchCalls = 0;
    const agent = await createAgentWithSend(async () => new Uint8Array(0));
    stubLifecycleFetch(agent, async ({ phase }) => {
      fetchCalls++;
      return emptySyncPage(phase);
    });
    (agent as any).processDurableBatchInWorker = async () => ({
      verifiedData: [],
      verifiedMeta: [],
      totalFetchedDataQuads: 0,
      totalFetchedMetaQuads: 0,
      rejectedKcs: 0,
      emptyResponses: 1,
      metaOnlyResponses: 0,
      dataRejectedMissingMeta: 0,
    });

    try {
      const background = (agent as any).syncFromPeerDetailed(
        PEER_A,
        ['coalesced-cg'],
        undefined,
        undefined,
        undefined,
        { priority: 0 },
      );
      const foreground = (agent as any).syncFromPeerDetailed(
        PEER_A,
        ['coalesced-cg'],
        undefined,
        undefined,
        undefined,
        { priority: FOREGROUND_CATCHUP_SYNC_PRIORITY },
      );

      const [backgroundResult, foregroundResult] = await Promise.all([background, foreground]);
      expect(backgroundResult).not.toBe(foregroundResult);
      expect(fetchCalls).toBe(4);
    } finally {
      await agent.stop().catch(() => {});
    }
  });

  it('does not single-flight exact VM syncs with different asset batches', async () => {
    let fetchCalls = 0;
    const exactRecoveryDeadlineHeadroom: number[] = [];
    const agent = await createAgentWithSend(async () => new Uint8Array(0));
    stubLifecycleFetch(agent, async ({ phase, deadline }) => {
      fetchCalls++;
      exactRecoveryDeadlineHeadroom.push(deadline - Date.now());
      return emptySyncPage(phase);
    });
    (agent as any).processDurableBatchInWorker = async () => ({
      verifiedData: [],
      verifiedMeta: [],
      totalFetchedDataQuads: 0,
      totalFetchedMetaQuads: 0,
      rejectedKcs: 0,
      emptyResponses: 1,
      metaOnlyResponses: 0,
      dataRejectedMissingMeta: 0,
    });

    try {
      // Different exact batches: two separate runs (2 phases each).
      const first = (agent as any).syncExactKnowledgeAssetsFromPeer(
        PEER_A,
        'coalesced-cg',
        exactSelection(EXACT_UAL_7),
      );
      const second = (agent as any).syncExactKnowledgeAssetsFromPeer(
        PEER_A,
        'coalesced-cg',
        exactSelection(EXACT_UAL_8),
      );
      const [firstResult, secondResult] = await Promise.all([first, second]);
      expect(firstResult).not.toBe(secondResult);
      expect(fetchCalls).toBe(4);

      // The identical exact batch single-flights onto one run.
      fetchCalls = 0;
      const third = (agent as any).syncExactKnowledgeAssetsFromPeer(
        PEER_A,
        'coalesced-cg',
        exactSelection(EXACT_UAL_7),
      );
      const fourth = (agent as any).syncExactKnowledgeAssetsFromPeer(
        PEER_A,
        'coalesced-cg',
        exactSelection(EXACT_UAL_7),
      );
      const [thirdResult, fourthResult] = await Promise.all([third, fourth]);
      expect(thirdResult).toBe(fourthResult);
      expect(fetchCalls).toBe(2);
      expect(exactRecoveryDeadlineHeadroom).toHaveLength(6);
      expect(exactRecoveryDeadlineHeadroom.every(
        (remainingMs) => remainingMs > 599_000 && remainingMs <= 600_000,
      )).toBe(true);
    } finally {
      await agent.stop().catch(() => {});
    }
  });

  it('shares one physical exact outcome across public and detailed joiners', async () => {
    const firstMetaFetch = deferred<SyncPageResult>();
    let fetchCalls = 0;
    const agent = await createAgentWithSend(async () => new Uint8Array(0));
    stubLifecycleFetch(agent, async ({ phase }) => {
      fetchCalls++;
      if (fetchCalls === 1) return firstMetaFetch.promise;
      return emptySyncPage(phase);
    });
    (agent as any).processDurableBatchInWorker = async () => ({
      verifiedData: [],
      verifiedMeta: [],
      consumedUnpersistedMetaTriples: 0,
      totalFetchedDataQuads: 0,
      totalFetchedMetaQuads: 0,
      rejectedKcs: 0,
      emptyResponses: 1,
      metaOnlyResponses: 0,
      verifiedPrivateOnlyResponses: 0,
      dataRejectedMissingMeta: 0,
    });

    try {
      const publicResult = (agent as any).syncExactKnowledgeAssetsFromPeer(
        PEER_A,
        'coalesced-cg',
        exactSelection(EXACT_UAL_7),
      );
      await waitFor(() => fetchCalls === 1);
      const detailedResult = (agent as any).syncExactKnowledgeAssetsFromPeerDetailed(
        PEER_A,
        'coalesced-cg',
        exactSelection(EXACT_UAL_7),
      );
      firstMetaFetch.resolve(emptySyncPage('meta'));

      const [projected, detailed] = await Promise.all([publicResult, detailedResult]);
      expect(fetchCalls).toBe(2);
      expect(projected).toBe(detailed.result);
      expect(projected).not.toHaveProperty('disposition');
      expect(detailed.disposition).toBe('clean-absent');

      fetchCalls = 0;
      const firstDetailed = (agent as any).syncExactKnowledgeAssetsFromPeerDetailed(
        PEER_A,
        'coalesced-cg',
        exactSelection(EXACT_UAL_7),
      );
      const secondDetailed = (agent as any).syncExactKnowledgeAssetsFromPeerDetailed(
        PEER_A,
        'coalesced-cg',
        exactSelection(EXACT_UAL_7),
      );
      const [first, second] = await Promise.all([firstDetailed, secondDetailed]);
      expect(fetchCalls).toBe(2);
      expect(first.result).toBe(second.result);
      expect(first.disposition).toBe('clean-absent');
      expect(second.disposition).toBe('clean-absent');

      fetchCalls = 0;
      const forwardOrder = (agent as any).syncExactKnowledgeAssetsFromPeer(
        PEER_A,
        'coalesced-cg',
        exactSelection(EXACT_UAL_7, EXACT_UAL_8),
      );
      const reverseOrder = (agent as any).syncExactKnowledgeAssetsFromPeerDetailed(
        PEER_A,
        'coalesced-cg',
        exactSelection(EXACT_UAL_8, EXACT_UAL_7),
      );
      const [forward, reverse] = await Promise.all([forwardOrder, reverseOrder]);
      expect(fetchCalls).toBe(2);
      expect(forward).toBe(reverse.result);
      expect(reverse.disposition).toBe('clean-absent');
    } finally {
      await agent.stop().catch(() => {});
    }
  });

  it.each([
    { exactFetchPurpose: 'vm-update-refresh' as const },
    { forceFreshExactSession: true },
  ])('runs a forced-fresh exact fetch after an identical in-flight fetch and forwards freshness to both pages (%j)', async (freshnessOptions) => {
    const firstMetaFetch = deferred<SyncPageResult>();
    const fetchCalls: Array<{ phase: SyncPhase; forceFreshSession?: boolean }> = [];
    const agent = await createAgentWithSend(async () => new Uint8Array(0));
    stubLifecycleFetch(agent, async ({ phase, forceFreshSession }) => {
      fetchCalls.push({ phase, forceFreshSession });
      if (fetchCalls.length === 1) return firstMetaFetch.promise;
      return emptySyncPage(phase);
    });
    (agent as any).processDurableBatchInWorker = async () => ({
      verifiedData: [],
      verifiedMeta: [],
      consumedUnpersistedMetaTriples: 0,
      totalFetchedDataQuads: 0,
      totalFetchedMetaQuads: 0,
      rejectedKcs: 0,
      emptyResponses: 1,
      metaOnlyResponses: 0,
      verifiedPrivateOnlyResponses: 0,
      dataRejectedMissingMeta: 0,
    });

    try {
      const ordinary = (agent as any).syncExactKnowledgeAssetsFromPeerDetailed(
        PEER_A,
        SYSTEM_CONTEXT_GRAPHS.ONTOLOGY,
        exactSelection(EXACT_UAL_7),
      );
      await waitFor(() => fetchCalls.length === 1);
      const forced = (agent as any).syncExactKnowledgeAssetsFromPeerDetailed(
        PEER_A,
        SYSTEM_CONTEXT_GRAPHS.ONTOLOGY,
        exactSelection(EXACT_UAL_7),
        freshnessOptions,
      );
      firstMetaFetch.resolve(emptySyncPage('meta'));

      const [ordinaryResult, forcedResult] = await Promise.all([ordinary, forced]);
      expect(ordinaryResult.result).not.toBe(forcedResult.result);
      expect(fetchCalls).toHaveLength(4);
      expect(fetchCalls.slice(0, 2).map(({ forceFreshSession }) => forceFreshSession))
        .toEqual([false, false]);
      expect(fetchCalls.slice(2)).toEqual([
        { phase: 'meta', forceFreshSession: true },
        { phase: 'data', forceFreshSession: true },
      ]);
    } finally {
      await agent.stop().catch(() => {});
    }
  });

  it.each<{ name: string; expectedFresh: boolean; invoke: (agent: DKGAgent) => Promise<unknown> }>([
    { name: 'detailed legacy true', expectedFresh: true, invoke: agent => agent.syncExactKnowledgeAssetsFromPeerDetailed(
      PEER_A, SYSTEM_CONTEXT_GRAPHS.ONTOLOGY, [EXACT_UAL_7], { forceFreshExactSession: true }) },
    { name: 'detailed legacy false', expectedFresh: false, invoke: agent => agent.syncExactKnowledgeAssetsFromPeerDetailed(
      PEER_A, SYSTEM_CONTEXT_GRAPHS.ONTOLOGY, [EXACT_UAL_7], { forceFreshExactSession: false }) },
    { name: 'detailed modern purpose wins', expectedFresh: true, invoke: agent => agent.syncExactKnowledgeAssetsFromPeerDetailed(
      PEER_A, SYSTEM_CONTEXT_GRAPHS.ONTOLOGY, [EXACT_UAL_7], { exactFetchPurpose: 'vm-update-refresh', forceFreshExactSession: false }) },
    { name: 'durable legacy true', expectedFresh: true, invoke: agent => agent.runLegacyDurableSyncDetailed(
      createOperationContext('sync'), PEER_A, [SYSTEM_CONTEXT_GRAPHS.ONTOLOGY], undefined, undefined, undefined,
      { exactAssetSelection: exactSelection(EXACT_UAL_7), forceFreshExactSession: true }) },
    { name: 'durable legacy false', expectedFresh: false, invoke: agent => agent.runLegacyDurableSyncDetailed(
      createOperationContext('sync'), PEER_A, [SYSTEM_CONTEXT_GRAPHS.ONTOLOGY], undefined, undefined, undefined,
      { exactAssetSelection: exactSelection(EXACT_UAL_7), forceFreshExactSession: false }) },
    { name: 'durable explicit ordinary policy wins', expectedFresh: false, invoke: agent => agent.runLegacyDurableSyncDetailed(
      createOperationContext('sync'), PEER_A, [SYSTEM_CONTEXT_GRAPHS.ONTOLOGY], undefined, undefined, undefined,
      { exactAssetSelection: exactSelection(EXACT_UAL_7), forceFreshExactSession: true,
        exactAssetFetchPolicy: exactAssetFetchSessionPolicy(exactSelection(EXACT_UAL_7)) }) },
    { name: 'durable full graph is unaffected', expectedFresh: false, invoke: agent => agent.runLegacyDurableSyncDetailed(
      createOperationContext('sync'), PEER_A, [SYSTEM_CONTEXT_GRAPHS.ONTOLOGY], undefined, undefined, undefined,
      { forceFreshExactSession: true }) },
    { name: 'challenge keeps its distinct policy', expectedFresh: true, invoke: agent => agent.syncExactKnowledgeAssetsFromPeerDetailed(
      PEER_A, SYSTEM_CONTEXT_GRAPHS.ONTOLOGY, createChallengePinnedExactAssetSelection([{
        assetUal: EXACT_UAL_7, merkleRootHex: '1'.repeat(64), merkleLeafCount: 1n,
      }]), { forceFreshExactSession: true }) },
  ])('preserves public exact freshness compatibility on both phases: $name', async ({ invoke, expectedFresh }) => {
    const fetchCalls: Array<{ phase: SyncPhase; forceFreshSession?: boolean }> = [];
    const agent = await createAgentWithSend(async () => new Uint8Array(0));
    stubLifecycleFetch(agent, async ({ phase, forceFreshSession }) => {
      fetchCalls.push({ phase, forceFreshSession });
      return emptySyncPage(phase);
    });
    (agent as any).processDurableBatchInWorker = async () => ({
      verifiedData: [], verifiedMeta: [], consumedUnpersistedMetaTriples: 0,
      totalFetchedDataQuads: 0, totalFetchedMetaQuads: 0, rejectedKcs: 0,
      emptyResponses: 1, metaOnlyResponses: 0, verifiedPrivateOnlyResponses: 0,
      dataRejectedMissingMeta: 0,
    });
    try {
      await invoke(agent);
      expect(fetchCalls).toEqual([
        { phase: 'meta', forceFreshSession: expectedFresh },
        { phase: 'data', forceFreshSession: expectedFresh },
      ]);
    } finally {
      await agent.stop().catch(() => {});
    }
  });

  it.each([
    { name: 'result-only', invoke: (agent: DKGAgent, options: Parameters<DKGAgent['runLegacyDurableSyncForContextGraph']>[4]) =>
      agent.runLegacyDurableSyncForContextGraph(createOperationContext('sync'), PEER_A, SYSTEM_CONTEXT_GRAPHS.ONTOLOGY, 1, options) },
    { name: 'detailed', invoke: (agent: DKGAgent, options: Parameters<DKGAgent['runLegacyDurableSyncForContextGraphDetailed']>[4]) =>
      agent.runLegacyDurableSyncForContextGraphDetailed(createOperationContext('sync'), PEER_A, SYSTEM_CONTEXT_GRAPHS.ONTOLOGY, 1, options) },
  ])('preserves direct per-graph legacy selection and freshness: $name', async ({ invoke }) => {
    const fetchCalls: Array<{ phase: SyncPhase; forceFreshSession?: boolean; assetUals?: string[] }> = [];
    const agent = await createAgentWithSend(async () => new Uint8Array(0));
    stubLifecycleFetch(agent, async ({ phase, forceFreshSession, assetUals }) => {
      fetchCalls.push({ phase, forceFreshSession, assetUals });
      return emptySyncPage(phase);
    });
    (agent as any).processDurableBatchInWorker = async () => ({
      verifiedData: [], verifiedMeta: [], consumedUnpersistedMetaTriples: 0,
      totalFetchedDataQuads: 0, totalFetchedMetaQuads: 0, rejectedKcs: 0,
      emptyResponses: 1, metaOnlyResponses: 0, verifiedPrivateOnlyResponses: 0, dataRejectedMissingMeta: 0,
    });
    const selected = exactSelection(EXACT_UAL_7);
    const explicitSelection = exactSelection(EXACT_UAL_8);
    try {
      for (const [options, expectedFresh, expectedUals] of [
        [{ exactAssetSelection: selected, forceFreshExactSession: true }, true, selected.assetUals],
        [{ exactAssetSelection: selected, forceFreshExactSession: false }, false, selected.assetUals],
        [{ exactAssetSelection: selected, forceFreshExactSession: true,
          exactAssetFetchPolicy: exactAssetFetchSessionPolicy(explicitSelection) }, false, explicitSelection.assetUals],
      ] as const) {
        fetchCalls.length = 0;
        await invoke(agent, options);
        expect(fetchCalls).toEqual([
          { phase: 'meta', forceFreshSession: expectedFresh, assetUals: [...expectedUals] },
          { phase: 'data', forceFreshSession: expectedFresh, assetUals: [...expectedUals] },
        ]);
      }
    } finally { await agent.stop().catch(() => {}); }
  });

  it.each([
    { name: 'legacy true', options: { forceFreshExactSession: true }, expectedFresh: true },
    { name: 'legacy false', options: { forceFreshExactSession: false }, expectedFresh: false },
    { name: 'modern purpose wins', options: { exactFetchPurpose: 'vm-update-refresh' as const, forceFreshExactSession: false }, expectedFresh: true },
  ])('preserves the public exact-fetch helper freshness on physical pages: $name', async ({ options, expectedFresh }) => {
    const agent = await createAgentWithSend(async () => new Uint8Array(0));
    const host = agent as any;
    const ual = `did:dkg:${host.chain.chainId}/0x0000000000000000000000000000000000000001/7`;
    let fetched = false;
    const fetchCalls: Array<{ phase: SyncPhase; forceFreshSession?: boolean; assetUals?: string[] }> = [];
    Object.assign(host.chain, {
      getKAContextGraphId: async () => 1n,
      readKnowledgeAssetVersionSnapshot: async () => ({ latestRoot: '0x' + '01'.repeat(32), rootCount: 1n,
        latestAuthor: '0x0000000000000000000000000000000000000001',
        latestPublisher: '0x0000000000000000000000000000000000000002', blockNumber: 100 }),
    });
    Object.assign(host, {
      requireLocalCgMatchesOnChainSlot: async () => true,
      ensurePeerConnected: async () => {}, waitForSyncProtocol: async () => true,
      ensurePeerAdmittedForRecovery: async () => true,
      node: { libp2p: { getConnections: () => [{ remotePeer: { toString: () => PEER_A } }] } },
      getOrCreateFinalizationHandler: () => ({ handleExactChainReconciledKC: async () => fetched ? 'already-confirmed' : 'no-swm' }),
      processDurableBatchInWorker: async () => ({ verifiedData: [], verifiedMeta: [], consumedUnpersistedMetaTriples: 0,
        totalFetchedDataQuads: 0, totalFetchedMetaQuads: 0, rejectedKcs: 0,
        emptyResponses: 1, metaOnlyResponses: 0, verifiedPrivateOnlyResponses: 0, dataRejectedMissingMeta: 0 }),
    });
    stubLifecycleFetch(agent, async ({ phase, forceFreshSession, assetUals }) => {
      fetchCalls.push({ phase, forceFreshSession, assetUals });
      if (phase === 'data') fetched = true;
      return emptySyncPage(phase);
    });
    try {
      const outcome = await agent.runExactAssetFetchForContextGraph(SYSTEM_CONTEXT_GRAPHS.ONTOLOGY, [ual], {
        isCurrent: () => true, peerIds: [PEER_A], ...options,
      });
      expect(outcome.status).toBe('complete');
      expect(fetchCalls).toEqual([
        { phase: 'meta', forceFreshSession: expectedFresh, assetUals: [ual] },
        { phase: 'data', forceFreshSession: expectedFresh, assetUals: [ual] },
      ]);
    } finally { await agent.stop().catch(() => {}); }
  });

  it('refuses an untyped modern refresh purpose with challenge pins before physical work', async () => {
    const agent = await createAgentWithSend(async () => new Uint8Array(0));
    const fetch = vi.fn(async ({ phase }: { phase: SyncPhase }) => emptySyncPage(phase));
    stubLifecycleFetch(agent, fetch);
    const onWorkStarted = vi.fn();
    const selection = createChallengePinnedExactAssetSelection([{
      assetUal: EXACT_UAL_7, merkleRootHex: '1'.repeat(64), merkleLeafCount: 1n,
    }]);
    try {
      await expect(Reflect.apply(agent.syncExactKnowledgeAssetsFromPeerDetailed, agent, [
        PEER_A, SYSTEM_CONTEXT_GRAPHS.ONTOLOGY, selection,
        { exactFetchPurpose: 'vm-update-refresh', forceFreshExactSession: true, onWorkStarted },
      ])).rejects.toThrow('VM update refresh requires a UAL-only exact selection');
      expect(fetch).not.toHaveBeenCalled();
      expect(onWorkStarted).not.toHaveBeenCalled();
    } finally {
      await agent.stop().catch(() => {});
    }
  });

  it('never coalesces challenge-pinned fetches whose commitments differ', async () => {
    const firstMetaFetch = deferred<SyncPageResult>();
    const requesterScopes: Array<SyncCheckpointScope | undefined> = [];
    let fetchCalls = 0;
    const agent = await createAgentWithSend(async () => new Uint8Array(0));
    stubLifecycleFetch(agent, async ({ phase, requesterScope }) => {
      fetchCalls += 1;
      if (phase === 'meta') requesterScopes.push(requesterScope);
      if (fetchCalls === 1) return firstMetaFetch.promise;
      return emptySyncPage(phase);
    });
    (agent as any).processDurableBatchInWorker = async () => ({
      verifiedData: [],
      verifiedMeta: [],
      consumedUnpersistedMetaTriples: 0,
      totalFetchedDataQuads: 0,
      totalFetchedMetaQuads: 0,
      rejectedKcs: 0,
      emptyResponses: 1,
      metaOnlyResponses: 0,
      verifiedPrivateOnlyResponses: 0,
      dataRejectedMissingMeta: 0,
    });
    const pinnedSelection = (rootByte: string) => createChallengePinnedExactAssetSelection([{
      assetUal: EXACT_UAL_7,
      merkleRootHex: rootByte.repeat(64),
      merkleLeafCount: 1n,
    }]);

    try {
      const first = (agent as any).syncExactKnowledgeAssetsFromPeerDetailed(
        PEER_A,
        'challenge-isolated-cg',
        pinnedSelection('1'),
      );
      await waitFor(() => fetchCalls === 1);
      const second = (agent as any).syncExactKnowledgeAssetsFromPeerDetailed(
        PEER_A,
        'challenge-isolated-cg',
        pinnedSelection('2'),
      );
      firstMetaFetch.resolve(emptySyncPage('meta'));

      const [firstResult, secondResult] = await Promise.all([first, second]);
      expect(fetchCalls).toBe(4);
      expect(firstResult.result).not.toBe(secondResult.result);
      expect(requesterScopes).toHaveLength(2);
      expect(requesterScopes[0]).not.toBe(requesterScopes[1]);
      expect(requesterScopes.every((scope) => scope?.startsWith('challenge-exact:')))
        .toBe(true);
    } finally {
      await agent.stop().catch(() => {});
    }
  });

  it('serializes different-budget durable syncs for the same peer and Context Graph', async () => {
    const firstMetaFetch = deferred<SyncPageResult>();
    let fetchCalls = 0;
    const agent = await createAgentWithSend(
      async () => new Uint8Array(0),
      { syncGlobalMaxInflight: 2, syncGlobalQueueLimit: 2 },
    );
    stubLifecycleFetch(agent, async ({ phase }) => {
      fetchCalls++;
      if (fetchCalls === 1) return firstMetaFetch.promise;
      return emptySyncPage(phase);
    });
    (agent as any).processDurableBatchInWorker = async () => ({
      verifiedData: [],
      verifiedMeta: [],
      totalFetchedDataQuads: 0,
      totalFetchedMetaQuads: 0,
      rejectedKcs: 0,
      emptyResponses: 1,
      metaOnlyResponses: 0,
      dataRejectedMissingMeta: 0,
    });

    try {
      const automatic = (agent as any).syncFromPeerDetailed(
        PEER_A,
        ['coalesced-cg'],
        undefined,
        undefined,
        undefined,
        { totalTimeoutMs: 120_000 },
      );
      const recovery = (agent as any).syncFromPeerDetailed(
        PEER_A,
        ['coalesced-cg'],
        undefined,
        undefined,
        undefined,
        { totalTimeoutMs: 299_000 },
      );
      await waitFor(() => fetchCalls === 1);
      // Different budgets remain separate operations, but the second physical
      // stream must wait outside admission instead of racing/superseding the
      // first session or occupying a second scarce slow-lane slot.
      expect(fetchCalls).toBe(1);
      expect(getSyncBackpressureSnapshot()).toMatchObject({ inflight: 1, queued: 0 });

      firstMetaFetch.resolve(emptySyncPage('meta'));
      const [automaticResult, recoveryResult] = await Promise.all([automatic, recovery]);
      expect(automaticResult).not.toBe(recoveryResult);
      expect(fetchCalls).toBe(4);
    } finally {
      await agent.stop().catch(() => {});
    }
  });

  it('does not join direct durable syncs with callback side effects', async () => {
    let fetchCalls = 0;
    const agent = await createAgentWithSend(async () => new Uint8Array(0));
    stubLifecycleFetch(agent, async ({ phase }) => {
      fetchCalls++;
      return emptySyncPage(phase);
    });
    (agent as any).processDurableBatchInWorker = async () => ({
      verifiedData: [],
      verifiedMeta: [],
      totalFetchedDataQuads: 0,
      totalFetchedMetaQuads: 0,
      rejectedKcs: 0,
      emptyResponses: 1,
      metaOnlyResponses: 0,
      dataRejectedMissingMeta: 0,
    });

    try {
      await Promise.all([
        (agent as any).syncFromPeerDetailed(PEER_A, ['coalesced-cg'], () => undefined),
        (agent as any).syncFromPeerDetailed(PEER_A, ['coalesced-cg'], () => undefined),
      ]);
      expect(fetchCalls).toBe(4);
    } finally {
      await agent.stop().catch(() => {});
    }
  });

  it('joins concurrent direct shared-memory syncs and clears the entry after settle', async () => {
    const firstMetaFetch = deferred<SyncPageResult>();
    let fetchCalls = 0;
    const agent = await createAgentWithSend(
      async () => new Uint8Array(0),
      { syncGlobalMaxInflight: 1, syncGlobalQueueLimit: 0 },
    );
    const sharedMemorySyncPlan = {
      targets: [{ contextGraphId: 'coalesced-cg', lane: 'selected-public' }],
    };
    (agent as any).listSubGraphs = async () => [];
    stubLifecycleFetch(agent, async ({ phase }) => {
      fetchCalls++;
      if (fetchCalls === 1) return firstMetaFetch.promise;
      return emptySyncPage(phase);
    });
    (agent as any).getOrCreateSyncVerifyWorker = () => ({
      processSharedMemoryBatch: async () => ({
        verifiedData: [],
        verifiedMeta: [],
        totalFetchedDataQuads: 0,
        totalFetchedMetaQuads: 0,
        droppedDataTriples: 0,
        emptyResponses: 1,
        entityCreators: [],
      }),
    });

    try {
      const first = (agent as any).syncSharedMemoryFromPeerDetailed(PEER_A, ['coalesced-cg'], { sharedMemorySyncPlan });
      const second = (agent as any).syncSharedMemoryFromPeerDetailed(PEER_A, ['coalesced-cg'], { sharedMemorySyncPlan });
      await waitFor(() => fetchCalls === 1);
      expect(fetchCalls).toBe(1);

      firstMetaFetch.resolve(emptySyncPage('meta'));
      const [firstResult, secondResult] = await Promise.all([first, second]);
      expect(firstResult).toBe(secondResult);
      expect(fetchCalls).toBe(2);

      const third = (agent as any).syncSharedMemoryFromPeerDetailed(PEER_A, ['coalesced-cg'], { sharedMemorySyncPlan });
      await expect(third).resolves.toMatchObject({ failedPeers: 0 });
      expect(fetchCalls).toBe(4);
    } finally {
      await agent.stop().catch(() => {});
    }
  });

  it('runs a fresh shared-memory sync after the one already running, not inside it', async () => {
    // A change notice asks for the peer's state at the call (#1611): the
    // running sync may have read the peer's metadata before the change.
    const firstMetaFetch = deferred<SyncPageResult>();
    const fetches: string[] = [];
    const agent = await createAgentWithSend(
      async () => new Uint8Array(0),
      { syncGlobalMaxInflight: 1, syncGlobalQueueLimit: 0 },
    );
    const sharedMemorySyncPlan = {
      targets: [{ contextGraphId: 'coalesced-cg', lane: 'selected-public' }],
    };
    (agent as any).listSubGraphs = async () => [];
    stubLifecycleFetch(agent, async ({ phase }) => {
      fetches.push(phase);
      if (fetches.length === 1) return firstMetaFetch.promise;
      return emptySyncPage(phase);
    });
    (agent as any).getOrCreateSyncVerifyWorker = () => ({
      processSharedMemoryBatch: async () => ({
        verifiedData: [],
        verifiedMeta: [],
        totalFetchedDataQuads: 0,
        totalFetchedMetaQuads: 0,
        droppedDataTriples: 0,
        emptyResponses: 1,
        entityCreators: [],
      }),
    });

    try {
      const running = (agent as any).syncSharedMemoryFromPeerDetailed(PEER_A, ['coalesced-cg'], { sharedMemorySyncPlan });
      const fresh = (agent as any).syncSharedMemoryFromPeerDetailed(
        PEER_A,
        ['coalesced-cg'],
        { sharedMemorySyncPlan, freshSnapshot: true },
      );
      const joined = (agent as any).syncSharedMemoryFromPeerDetailed(PEER_A, ['coalesced-cg'], { sharedMemorySyncPlan });
      await waitFor(() => fetches.length === 1);
      expect(fetches).toEqual(['meta']);

      firstMetaFetch.resolve(emptySyncPage('meta'));
      const [runningResult, freshResult, joinedResult] = await Promise.all([running, fresh, joined]);
      expect(joinedResult).toBe(runningResult);
      expect(freshResult).not.toBe(runningResult);
      expect(freshResult).toMatchObject({ failedPeers: 0 });
      // The fresh sync's own metadata and data fetches, after the running sync's.
      expect(fetches).toEqual(['meta', 'data', 'meta', 'data']);
    } finally {
      await agent.stop().catch(() => {});
    }
  });

  it('leaves the only general slot to a transfer while a reserved-slot-only shared-memory sync runs (#3251)', async () => {
    // The Edge safety-net pull asks for the reserved slot only: on a node with
    // one sync slot and no queue, the large transfers keep that slot.
    const agent = await createAgentWithSend(
      async () => new Uint8Array(0),
      { syncGlobalMaxInflight: 1, syncGlobalQueueLimit: 0 },
    );
    const sharedMemorySyncPlan = {
      targets: [{ contextGraphId: 'in-use-cg', lane: 'selected-public' }],
    };
    let metaFetch = deferred<SyncPageResult>();
    (agent as any).listSubGraphs = async () => [];
    (agent as any).getOrCreateSyncVerifyWorker = () => ({
      processSharedMemoryBatch: async () => ({
        verifiedData: [],
        verifiedMeta: [],
        totalFetchedDataQuads: 0,
        totalFetchedMetaQuads: 0,
        droppedDataTriples: 0,
        emptyResponses: 1,
        entityCreators: [],
      }),
    });
    const transfer = () => withGlobalSyncBackpressure(
      {
        policy: resolveSyncGlobalBackpressure((agent as any).config),
        ctx: createOperationContext('sync'),
        label: 'durable:large-cg:peer',
        lane: 'durable',
        source: 'vm-recovery',
      },
      async () => 'transferred',
    );
    const pullWhileTransferring = async (options: Record<string, unknown>) => {
      metaFetch = deferred<SyncPageResult>();
      let metaRequested!: () => void;
      const requested = new Promise<void>((resolve) => { metaRequested = resolve; });
      stubLifecycleFetch(agent, async ({ phase }) => {
        if (phase !== 'meta') return emptySyncPage(phase);
        metaRequested();
        return metaFetch.promise;
      });
      const pull = (agent as any).syncSharedMemoryFromPeerDetailed(
        PEER_A,
        ['in-use-cg'],
        { sharedMemorySyncPlan, source: 'reconcile', ...options },
      );
      await requested;
      const outcome = await transfer().catch((error: SyncBackpressureBusyError) => error.reason);
      metaFetch.resolve(emptySyncPage('meta'));
      await expect(pull).resolves.toMatchObject({ failedPeers: 0 });
      return outcome;
    };

    try {
      // An ordinary pull takes the free general slot first.
      expect(await pullWhileTransferring({})).toBe('queue_full');
      expect(await pullWhileTransferring({ reservedSlotOnly: true })).toBe('transferred');
    } finally {
      metaFetch.resolve(emptySyncPage('meta'));
      await agent.stop().catch(() => {});
    }
  });

  it('does not let a supplied plan bypass an RFC-64 complete-provider fence', async () => {
    let fetchCalls = 0;
    const selectedContextGraphId = 'selected-cg';
    const completeProvider = '12D3KooWCompleteSwmProvider';
    const agent = await createAgentWithSend(async () => new Uint8Array(0));
    const sharedMemorySyncPlan = {
      targets: [{ contextGraphId: selectedContextGraphId, lane: 'selected-public' }],
    };
    (agent as any).resolveRfc64CompleteSwmProviderPeerIdsV1 = () => [completeProvider];
    stubLifecycleFetch(agent, async ({ phase }) => {
      fetchCalls++;
      return emptySyncPage(phase);
    });

    try {
      await expect((agent as any).syncSharedMemoryFromPeerDetailed(
        PEER_A,
        [selectedContextGraphId],
        { sharedMemorySyncPlan },
      )).resolves.toMatchObject({ failedPeers: 0 });
      expect(fetchCalls).toBe(0);
    } finally {
      await agent.stop().catch(() => {});
    }
  });

  it('does not join direct shared-memory syncs with different admission priorities', async () => {
    let fetchCalls = 0;
    const agent = await createAgentWithSend(async () => new Uint8Array(0));
    const sharedMemorySyncPlan = {
      targets: [{ contextGraphId: 'coalesced-cg', lane: 'selected-public' }],
    };
    (agent as any).listSubGraphs = async () => [];
    stubLifecycleFetch(agent, async ({ phase }) => {
      fetchCalls++;
      return emptySyncPage(phase);
    });
    (agent as any).getOrCreateSyncVerifyWorker = () => ({
      processSharedMemoryBatch: async () => ({
        verifiedData: [],
        verifiedMeta: [],
        totalFetchedDataQuads: 0,
        totalFetchedMetaQuads: 0,
        droppedDataTriples: 0,
        emptyResponses: 1,
        entityCreators: [],
      }),
    });

    try {
      const background = (agent as any).syncSharedMemoryFromPeerDetailed(
        PEER_A,
        ['coalesced-cg'],
        { sharedMemorySyncPlan, priority: 0 },
      );
      const foreground = (agent as any).syncSharedMemoryFromPeerDetailed(
        PEER_A,
        ['coalesced-cg'],
        { sharedMemorySyncPlan, priority: FOREGROUND_CATCHUP_SYNC_PRIORITY },
      );

      const [backgroundResult, foregroundResult] = await Promise.all([background, foreground]);
      expect(backgroundResult).not.toBe(foregroundResult);
      expect(fetchCalls).toBe(4);
    } finally {
      await agent.stop().catch(() => {});
    }
  });

  it.each([
    {
      name: 'private-only',
      targets: [{ contextGraphId: 'private-cg', lane: 'ordinary-private' as const }],
      expectedAdmissionLanes: ['swm-recovery:'],
    },
    {
      name: 'mixed public/private',
      targets: [
        { contextGraphId: 'public-cg', lane: 'selected-public' as const },
        { contextGraphId: 'private-cg', lane: 'ordinary-private' as const },
      ],
      expectedAdmissionLanes: ['shared-memory:', 'swm-recovery:'],
      syncContextGraphPriorities: { 'private-cg': 100, 'public-cg': -10 },
    },
  ])('uses per-CG global admission for $name shared-memory aggregation', async ({
    targets,
    expectedAdmissionLanes,
    syncContextGraphPriorities,
  }) => {
    const contextGraphIds = targets.map(({ contextGraphId }) => contextGraphId);
    const agent = await createAgentWithSend(
      async () => new Uint8Array(0),
      { syncGlobalMaxInflight: 1, syncGlobalQueueLimit: 0, syncContextGraphPriorities },
    );
    const backpressureLogs: string[] = [];
    (agent as any).log.info = (_ctx: unknown, message: string) => {
      if (message.startsWith('Sync backpressure ')) backpressureLogs.push(message);
    };
    (agent as any).listSubGraphs = async () => [];
    stubLifecycleFetch(agent, async ({ phase }) => emptySyncPage(phase));
    (agent as any).getOrCreateSyncVerifyWorker = () => ({
      processSharedMemoryBatch: async () => ({
        verifiedData: [],
        verifiedMeta: [],
        totalFetchedDataQuads: 0,
        totalFetchedMetaQuads: 0,
        droppedDataTriples: 0,
        emptyResponses: 1,
        entityCreators: [],
      }),
    });

    try {
      await expect((agent as any).syncSharedMemoryFromPeerDetailed(
        PEER_A,
        contextGraphIds,
        {
          sharedMemorySyncPlan: { targets },
        },
      )).resolves.toMatchObject({ failedPeers: 0 });
      const runningAdmissions = backpressureLogs.filter((message) => (
        message.startsWith('Sync backpressure running ')
      ));
      expect(runningAdmissions).toHaveLength(expectedAdmissionLanes.length);
      for (const expectedLane of expectedAdmissionLanes) {
        expect(runningAdmissions.some((message) => message.includes(`running ${expectedLane}`))).toBe(true);
      }
      expect(runningAdmissions.map((message) => (
        expectedAdmissionLanes.find((lane) => message.includes(`running ${lane}`))
      ))).toEqual(syncContextGraphPriorities
        ? ['swm-recovery:', 'shared-memory:']
        : expectedAdmissionLanes);
    } finally {
      await agent.stop().catch(() => {});
    }
  });

  it('keeps standalone shared-memory recovery behind global admission', async () => {
    const agent = await createAgentWithSend(
      async () => new Uint8Array(0),
      { syncGlobalMaxInflight: 1, syncGlobalQueueLimit: 0 },
    );
    const policy = resolveSyncGlobalBackpressure((agent as any).config);
    const occupied = deferred<void>();
    const holder = withGlobalSyncBackpressure(
      { policy, ctx: createOperationContext('sync'), label: 'occupied-slot' },
      () => occupied.promise,
    );
    // #3251: shared-memory work has one reserved slot of its own; hold it too.
    const occupiedReserve = deferred<void>();
    const reserveHolder = withGlobalSyncBackpressure(
      {
        policy,
        ctx: createOperationContext('sync'),
        label: 'occupied-reserved-slot',
        lane: 'swm_recovery',
      },
      () => occupiedReserve.promise,
    );
    await flushMicrotasks();

    try {
      let settled = false;
      const recovery = agent.recoverContextGraphSwmFromPeer(PEER_A, 'private-cg')
        .finally(() => { settled = true; });
      await new Promise((resolve) => setTimeout(resolve, 20));
      // It waits for a slot instead of running beside the two held ones.
      expect(settled).toBe(false);
      occupiedReserve.resolve();
      await reserveHolder;
      await expect(recovery).resolves.toMatchObject({ completed: true });
    } finally {
      occupied.resolve();
      occupiedReserve.resolve();
      await Promise.allSettled([holder, reserveHolder]);
      await agent.stop().catch(() => {});
    }
  });

  it('refuses standalone shared-memory recovery at once with the reserve turned off', async () => {
    process.env.DKG_SYNC_SHARED_MEMORY_RESERVED_INFLIGHT = '0';
    const agent = await createAgentWithSend(
      async () => new Uint8Array(0),
      { syncGlobalMaxInflight: 1, syncGlobalQueueLimit: 0 },
    );
    const occupied = deferred<void>();
    const holder = withGlobalSyncBackpressure(
      {
        policy: resolveSyncGlobalBackpressure((agent as any).config),
        ctx: createOperationContext('sync'),
        label: 'occupied-slot',
      },
      () => occupied.promise,
    );
    await flushMicrotasks();

    try {
      await expect(
        agent.recoverContextGraphSwmFromPeer(PEER_A, 'private-cg'),
      ).rejects.toThrow(SyncBackpressureBusyError);
    } finally {
      delete process.env.DKG_SYNC_SHARED_MEMORY_RESERVED_INFLIGHT;
      occupied.resolve();
      await holder;
      await agent.stop().catch(() => {});
    }
  });

  it('joins concurrent catch-up rounds for the same context graph and mode', async () => {
    let durableResponse = deferred<ReturnType<typeof cleanDurableSyncResult>>();
    let durableSyncs = 0;
    const agent = await createAgentWithSend(async () => new Uint8Array(0));
    const remotePeer = { toString: () => PEER_A };

    try {
      await agent.start();
      (agent as any).isPrivateContextGraph = async () => false;
      (agent as any).resolvePreferredSyncPeerId = async () => undefined;
      (agent as any).primeCatchupConnections = async () => undefined;
      // The peer is admitted throughout, so no identity probe fails and opens a backoff window.
      (agent as any).networkAdmissionCoordinator.ensureAdmitted = async () => true;
      (agent as any).ensurePeerConnected = async () => undefined;
      (agent as any).ensurePeerAdmittedForRecovery = async () => true;
      (agent as any).waitForSyncProtocol = async () => true;
      (agent as any).refreshMetaSyncedFlags = async () => undefined;
      (agent.node.libp2p as any).getConnections = () => [{ remotePeer }];
      (agent.node.libp2p.peerStore as any).get = async () => ({ protocols: [PROTOCOL_SYNC] });
      stubDurableSync(agent, async () => {
        durableSyncs++;
        return durableResponse.promise;
      });

      const first = agent.syncContextGraphFromConnectedPeers('coalesced-cg');
      const second = agent.syncContextGraphFromConnectedPeers('coalesced-cg');
      await waitFor(() => durableSyncs === 1);

      expect(durableSyncs).toBe(1);
      durableResponse.resolve(cleanDurableSyncResult());
      const [firstResult, secondResult] = await Promise.all([first, second]);
      expect(firstResult).toBe(secondResult);
      expect(firstResult.peersTried).toBe(1);

      durableResponse = deferred<ReturnType<typeof cleanDurableSyncResult>>();
      const third = agent.syncContextGraphFromConnectedPeers('coalesced-cg');
      await waitFor(() => durableSyncs === 2);
      expect(durableSyncs).toBe(2);
      durableResponse.resolve(cleanDurableSyncResult());
      await expect(third).resolves.toMatchObject({ peersTried: 1 });
    } finally {
      await agent.stop().catch(() => {});
    }
  });

  it('retries foreground durable admission before starting SWM in the agent path', async () => {
    const agent = await createAgentWithSend(async () => new Uint8Array(0));
    const remotePeer = { toString: () => PEER_A };
    const order: string[] = [];
    const priorities: Array<number | undefined> = [];
    const sources: Array<string | undefined> = [];
    let durableCalls = 0;
    let sharedCalls = 0;

    try {
      await agent.start();
      (agent as any).waitForSyncProtocol = async () => true;
      (agent as any).refreshMetaSyncedFlags = async () => undefined;
      stubDurableSync(agent, async (
        _peerId: string,
        _contextGraphIds: string[],
        _onPhase: unknown,
        _onAccessDenied: unknown,
        _sinceBatchIdFor: unknown,
        options: { priority?: number; source?: string } | undefined,
      ) => {
        durableCalls += 1;
        priorities.push(options?.priority);
        sources.push(options?.source);
        order.push(`durable-${durableCalls}`);
        return durableCalls === 1
          ? {
              ...cleanDurableSyncResult(),
              completedPhases: 0,
              deferredBackpressure: 1,
            }
          : cleanDurableSyncResult();
      });
      (agent as any).syncSharedMemoryFromPeerDetailed = async (
        _peerId: string,
        _contextGraphIds: string[],
        options: { priority?: number; source?: string } | undefined,
      ) => {
        sharedCalls += 1;
        priorities.push(options?.priority);
        sources.push(options?.source);
        order.push(`shared-${sharedCalls}`);
        return sharedCalls === 1
          ? { ...cleanSharedMemorySyncResult(), deferredBackpressure: 1 }
          : cleanSharedMemorySyncResult();
      };

      const result = await (agent as any).runCatchupOverPeers(
        'coalesced-cg',
        true,
        [remotePeer],
        { mode: 'foreground' },
      );

      expect(result.deferredBackpressure).toBe(0);
      expect(result.diagnostics.attemptTotals?.durable.deferredBackpressure).toBe(1);
      expect(result.diagnostics.attemptTotals?.sharedMemory.deferredBackpressure).toBe(1);
      expect(order).toEqual(['durable-1', 'durable-2', 'shared-1', 'shared-2']);
      expect(priorities).toEqual([
        FOREGROUND_CATCHUP_SYNC_PRIORITY,
        FOREGROUND_CATCHUP_SYNC_PRIORITY,
        FOREGROUND_CATCHUP_SYNC_PRIORITY,
        FOREGROUND_CATCHUP_SYNC_PRIORITY,
      ]);
      // The admission ORIGIN travels with the priority on the in-agent runner
      // too: dropping it here while keeping the priority would silently report
      // inline foreground catch-up as `durable:unspecified` in node-wide
      // scheduler diagnostics (issue #2006).
      expect(sources).toEqual([
        'catchup-foreground',
        'catchup-foreground',
        'catchup-foreground',
        'catchup-foreground',
      ]);
    } finally {
      await agent.stop().catch(() => {});
    }
  });

  it.each([false, true, 'empty'] as const)('keeps clean retries and counts both planes (coordinated=%s)', async (coordinated) => {
    const agent = await createAgentWithSend(async () => new Uint8Array(0));
    const remotePeer = { toString: () => PEER_A };
    let sharedCalls = 0;

    try {
      await agent.start();
      (agent as any).waitForSyncProtocol = async () => true;
      (agent as any).refreshMetaSyncedFlags = async () => undefined;
      const durable = { ...cleanDurableSyncResult(), insertedTriples: 10, insertedDataTriples: 10 };
      (agent as any).syncFromPeerDetailed = async () => durable;
      if (coordinated) {
        (agent as any).config.syncContextGraphs = ['coalesced-cg'];
        (agent as any).syncDurableRecoveryContextGraph = async () => coordinated === 'empty' ? {
          outcome: 'no-progress', result: { ...durable, complete: false, recoveryAttempts: { attempts: 0 } },
          slices: 0, peerResults: [], safeOffset: 0,
        } : ({
          outcome: 'progress', result: durable, peerResults: [{ peerId: PEER_A, result: durable }],
          slices: 1, peerId: PEER_A, safeOffset: 0,
        });
      }
      (agent as any).syncSharedMemoryFromPeerDetailed = async () => {
        sharedCalls += 1;
        return sharedCalls === 1
          ? {
              ...cleanSharedMemorySyncResult(),
              bytesReceived: 10,
              failedPhases: 1,
              deferredBackpressure: 1,
            }
          : { ...cleanSharedMemorySyncResult(), bytesReceived: 10 };
      };

      const result = await (agent as any).runCatchupOverPeers(
        'coalesced-cg',
        true,
        [remotePeer],
        { mode: 'foreground' },
      );

      expect(sharedCalls).toBe(2);
      if (coordinated !== 'empty') expect(result.peersSucceeded).toBe(1);
      expect(result.deferredBackpressure).toBe(0);
      expect(result.diagnostics.attemptTotals).toMatchObject({
        durable: coordinated === 'empty' ? { attempts: 0 } : { attempts: 1, insertedDataTriples: 10 },
        sharedMemory: { attempts: 2, bytesReceived: 20, completedPhases: 2, failedPhases: 1, deferredBackpressure: 1 },
      });
    } finally {
      await agent.stop().catch(() => {});
    }
  });

  it('does not promote catch-up readiness when durable integrity verification rejects a KA', async () => {
    const agent = await createAgentWithSend(async () => new Uint8Array(0));
    const remotePeer = { toString: () => PEER_A };

    try {
      await agent.start();
      agent.subscribeToContextGraph('coalesced-cg');
      (agent as any).isPrivateContextGraph = async () => false;
      (agent as any).resolvePreferredSyncPeerId = async () => undefined;
      (agent as any).primeCatchupConnections = async () => undefined;
      (agent as any).ensurePeerAdmittedForRecovery = async () => true;
      (agent as any).waitForSyncProtocol = async () => true;
      (agent as any).refreshMetaSyncedFlags = async () => undefined;
      (agent.node.libp2p as any).getConnections = () => [{ remotePeer }];
      (agent.node.libp2p.peerStore as any).get = async () => ({ protocols: [PROTOCOL_SYNC] });
      stubDurableSync(agent, async () => ({
        ...cleanDurableSyncResult(),
        insertedTriples: 3,
        insertedDataTriples: 3,
        rejectedKcs: 1,
      }));

      const result = await agent.syncContextGraphFromConnectedPeers('coalesced-cg');

      expect(result.peersResponded).toBe(1);
      expect(result.peersSucceeded).toBe(0);
      expect(result.dataSynced).toBe(3);
      expect(result.diagnostics.durable.rejectedKcs).toBe(1);
      expect(agent.getSubscribedContextGraphs().get('coalesced-cg')?.synced).not.toBe(true);
    } finally {
      await agent.stop().catch(() => {});
    }
  });

  it('promotes subscription readiness from a round whose whole generation was already stored and current', async () => {
    const agent = await createAgentWithSend(async () => new Uint8Array(0));
    const remotePeer = { toString: () => PEER_A };

    try {
      await agent.start();
      agent.subscribeToContextGraph('coalesced-cg');
      (agent as any).isPrivateContextGraph = async () => false;
      (agent as any).resolvePreferredSyncPeerId = async () => undefined;
      (agent as any).primeCatchupConnections = async () => undefined;
      (agent as any).ensurePeerAdmittedForRecovery = async () => true;
      (agent as any).waitForSyncProtocol = async () => true;
      (agent as any).refreshMetaSyncedFlags = async () => undefined;
      (agent.node.libp2p as any).getConnections = () => [{ remotePeer }];
      (agent.node.libp2p.peerStore as any).get = async () => ({ protocols: [PROTOCOL_SYNC] });
      stubDurableSync(agent, async () => heldGenerationRoundResult(agent, 'coalesced-cg', PEER_A));
      const projectSynced = vi.fn();
      agent.eventBus.on(DKGEvent.PROJECT_SYNCED, projectSynced);
      expect(agent.getSubscribedContextGraphs().get('coalesced-cg')?.synced).not.toBe(true);

      const result = await agent.syncContextGraphFromConnectedPeers('coalesced-cg');

      expect(result.dataSynced).toBe(0);
      expect(result.peersSucceeded).toBe(1);
      expect(agent.getSubscribedContextGraphs().get('coalesced-cg')?.synced).toBe(true);
      expect(projectSynced).toHaveBeenCalledWith(expect.objectContaining({
        contextGraphId: 'coalesced-cg',
        dataSynced: 0,
        durableHeldAssets: 2,
      }));
    } finally {
      await agent.stop().catch(() => {});
    }
  });

  it('does not promote subscription readiness from an explicitly incomplete durable result', async () => {
    const agent = await createAgentWithSend(async () => new Uint8Array(0));
    const remotePeer = { toString: () => PEER_A };

    try {
      await agent.start();
      agent.subscribeToContextGraph('coalesced-cg');
      (agent as any).isPrivateContextGraph = async () => false;
      (agent as any).resolvePreferredSyncPeerId = async () => undefined;
      (agent as any).primeCatchupConnections = async () => undefined;
      (agent as any).ensurePeerAdmittedForRecovery = async () => true;
      (agent as any).waitForSyncProtocol = async () => true;
      (agent as any).refreshMetaSyncedFlags = async () => undefined;
      (agent.node.libp2p as any).getConnections = () => [{ remotePeer }];
      (agent.node.libp2p.peerStore as any).get = async () => ({ protocols: [PROTOCOL_SYNC] });
      stubDurableSync(agent, async () => ({
        ...cleanDurableSyncResult(),
        complete: false,
        insertedTriples: 40_000,
        fetchedDataTriples: 40_000,
        insertedDataTriples: 40_000,
        checkpointAdvances: 1,
      }));

      const result = await agent.syncContextGraphFromConnectedPeers('coalesced-cg');

      expect(result.peersResponded).toBe(1);
      expect(result.dataSynced).toBe(40_000);
      expect(agent.getSubscribedContextGraphs().get('coalesced-cg')?.synced).not.toBe(true);
    } finally {
      await agent.stop().catch(() => {});
    }
  });

  it('keeps one graph-owned recovery promise alive across a progressive bounded slice', async () => {
    const agent = await createAgentWithSend(async () => new Uint8Array(0));
    const contextGraphId = 'bounded-recovery-owner';
    const manifestDigest = `sha256:${'a1'.repeat(32)}` as const;
    const firstPrefix = `sha256:${'b2'.repeat(32)}` as const;
    const terminalPrefix = `sha256:${'c3'.repeat(32)}` as const;
    const checkpointKey = getSyncCheckpointKey(
      PEER_A,
      contextGraphId,
      false,
      'data',
    );
    let slices = 0;

    try {
      await agent.start();
      (agent as any).networkAdmissionCoordinator.ensureAdmitted = async () => true;
      (agent as any).ensurePeerConnected = async () => undefined;
      (agent as any).ensurePeerAdmittedForRecovery = async () => true;
      (agent as any).isPrivateContextGraph = async () => false;
      stubDurableSync(agent, async () => {
        slices += 1;
        if (slices === 1) {
          (agent as any).syncCheckpoints.setManifestBoundOffset(
            checkpointKey,
            4,
            manifestDigest,
            Date.now(),
            firstPrefix,
          );
          return {
            ...cleanDurableSyncResult(),
            complete: false,
            completedPhases: 0,
            checkpointAdvances: 1,
            timedOutPhases: 1,
          };
        }
        (agent as any).syncCheckpoints.setManifestBoundOffset(
          checkpointKey,
          8,
          manifestDigest,
          Date.now(),
          terminalPrefix,
          true,
        );
        return { ...cleanDurableSyncResult(), complete: true };
      });

      const result = await agent.syncDurableRecoveryContextGraph(contextGraphId, {
        candidatePeerIds: [PEER_A],
        restrictToCandidatePeerIds: true,
        candidatesAreSyncCapable: true,
      });

      expect(slices).toBe(2);
      expect(result).toMatchObject({
        outcome: 'terminal',
        peerId: PEER_A,
        slices: 2,
        safeOffset: 8,
        manifestDigest,
      });
      expect(result.result).toMatchObject({
        complete: true,
        checkpointAdvances: 1,
      });
    } finally {
      await agent.stop().catch(() => {});
    }
  });

  it('trusts the capability pre-proof only for explicitly supplied candidates', async () => {
    const agent = await createAgentWithSend(async () => new Uint8Array(0));
    const contextGraphId = 'recovery-capability-scope';
    const manifestDigest = `sha256:${'d4'.repeat(32)}` as const;
    const terminalPrefix = `sha256:${'e5'.repeat(32)}` as const;
    const probed: string[] = [];

    try {
      await agent.start();
      (agent as any).networkAdmissionCoordinator.ensureAdmitted = async () => true;
      (agent as any).ensurePeerConnected = async () => undefined;
      (agent as any).ensurePeerAdmittedForRecovery = async () => true;
      (agent as any).primeCatchupConnections = async () => undefined;
      (agent as any).resolvePreferredSyncPeerId = async () => undefined;
      (agent as any).isPrivateContextGraph = async () => false;
      (agent as any).selectCatchupPeers = (peers: Array<{ toString(): string }>) => peers;
      (agent.node.libp2p as any).getConnections = () => [{
        remotePeer: { toString: () => PEER_B },
      }];
      (agent as any).waitForSyncProtocol = async (peer: { toString(): string }) => {
        probed.push(peer.toString());
        return false;
      };
      stubDurableSync(agent, async (peerId: string) => {
        expect(peerId).toBe(PEER_A);
        const key = getSyncCheckpointKey(peerId, contextGraphId, false, 'data');
        (agent as any).syncCheckpoints.setManifestBoundOffset(
          key,
          1,
          manifestDigest,
          Date.now(),
          terminalPrefix,
          true,
        );
        return { ...cleanDurableSyncResult(), complete: true };
      });

      const result = await agent.syncDurableRecoveryContextGraph(contextGraphId, {
        candidatePeerIds: [PEER_A],
        candidatesAreSyncCapable: true,
      });

      expect(probed).toEqual([PEER_B]);
      expect(result).toMatchObject({ outcome: 'terminal', peerId: PEER_A });
    } finally {
      await agent.stop().catch(() => {});
    }
  });

  it('joins durable recovery for one graph across caller-specific catch-up options', async () => {
    const cases: Array<{
      name: string;
      firstOptions?: {
        includeSharedMemory?: boolean;
        maxPeers?: number;
        peerRotationKey?: string;
        mode?: 'background' | 'foreground';
      };
      secondOptions?: {
        includeSharedMemory?: boolean;
        maxPeers?: number;
        peerRotationKey?: string;
        mode?: 'background' | 'foreground';
      };
    }> = [
      { name: 'includeSharedMemory', firstOptions: {}, secondOptions: { includeSharedMemory: true } },
      { name: 'maxPeers', firstOptions: { maxPeers: 1 }, secondOptions: { maxPeers: 2 } },
      { name: 'peerRotationKey', firstOptions: { peerRotationKey: 'a' }, secondOptions: { peerRotationKey: 'b' } },
      { name: 'mode', firstOptions: { mode: 'background' }, secondOptions: { mode: 'foreground' } },
    ];

    for (const testCase of cases) {
      let durableSyncs = 0;
      const agent = await createAgentWithSend(async () => new Uint8Array(0));
      const remotePeer = { toString: () => PEER_A };

      try {
        await agent.start();
        (agent as any).isPrivateContextGraph = async () => false;
        (agent as any).resolvePreferredSyncPeerId = async () => undefined;
        (agent as any).primeCatchupConnections = async () => undefined;
        (agent as any).ensurePeerAdmittedForRecovery = async () => true;
        (agent as any).waitForSyncProtocol = async () => true;
        (agent as any).refreshMetaSyncedFlags = async () => undefined;
        (agent.node.libp2p as any).getConnections = () => [{ remotePeer }];
        (agent.node.libp2p.peerStore as any).get = async () => ({ protocols: [PROTOCOL_SYNC] });
        stubDurableSync(agent, async () => {
          durableSyncs++;
          return cleanDurableSyncResult();
        });
        (agent as any).syncSharedMemoryFromPeerDetailed = async () => cleanSharedMemorySyncResult();

        await Promise.all([
          agent.syncContextGraphFromConnectedPeers('coalesced-cg', testCase.firstOptions),
          agent.syncContextGraphFromConnectedPeers('coalesced-cg', testCase.secondOptions),
        ]);
        expect(durableSyncs, testCase.name).toBe(1);
      } finally {
        await agent.stop().catch(() => {});
      }
    }
  });

  it('keeps clean-peer evidence scoped to overlapping catch-up windows', async () => {
    const agent = await createAgentWithSend(async () => new Uint8Array(0));
    const peerA = { toString: () => PEER_A };
    const peerB = { toString: () => PEER_B };

    try {
      await agent.start();
      (agent as any).isPrivateContextGraph = async () => false;
      (agent as any).resolvePreferredSyncPeerId = async () => undefined;
      (agent as any).primeCatchupConnections = async () => undefined;
      (agent as any).ensurePeerAdmittedForRecovery = async () => true;
      (agent as any).waitForSyncProtocol = async () => true;
      (agent as any).refreshMetaSyncedFlags = async () => undefined;
      (agent.node.libp2p as any).getConnections = () => [
        { remotePeer: peerA },
        { remotePeer: peerB },
      ];
      (agent.node.libp2p.peerStore as any).get = async () => ({ protocols: [PROTOCOL_SYNC] });
      (agent as any).selectCatchupPeerWindow = (
        peers: Array<{ toString(): string }>,
        options: { peerRotationKey?: string },
      ) => options.peerRotationKey === 'window-a' ? [peers[0]] : [peers[1]];
      stubDurableSync(agent, async () => cleanDurableSyncResult());
      (agent as any).syncSharedMemoryFromPeerDetailed = async () =>
        cleanSharedMemorySyncResult();

      const [windowA, windowB] = await Promise.all([
        agent.syncContextGraphFromConnectedPeers('coalesced-cg', {
          includeSharedMemory: true,
          maxPeers: 1,
          peerRotationKey: 'window-a',
        }),
        agent.syncContextGraphFromConnectedPeers('coalesced-cg', {
          includeSharedMemory: true,
          maxPeers: 1,
          peerRotationKey: 'window-b',
        }),
      ]);

      expect(windowA.cleanSharedMemoryPeerIds).toEqual([PEER_A]);
      expect(windowB.cleanSharedMemoryPeerIds).toEqual([PEER_B]);
      expect(Object.isFrozen(windowA.cleanSharedMemoryPeerIds)).toBe(true);
      expect(Object.isFrozen(windowB.cleanSharedMemoryPeerIds)).toBe(true);
    } finally {
      await agent.stop().catch(() => {});
    }
  });

  it('replays completed clean-peer evidence to a late single-flight joiner', async () => {
    const agent = await createAgentWithSend(async () => new Uint8Array(0));
    const remotePeer = { toString: () => PEER_A };
    const refreshEntered = deferred<void>();
    const releaseRefresh = deferred<void>();
    let sharedSyncs = 0;

    try {
      await agent.start();
      (agent as any).isPrivateContextGraph = async () => false;
      (agent as any).resolvePreferredSyncPeerId = async () => undefined;
      (agent as any).primeCatchupConnections = async () => undefined;
      (agent as any).ensurePeerAdmittedForRecovery = async () => true;
      (agent as any).waitForSyncProtocol = async () => true;
      (agent.node.libp2p as any).getConnections = () => [{ remotePeer }];
      (agent.node.libp2p.peerStore as any).get = async () => ({ protocols: [PROTOCOL_SYNC] });
      stubDurableSync(agent, async () => cleanDurableSyncResult());
      (agent as any).syncSharedMemoryFromPeerDetailed = async () => {
        sharedSyncs += 1;
        return cleanSharedMemorySyncResult();
      };
      (agent as any).refreshMetaSyncedFlags = async () => {
        refreshEntered.resolve();
        await releaseRefresh.promise;
      };

      const first = agent.syncContextGraphFromConnectedPeers('coalesced-cg', {
        includeSharedMemory: true,
      });
      await refreshEntered.promise;
      const lateJoiner = agent.syncContextGraphFromConnectedPeers('coalesced-cg', {
        includeSharedMemory: true,
      });
      await flushMicrotasks();
      releaseRefresh.resolve();

      const [firstResult, lateResult] = await Promise.all([first, lateJoiner]);
      expect(sharedSyncs).toBe(1);
      expect(firstResult.cleanSharedMemoryPeerIds).toEqual([PEER_A]);
      expect(lateResult.cleanSharedMemoryPeerIds).toEqual([PEER_A]);
      expect(lateResult).toBe(firstResult);
    } finally {
      releaseRefresh.resolve();
      await agent.stop().catch(() => {});
    }
  });

  // #2050. The IN-AGENT catch-up walk (`runCatchupOverPeers`) has to publish the
  // same SWM diagnostics the worker-backed CLI runner does, or a job that happens
  // to take the inline path reports a shortfall it cannot name while an identical
  // job through the worker names it fully. The aggregation is three statements
  // inside the `if (r.shared)` arm; deleting them leaves every other suite green,
  // which is exactly why this row exists.
  //
  // TWO peers, not one. With a single peer `+=` is indistinguishable from `=`, and
  // last-writer-wins is indistinguishable from whole-record selection — a one-peer
  // fixture here passes against a completely broken aggregator.
  it('preserves whole-record SWM coverage and sums snapshot-phase counters across catch-up peers', async () => {
    // Peer A: a LARGER manifest that is still 72 refs short. Peer B: a smaller
    // manifest that fully converged. This pair is chosen precisely because the
    // two plausible wrong reductions produce visibly wrong answers:
    //   - independent field-wise maxima yield 200/250, a state NO peer reported
    //     and one nothing downstream can detect as synthetic;
    //   - ranking by resolved/total picks B's 200/200 and reports "0 outstanding"
    //     on a graph that is 72 Knowledge Assets short.
    // `selectSwmSnapshotCoverage` ranks by LARGEST manifest, so A must win WHOLE.
    // Weakening either peer to the same snapshotsTotal would collapse the tie into
    // the peerIdSuffix tiebreak and stop testing the selection rule at all.
    const peerACoverage = (): SwmSnapshotCoverage => ({
      contextGraphId: 'coalesced-cg',
      peerIdSuffix: PEER_A.slice(-8),
      snapshotsResolved: 178,
      snapshotsTotal: 250,
      manifestComplete: true,
      // resolved + missing === total, by construction. A fixture that broke this
      // would be asserting a state the producer cannot emit.
      missingCount: 72,
      missingSample: ['swm-ref-a1', 'swm-ref-a2'],
      // Legal only because missingCount > 0: `materializationFailures > 0` with
      // `missingCount === 0` is unrepresentable (see SwmSnapshotCoverage docs).
      materializationFailures: 3,
      fromAuthority: false,
    });
    const peerBCoverage = (): SwmSnapshotCoverage => ({
      contextGraphId: 'coalesced-cg',
      peerIdSuffix: PEER_B.slice(-8),
      snapshotsResolved: 200,
      snapshotsTotal: 200,
      manifestComplete: true,
      missingCount: 0,
      missingSample: [],
      materializationFailures: 0,
      fromAuthority: false,
    });

    // Distinct NON-ZERO values on both peers for every summed counter, and sums
    // that equal neither operand. If either peer contributed 0, or the two
    // contributed the same value, `=` would be indistinguishable from `+=`.
    // Per-peer `bytesReceived` is kept equal to replay + snapshot so the
    // aggregate preserves the documented identity
    // `replayPhaseBytesReceived + snapshotPhaseBytesReceived === bytesReceived`.
    const peerARound = {
      localYield: true as const,
      snapshotPlaneIncomplete: 1,
      swmCoverage: peerACoverage(),
      replayPhaseBytesReceived: 4_096,
      snapshotPhaseBytesReceived: 65_536,
      bytesReceived: 69_632,
    };
    const peerBRound = {
      swmCoverage: peerBCoverage(),
      localYield: true as const,
      snapshotPlaneIncomplete: 2,
      replayPhaseBytesReceived: 1_024,
      snapshotPhaseBytesReceived: 16_384,
      bytesReceived: 17_408,
    };

    const agent = await createAgentWithSend(async () => new Uint8Array(0));
    const peerA = { toString: () => PEER_A };
    const peerB = { toString: () => PEER_B };
    const sharedSyncPeers: string[] = [];

    try {
      await agent.start();
      (agent as any).isPrivateContextGraph = async () => false;
      // No preferred peer and no core peers, so `orderCatchupPeers` returns the
      // connection order untouched: A is walked first, B last. That ordering is
      // load-bearing — it is what makes last-writer-wins select B and fail the
      // whole-record assertion below.
      (agent as any).resolvePreferredSyncPeerId = async () => undefined;
      (agent as any).primeCatchupConnections = async () => undefined;
      (agent as any).ensurePeerAdmittedForRecovery = async () => true;
      (agent as any).waitForSyncProtocol = async () => true;
      (agent as any).refreshMetaSyncedFlags = async () => undefined;
      (agent.node.libp2p as any).getConnections = () => [
        { remotePeer: peerA },
        { remotePeer: peerB },
      ];
      (agent.node.libp2p.peerStore as any).get = async () => ({ protocols: [PROTOCOL_SYNC] });
      stubDurableSync(agent, async () => cleanDurableSyncResult());
      (agent as any).syncSharedMemoryFromPeerDetailed = async (remotePeerId: string) => {
        sharedSyncPeers.push(remotePeerId);
        // Fresh objects per call: returning a shared const would let an
        // in-place mutation of the coverage record pass unnoticed, because the
        // expected value below would mutate with it.
        return {
          ...cleanSharedMemorySyncResult(),
          ...(remotePeerId === PEER_A ? peerARound : peerBRound),
          swmCoverage: remotePeerId === PEER_A ? peerACoverage() : peerBCoverage(),
        };
      };

      const result = await (agent as any).runCatchupOverPeers(
        'coalesced-cg',
        true,
        [peerA, peerB],
        { swmCatchupPassConfig: { budgetMs: 0, maxPasses: 4 } },
      );

      // Guard the fixture itself: if the SWM plane were skipped (for example by
      // a durable result carrying deferredBackpressure), every assertion below
      // would read zeros and "pass" a broken aggregator by accident.
      expect(sharedSyncPeers.sort()).toEqual([PEER_A, PEER_B].sort());
      expect(result.peersTried).toBe(2);

      const swm = result.diagnostics.sharedMemory;

      // WHOLE-RECORD selection. Compared as one object on purpose: a per-field
      // reduction that took max(resolved)=200 from B and max(total)=250 from A
      // would satisfy any pair of independent per-field assertions while
      // describing a round no peer ever ran.
      expect(swm.swmCoverage).toEqual(peerACoverage());
      // Spelled out as well, because these three are the fields an operator
      // reads and the ones a synthetic mix corrupts: all three must come from A.
      expect(swm.swmCoverage?.snapshotsResolved).toBe(178);
      expect(swm.swmCoverage?.snapshotsTotal).toBe(250);
      expect(swm.swmCoverage?.peerIdSuffix).toBe(PEER_A.slice(-8));
      // B's converged record must not survive anywhere in the selected row.
      expect(swm.swmCoverage?.missingCount).toBe(72);

      // SUMMATION across both peers. Each expected value differs from both
      // operands, so neither `=` (last write) nor a dropped forward can produce it.
      expect(swm.localYield).toBe(true);
      expect(swm.snapshotPlaneIncomplete).toBe(3);
      expect(swm.replayPhaseBytesReceived).toBe(5_120); // 4_096 + 1_024
      expect(swm.snapshotPhaseBytesReceived).toBe(81_920); // 65_536 + 16_384
      // The documented split identity has to survive aggregation, not just hold
      // per round: replay + snapshot must still account for every byte received.
      expect(swm.bytesReceived).toBe(87_040); // 69_632 + 17_408
      expect(
        (swm.replayPhaseBytesReceived ?? 0) + (swm.snapshotPhaseBytesReceived ?? 0),
      ).toBe(swm.bytesReceived);
    } finally {
      await agent.stop().catch(() => {});
    }
  });

  it.each([false, true])('counts only real responses when the catalog skips legacy sync (shared=%s)', async shared => {
    const agent = await createAgentWithSend(async () => new Uint8Array(0));
    try {
      await agent.start();
      const host = agent as any;
      host.config.syncContextGraphs = [];
      host.waitForSyncProtocol = async () => true;
      host.refreshMetaSyncedFlags = async () => undefined;
      host.resolveRfc64CatalogReceiverAuthorityV1 = () => ({ legacySyncAllowed: false });
      host.rfc64PrivateRootSwmOnLegacyLaneV1 = async () => false;
      host.syncSharedMemoryFromPeerDetailed = async () => cleanSharedMemorySyncResult();
      const result = await host.runCatchupOverPeers('coalesced-cg', shared, [{ toString: () => PEER_A }],
        { swmCatchupPassConfig: { budgetMs: 0, maxPasses: 1 } });
      expect(result.peersResponded).toBe(shared ? 1 : 0);
      expect(result.peersSucceeded).toBe(shared ? 1 : 0);
    } finally {
      await agent.stop();
    }
  });

  it('counts every shared-memory peer attempted by graph-owned durable recovery', async () => {
    const agent = await createAgentWithSend(async () => new Uint8Array(0));
    const peerIds = [PEER_A, PEER_B, '12D3KooWGraphOwnerPeerC'];
    const peers = peerIds.map((peerId) => ({ toString: () => peerId }));
    const sharedSyncPeers: string[] = [];
    const durable = cleanDurableSyncResult();

    try {
      await agent.start();
      (agent as any).config.syncContextGraphs = ['coalesced-cg'];
      (agent as any).waitForSyncProtocol = async () => true;
      (agent as any).refreshMetaSyncedFlags = async () => undefined;
      (agent as any).syncDurableRecoveryContextGraph = async () => ({
        outcome: 'no-progress',
        result: durable,
        peerResults: [{ peerId: PEER_A, result: durable }],
        slices: 1,
        peerId: PEER_A,
        safeOffset: 0,
      });
      (agent as any).syncSharedMemoryFromPeerDetailed = async (peerId: string) => {
        sharedSyncPeers.push(peerId);
        return { ...cleanSharedMemorySyncResult(), failedPeers: peerId === PEER_B ? 1 : 0 };
      };

      const result = await (agent as any).runCatchupOverPeers(
        'coalesced-cg',
        true,
        peers,
        { swmCatchupPassConfig: { budgetMs: 0, maxPasses: 1 } },
      );

      expect(sharedSyncPeers.sort()).toEqual([...peerIds].sort());
      expect(result.peersTried).toBe(3);
      expect(result.peersResponded).toBe(2);
      expect(result.peersSucceeded).toBe(2);
    } finally {
      await agent.stop().catch(() => {});
    }
  });

  it('runs the bounded SWM continuation policy on the inline agent path', async () => {
    const agent = await createAgentWithSend(async () => new Uint8Array(0));
    const remotePeer = { toString: () => PEER_A };
    const durableCalls: string[] = [];
    const sharedCalls: string[] = [];

    const coverage = (resolved: number): SwmSnapshotCoverage => ({
      contextGraphId: 'coalesced-cg',
      peerIdSuffix: PEER_A.slice(-8),
      snapshotsResolved: resolved,
      snapshotsTotal: 3,
      manifestComplete: true,
      missingCount: 3 - resolved,
      missingSample: resolved < 3 ? ['sha256:remaining'] : [],
      materializationFailures: 0,
    });

    try {
      await agent.start();
      (agent as any).isPrivateContextGraph = async () => false;
      (agent as any).resolvePreferredSyncPeerId = async () => undefined;
      (agent as any).primeCatchupConnections = async () => undefined;
      (agent as any).ensurePeerAdmittedForRecovery = async () => true;
      (agent as any).waitForSyncProtocol = async () => true;
      (agent as any).refreshMetaSyncedFlags = async () => undefined;
      (agent.node.libp2p as any).getConnections = () => [{ remotePeer }];
      (agent.node.libp2p.peerStore as any).get = async () => ({ protocols: [PROTOCOL_SYNC] });
      stubDurableSync(agent, async (peerId: string) => {
        durableCalls.push(peerId);
        return cleanDurableSyncResult();
      });
      (agent as any).syncSharedMemoryFromPeerDetailed = async (peerId: string) => {
        sharedCalls.push(peerId);
        const call = sharedCalls.length;
        const resolved = call < 3 ? 2 : 3;
        return {
          ...cleanSharedMemorySyncResult(),
          ...(call === 2
            ? { deferredBackpressure: 1 }
            : { completedPhases: 1 }),
          ...(call === 1
            ? {
              failedPhases: 1,
              localYield: true as const,
              snapshotPlaneIncomplete: 1,
            }
            : {}),
          swmCoverage: coverage(resolved),
        };
      };

      const recovery = await agent.syncContextGraphFromConnectedPeers('coalesced-cg', {
        includeSharedMemory: true,
        mode: 'foreground',
      });
      const result = recovery;

      expect(durableCalls).toEqual([PEER_A]);
      expect(sharedCalls).toEqual([PEER_A, PEER_A, PEER_A]);
      expect(result.deferredBackpressure).toBe(0);
      expect(result.diagnostics.attemptTotals?.sharedMemory).toMatchObject({
        attempts: 3, deferredBackpressure: 1, failedPhases: 1,
      });
      expect(result.diagnostics.sharedMemory.swmCoverage).toEqual(coverage(3));
      expect(result.diagnostics.sharedMemory.continuationPasses).toBe(1);
      expect(result.diagnostics.sharedMemory.continuationStopReason).toBe('no-capable-peers');
      expect(recovery.peersSucceeded).toBe(1);
      expect(recovery.cleanSharedMemoryPeerIds).toEqual([PEER_A]);
    } finally {
      await agent.stop().catch(() => {});
    }
  });

  it.each([
    ['timeout', { timedOutPhases: 1 }],
    ['phase failure', { failedPhases: 1 }],
    ['denial', { deniedPhases: 1 }],
    ['backpressure deferral', { deferredBackpressure: 1 }],
  ] as const)('does not record a failed-only SWM %s continuation as miss evidence', async (
    _failureKind,
    continuationFailure,
  ) => {
    const agent = await createAgentWithSend(async () => new Uint8Array(0));
    const remotePeer = { toString: () => PEER_A };
    let sharedCalls = 0;
    const incompleteCoverage: SwmSnapshotCoverage = {
      contextGraphId: 'coalesced-cg',
      peerIdSuffix: PEER_A.slice(-8),
      snapshotsResolved: 2,
      snapshotsTotal: 3,
      manifestComplete: true,
      missingCount: 1,
      missingSample: ['sha256:remaining'],
      materializationFailures: 0,
    };

    try {
      await agent.start();
      (agent as any).waitForSyncProtocol = async () => true;
      (agent as any).refreshMetaSyncedFlags = async () => undefined;
      stubDurableSync(agent, async () => cleanDurableSyncResult());
      (agent as any).syncSharedMemoryFromPeerDetailed = async () => {
        sharedCalls += 1;
        return {
          ...cleanSharedMemorySyncResult(),
          completedPhases: 1,
          emptyResponses: 1,
          swmCoverage: { ...incompleteCoverage },
          ...(sharedCalls === 1 ? { failedPhases: 1 } : continuationFailure),
        };
      };

      const result = await (agent as any).runCatchupOverPeers(
        'coalesced-cg',
        true,
        [remotePeer],
        {
          swmCatchupPassConfig: { budgetMs: 60_000, maxPasses: 2 },
        },
      );

      expect(sharedCalls).toBe(2);
      expect(result.diagnostics.sharedMemory.continuationPasses).toBe(1);
      expect(result.peersSucceeded).toBe(0);
      expect(result.cleanSharedMemoryPeerIds).toEqual([]);
    } finally {
      await agent.stop().catch(() => {});
    }
  });
});
