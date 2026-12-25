import { describe, expect, it, vi } from 'vitest';

import {
  TRUST_LEVEL_PREDICATE,
  TypedEventBus,
  WORKSPACE_OWNER_PREDICATE,
  createOperationContext,
  generateEd25519Keypair,
} from '@origintrail-official/dkg-core';
import { GraphManager, OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';

import { DKGPublisher } from '../src/dkg-publisher.js';
import { swmKaWriteLockKey } from '../src/keyed-lock.js';
import type { StageKnowledgeAssetSharedWorkingMemoryInputV1 } from '../src/knowledge-asset-swm-staging.js';
import {
  resolveKnowledgeAssetOperationPublicQuads,
  resolveKnowledgeAssetWorkspaceHead,
  storeKnowledgeAssetOperationPublicQuads,
  storeKnowledgeAssetWorkspaceHead,
} from '../src/workspace-resolution.js';
import type { WorkspacePublicSnapshotStore } from '../src/workspace-snapshot-store.js';
import { finalizeRootlessAssertionForTest } from './_helpers/rootless-lifecycle.js';

const CONTEXT_GRAPH_ID = 'staging-lock-cg';
const UAL = 'did:dkg:otp:20430/0x1111111111111111111111111111111111111111/7';
const VERSION = '2';
const A: readonly Quad[] = Object.freeze([
  Object.freeze({ subject: 'urn:asset', predicate: 'urn:value', object: '"a"', graph: '' }),
]);
const B: readonly Quad[] = Object.freeze([
  Object.freeze({ subject: 'urn:asset', predicate: 'urn:value', object: '"b"', graph: '' }),
]);

const ALLOW_LIST = { accessPolicy: 'allowList' as const, allowedPeers: ['peer-a', 'peer-b'] };

describe('knowledge-asset SWM staging', () => {
  it('atomically accompanies a root stage while leaving named staging unchanged', async () => {
    const store = new OxigraphStore();
    const keypair = await generateEd25519Keypair();
    const settle = vi.fn();
    const markerGraph = 'urn:test:late-root-boundary';
    const markerSubject = 'urn:test:late-root-boundary:stage';
    const resolveCompanion = vi.fn(() => ({
      graphUri: markerGraph,
      subject: markerSubject,
      quads: [{
        subject: markerSubject,
        predicate: 'urn:test:entry',
        object: '"stage"',
        graph: markerGraph,
      }],
      settle,
    }));
    const publisher = new DKGPublisher({
      store,
      chain: { chainId: 'none' } as never,
      eventBus: new TypedEventBus(),
      keypair,
      resolveDurableRootMaterializationAtomicCompanion: resolveCompanion,
    });

    const staged = await publisher.stageKnowledgeAssetSharedWorkingMemoryV1({
      contextGraphId: CONTEXT_GRAPH_ID,
      kaUal: UAL,
      assertionVersion: VERSION,
      shareOperationId: 'operation-root-companion',
      quads: A,
      privateTripleCount: 0,
    });

    expect(resolveCompanion).toHaveBeenCalledWith({
      contextGraphId: CONTEXT_GRAPH_ID,
      kaUal: UAL,
      assertionVersion: VERSION,
      shareOperationId: 'operation-root-companion',
    });
    expect(settle).toHaveBeenCalledWith(true);
    await expect(store.hasGraph(staged.swmGraph)).resolves.toBe(true);
    await expect(store.query(
      `ASK { GRAPH <${markerGraph}> { <${markerSubject}> ?p ?o } }`,
    )).resolves.toMatchObject({ type: 'boolean', value: true });

    await publisher.stageKnowledgeAssetSharedWorkingMemoryV1({
      contextGraphId: CONTEXT_GRAPH_ID,
      kaUal: UAL,
      assertionVersion: '3',
      shareOperationId: 'operation-named-no-companion',
      quads: B,
      privateTripleCount: 0,
      subGraphName: 'named',
    });
    expect(resolveCompanion).toHaveBeenCalledTimes(1);
  });

  it('shares one store-scoped lock domain and preserves an older immutable operation', async () => {
    const store = new OxigraphStore();
    const graphManager = new GraphManager(store);
    const keypair = await generateEd25519Keypair();
    const publisherA = new DKGPublisher({
      store,
      chain: { chainId: 'none' } as never,
      eventBus: new TypedEventBus(),
      keypair,
    });
    const publisherB = new DKGPublisher({
      store,
      chain: { chainId: 'none' } as never,
      eventBus: new TypedEventBus(),
      keypair,
    });
    const firstReplaceEntered = Promise.withResolvers<void>();
    const releaseFirstReplace = Promise.withResolvers<void>();
    const replaceGraph = store.replaceGraph.bind(store);
    let replaceCalls = 0;
    store.replaceGraph = async (...args) => {
      replaceCalls += 1;
      if (replaceCalls === 1) {
        firstReplaceEntered.resolve();
        await releaseFirstReplace.promise;
      }
      return replaceGraph(...args);
    };

    const first = publisherA.stageKnowledgeAssetSharedWorkingMemoryV1({
      contextGraphId: CONTEXT_GRAPH_ID,
      kaUal: UAL,
      assertionVersion: VERSION,
      shareOperationId: 'operation-a',
      quads: A,
      privateTripleCount: 0,
      timestamp: new Date('2026-07-19T12:00:00.000Z'),
    });
    await firstReplaceEntered.promise;

    const second = publisherB.stageKnowledgeAssetSharedWorkingMemoryV1({
      contextGraphId: CONTEXT_GRAPH_ID,
      kaUal: UAL,
      assertionVersion: VERSION,
      shareOperationId: 'operation-b',
      quads: B,
      privateTripleCount: 0,
      timestamp: new Date('2026-07-19T12:00:01.000Z'),
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(replaceCalls).toBe(1);
    releaseFirstReplace.resolve();
    const [firstRef] = await Promise.all([first, second]);

    const finalHead = await resolveKnowledgeAssetWorkspaceHead({
      store,
      graphManager,
      contextGraphId: CONTEXT_GRAPH_ID,
      kaUal: UAL,
    });
    expect(finalHead?.shareOperationId).toBe('operation-b');
    expect(await readGraphObjects(store, finalHead!.assertionGraph)).toEqual(['"b"']);
    const firstSnapshotAfterNewerStage = await resolveKnowledgeAssetOperationPublicQuads({
      store,
      graphManager,
      contextGraphId: CONTEXT_GRAPH_ID,
      kaUal: UAL,
      assertionVersion: VERSION,
      shareOperationId: firstRef.shareOperationId,
    });
    expect(firstSnapshotAfterNewerStage.quads).toMatchObject(A);
    let consumedPublicQuads: readonly Quad[] = [];
    publisherA.update = (async (_kaId: bigint, options: { quads: readonly Quad[] }) => {
      consumedPublicQuads = options.quads;
      return { status: 'tentative' };
    }) as never;
    await publisherA.updateKnowledgeAssetFromStagedSharedWorkingMemoryV1(7n, {
      contextGraphId: CONTEXT_GRAPH_ID,
      privateQuads: [],
      contentScopeVersion: 2,
      kaUal: UAL,
      assertionVersion: VERSION,
      publicTripleCount: A.length,
      privateTripleCount: 0,
      stagedOperation: firstRef,
    });
    expect(consumedPublicQuads).toMatchObject(A);
    expect(replaceCalls).toBe(2);
  });

  it('keeps staged and live updates on the same filtered SWM Merkle input', async () => {
    const store = new OxigraphStore();
    const publisher = new DKGPublisher({
      store,
      chain: { chainId: 'none' } as never,
      eventBus: new TypedEventBus(),
      keypair: await generateEd25519Keypair(),
    });
    const content = A[0]!;
    const staged = await publisher.stageKnowledgeAssetSharedWorkingMemoryV1({
      contextGraphId: CONTEXT_GRAPH_ID,
      kaUal: UAL,
      assertionVersion: VERSION,
      shareOperationId: 'filtered-operation',
      quads: [
        content,
        { subject: 'urn:asset', predicate: TRUST_LEVEL_PREDICATE, object: '"2"', graph: '' },
        { subject: 'urn:asset', predicate: WORKSPACE_OWNER_PREDICATE, object: 'urn:agent', graph: '' },
      ],
      privateTripleCount: 0,
    });
    expect(staged.tripleCount).toBe(1);

    const consumed: readonly Quad[][] = [];
    publisher.update = (async (_kaId: bigint, options: { quads: readonly Quad[] }) => {
      consumed.push(options.quads);
      return { status: 'tentative' };
    }) as never;
    const updateOptions = {
      contextGraphId: CONTEXT_GRAPH_ID,
      privateQuads: [],
      contentScopeVersion: 2,
      kaUal: UAL,
      assertionVersion: VERSION,
      publicTripleCount: 1,
      privateTripleCount: 0,
    } as const;
    await publisher.updateKnowledgeAssetFromStagedSharedWorkingMemoryV1(7n, {
      ...updateOptions,
      stagedOperation: staged,
    });
    await publisher.updateKnowledgeAssetFromSharedMemory(7n, updateOptions);

    expect(consumed).toHaveLength(2);
    expect(consumed[0]).toEqual(consumed[1]);
    expect(consumed[0]).toEqual([{ ...content, graph: '' }]);
  });

  it('rejects an older staged reference when its operation id is restaged with equal-count RDF', async () => {
    const store = new OxigraphStore();
    const publisher = new DKGPublisher({
      store,
      chain: { chainId: 'none' } as never,
      eventBus: new TypedEventBus(),
      keypair: await generateEd25519Keypair(),
    });
    const first = await publisher.stageKnowledgeAssetSharedWorkingMemoryV1({
      contextGraphId: CONTEXT_GRAPH_ID,
      kaUal: UAL,
      assertionVersion: VERSION,
      shareOperationId: 'reused-operation',
      quads: A,
      privateTripleCount: 0,
    });
    await publisher.stageKnowledgeAssetSharedWorkingMemoryV1({
      contextGraphId: CONTEXT_GRAPH_ID,
      kaUal: UAL,
      assertionVersion: VERSION,
      shareOperationId: 'reused-operation',
      quads: B,
      privateTripleCount: 0,
    });
    publisher.update = (async () => {
      throw new Error('stale reference must fail before publishing');
    }) as never;

    await expect(publisher.updateKnowledgeAssetFromStagedSharedWorkingMemoryV1(7n, {
      contextGraphId: CONTEXT_GRAPH_ID,
      privateQuads: [],
      contentScopeVersion: 2,
      kaUal: UAL,
      assertionVersion: VERSION,
      publicTripleCount: A.length,
      privateTripleCount: 0,
      stagedOperation: first,
    })).rejects.toThrow(/immutable reference/u);
  });

  it.each([
    { policy: 'ownerOnly', externalSnapshots: false },
    { policy: 'ownerOnly', externalSnapshots: true },
    { policy: 'allowList', externalSnapshots: false },
    { policy: 'allowList', externalSnapshots: true },
  ] as const)('reuses $policy intent without writes (external snapshots: $externalSnapshots)', async ({ policy, externalSnapshots }) => {
    const fixture = await createReusableOperation({
      accessPolicy: policy,
      ...(policy === 'allowList' ? { allowedPeers: ['peer-b', 'peer-a'] } : {}),
    }, externalSnapshots);
    const before = await resolveKnowledgeAssetWorkspaceHead(fixture.headInput);
    const assertNoWrites = trackStoreWrites(fixture.store);
    fixture.snapshotStore.putSnapshot.mockClear();

    const reused = await fixture.publisher.stageKnowledgeAssetSharedWorkingMemoryV1({
      ...fixture.input,
      // Peer equality follows queued validation's set-normalization contract.
      allowedPeers: policy === 'allowList' ? [' peer-a ', 'peer-b', 'peer-a', ''] : ['', ' '],
      timestamp: new Date('2026-09-05T12:00:00.000Z'),
      reuseExistingOperation: true,
    });

    expect(reused).toEqual(fixture.staged);
    expect(Object.isFrozen(reused)).toBe(true);
    expect(await resolveKnowledgeAssetWorkspaceHead(fixture.headInput)).toEqual(before);
    assertNoWrites();
    expect(fixture.snapshotStore.putSnapshot).not.toHaveBeenCalled();
    if (externalSnapshots) expect(fixture.snapshotStore.getSnapshot).toHaveBeenCalledOnce();
  });

  it.each([{ accessPolicy: 'public' as const }, { accessPolicy: 'ownerOnly' as const }, ALLOW_LIST])('leaves the head of its own share in place when a direct update carries the same content ($accessPolicy)', async (settings) => {
    const fixture = await createReusableOperation(settings);
    const before = await resolveKnowledgeAssetWorkspaceHead(fixture.headInput);

    // A direct update names no access policy.
    const staged = await fixture.publisher.stageKnowledgeAssetSharedWorkingMemoryV1({
      ...fixture.input, shareOperationId: 'direct-update', accessPolicy: undefined, allowedPeers: undefined, timestamp: new Date(),
    });

    expect(await resolveKnowledgeAssetWorkspaceHead(fixture.headInput)).toEqual(before);
    // The update still has rows of its own, and its reference names them.
    expect(staged).toEqual({ ...fixture.staged, shareOperationId: 'direct-update' });
    await expect(resolveKnowledgeAssetOperationPublicQuads({
      ...fixture.headInput, assertionVersion: VERSION, shareOperationId: 'direct-update',
    })).resolves.toMatchObject({ publicQuadsDigest: staged.publicQuadsDigest });
    // With the settings of the share: the head goes over to the update when the share expires.
    await storeKnowledgeAssetWorkspaceHead({ ...fixture.headInput, assertionVersion: VERSION, shareOperationId: 'direct-update' });
    expect(await resolveKnowledgeAssetWorkspaceHead(fixture.headInput)).toMatchObject({
      shareOperationIds: ['direct-update'], access: before!.access,
    });
  });

  it.each([
    { field: 'a newer version', changed: { assertionVersion: '3' } },
    { field: 'other public content', changed: { quads: B } },
    { field: 'other private content', changed: { privateMerkleRoot: new Uint8Array(32).fill(9) } },
    { field: 'another private count', changed: { privateTripleCount: 2 } },
    { field: 'another peer', changed: { publisherPeerId: 'other-publisher' } },
    { field: 'another access policy', changed: { accessPolicy: 'public' } },
    { field: 'another list of peers', shared: ALLOW_LIST, changed: { ...ALLOW_LIST, allowedPeers: ['peer-a'] } },
  ] satisfies { field: string; shared?: Change; changed: Change }[])(
    'points the head at a direct update with $field', async ({ shared, changed }: { shared?: Change; changed: Change }) => {
      const fixture = await createReusableOperation(shared);
      await fixture.publisher.stageKnowledgeAssetSharedWorkingMemoryV1({
        ...fixture.input, shareOperationId: 'direct-update', accessPolicy: undefined, ...changed,
      });
      expect(await resolveKnowledgeAssetWorkspaceHead(fixture.headInput))
        .toMatchObject({ shareOperationIds: ['direct-update'] });
    },
  );

  it('atomically backfills a root boundary when reusing an unmarked queued intent', async () => {
    const fixture = await createReusableOperation();
    const markerGraph = 'urn:test:late-root-boundary';
    const markerSubject = 'urn:test:late-root-boundary:reuse';
    const settle = vi.fn();
    const publisher = new DKGPublisher({
      store: fixture.store,
      chain: { chainId: 'none' } as never,
      eventBus: new TypedEventBus(),
      keypair: await generateEd25519Keypair(),
      resolveDurableRootMaterializationAtomicCompanion: () => ({
        graphUri: markerGraph,
        subject: markerSubject,
        quads: [{
          subject: markerSubject,
          predicate: 'urn:test:entry',
          object: '"reuse"',
          graph: markerGraph,
        }],
        settle,
      }),
    });

    await expect(publisher.stageKnowledgeAssetSharedWorkingMemoryV1({
      ...fixture.input,
      reuseExistingOperation: true,
    })).resolves.toEqual(fixture.staged);

    expect(settle).toHaveBeenCalledWith(true);
    await expect(readGraphObjects(fixture.store, fixture.staged.swmGraph))
      .resolves.toEqual(['"a"']);
    await expect(fixture.store.query(
      `ASK { GRAPH <${markerGraph}> { <${markerSubject}> ?p ?o } }`,
    )).resolves.toMatchObject({ type: 'boolean', value: true });
  });

  it.each([
    { outcome: 'capability refusal' as const, expected: false },
    { outcome: 'indeterminate throw' as const, expected: undefined },
  ])('settles $outcome while refusing an unmarked queued-intent reuse', async ({ outcome, expected }) => {
    const fixture = await createReusableOperation();
    const settle = vi.fn();
    const failure = new Error('compound replacement interrupted');
    if (outcome === 'capability refusal') {
      Object.defineProperty(fixture.store, 'replaceGraphAndSubject', {
        configurable: true,
        value: undefined,
      });
    } else {
      vi.spyOn(fixture.store, 'replaceGraphAndSubject').mockRejectedValueOnce(failure);
    }
    const publisher = new DKGPublisher({
      store: fixture.store,
      chain: { chainId: 'none' } as never,
      eventBus: new TypedEventBus(),
      keypair: await generateEd25519Keypair(),
      resolveDurableRootMaterializationAtomicCompanion: () => ({
        graphUri: 'urn:test:late-root-boundary',
        subject: 'urn:test:late-root-boundary:reuse-failure',
        quads: [{
          subject: 'urn:test:late-root-boundary:reuse-failure',
          predicate: 'urn:test:entry',
          object: '"reuse-failure"',
          graph: 'urn:test:late-root-boundary',
        }],
        settle,
      }),
    });

    const operation = publisher.stageKnowledgeAssetSharedWorkingMemoryV1({
      ...fixture.input,
      reuseExistingOperation: true,
    });
    if (outcome === 'capability refusal') {
      await expect(operation).rejects.toMatchObject({
        code: 'ATOMIC_GRAPH_REPLACE_UNSUPPORTED',
      });
    } else {
      await expect(operation).rejects.toBe(failure);
    }
    expect(settle).toHaveBeenCalledWith(expected);
    await expect(fixture.store.query(
      'ASK { GRAPH <urn:test:late-root-boundary> { ?s ?p ?o } }',
    )).resolves.toMatchObject({ type: 'boolean', value: false });
  });

  it.each([
    { field: 'share identity', changed: { shareOperationId: 'other-operation' } },
    { field: 'assertion version', changed: { assertionVersion: '3' } },
    { field: 'equal-count public content', changed: { quads: B } },
    { field: 'public count', changed: { quads: [...A, ...B] } },
    { field: 'private commitment', changed: { privateMerkleRoot: new Uint8Array(32).fill(9) } },
    { field: 'missing private commitment', changed: { privateMerkleRoot: undefined } },
    { field: 'private count', changed: { privateTripleCount: 2 } },
    { field: 'publisher', changed: { publisherPeerId: 'other-publisher' } },
    { field: 'missing publisher', changed: { publisherPeerId: undefined } },
    { field: 'access policy', changed: { accessPolicy: 'public' } },
    { field: 'missing access policy', changed: { accessPolicy: undefined } },
    { field: 'allowed peers', changed: { allowedPeers: ['peer-a', 'peer-c'] } },
  ] satisfies { field: string; changed: Partial<StageKnowledgeAssetSharedWorkingMemoryInputV1> }[])(
    'rejects changed $field without restoring metadata', async ({ changed }) => {
      const fixture = await createReusableOperation({ accessPolicy: 'allowList', allowedPeers: ['peer-a', 'peer-b'] }, true);
      const before = await resolveKnowledgeAssetWorkspaceHead(fixture.headInput);
      const assertNoWrites = trackStoreWrites(fixture.store);
      fixture.snapshotStore.putSnapshot.mockClear();

      await expect(fixture.publisher.stageKnowledgeAssetSharedWorkingMemoryV1({
        ...fixture.input,
        ...changed,
        reuseExistingOperation: true,
      })).rejects.toMatchObject({ code: 'PUBLISH_INTENT_STALE' });

      expect(await resolveKnowledgeAssetWorkspaceHead(fixture.headInput)).toEqual(before);
      assertNoWrites();
      expect(fixture.snapshotStore.putSnapshot).not.toHaveBeenCalled();
    },
  );

  it('reuses an originator intent after a later equivalent storage-ACK alias is unioned', async () => {
    const fixture = await createReusableOperation();
    const alias = 'storage-ack-later-alias';
    await storeKnowledgeAssetOperationPublicQuads({
      store: fixture.store,
      graphManager: fixture.graphManager,
      contextGraphId: CONTEXT_GRAPH_ID,
      kaUal: UAL,
      assertionVersion: VERSION,
      shareOperationId: alias,
      quads: A,
      privateMerkleRoot: fixture.input.privateMerkleRoot,
      privateTripleCount: fixture.input.privateTripleCount,
      publisherPeerId: fixture.input.publisherPeerId,
      accessPolicy: fixture.input.accessPolicy,
      timestamp: new Date('2026-07-19T12:00:05.000Z'),
    });
    await fixture.store.insert([{
      subject: `${UAL}#dkg-swm-head`,
      predicate: 'http://dkg.io/ontology/shareOperationId',
      object: JSON.stringify(alias),
      graph: fixture.graphManager.sharedMemoryMetaUri(CONTEXT_GRAPH_ID),
    }]);
    const aliasedHead = await resolveKnowledgeAssetWorkspaceHead(fixture.headInput);
    expect(aliasedHead?.shareOperationId).toBe(alias);
    expect(aliasedHead?.shareOperationIds).toEqual(['queued-operation', alias]);
    const assertNoWrites = trackStoreWrites(fixture.store);

    await expect(fixture.publisher.stageKnowledgeAssetSharedWorkingMemoryV1({
      ...fixture.input,
      reuseExistingOperation: true,
    })).resolves.toEqual(fixture.staged);
    assertNoWrites();
  });

  it('preserves a newer head when the queued operation still exists', async () => {
    const fixture = await createReusableOperation();
    await fixture.publisher.stageKnowledgeAssetSharedWorkingMemoryV1({
      ...fixture.input,
      shareOperationId: 'newer-operation',
      quads: B,
    });
    const newerHead = await resolveKnowledgeAssetWorkspaceHead(fixture.headInput);
    const assertNoWrites = trackStoreWrites(fixture.store);

    await expect(fixture.publisher.stageKnowledgeAssetSharedWorkingMemoryV1({
      ...fixture.input,
      reuseExistingOperation: true,
    })).rejects.toMatchObject({ code: 'PUBLISH_INTENT_STALE' });

    expect(await resolveKnowledgeAssetWorkspaceHead(fixture.headInput)).toEqual(newerHead);
    expect(await readGraphObjects(fixture.store, newerHead!.assertionGraph)).toEqual(['"b"']);
    expect((await resolveKnowledgeAssetOperationPublicQuads({
      ...fixture.headInput,
      assertionVersion: VERSION,
      shareOperationId: fixture.input.shareOperationId,
    })).quads).toMatchObject(A);
    assertNoWrites();
  });

  it('does not recreate a missing head', async () => {
    const fixture = await createReusableOperation();
    await fixture.store.deleteByPattern({
      graph: fixture.graphManager.sharedMemoryMetaUri(CONTEXT_GRAPH_ID),
      subject: `${UAL}#dkg-swm-head`,
    });
    const assertNoWrites = trackStoreWrites(fixture.store);

    await expect(fixture.publisher.stageKnowledgeAssetSharedWorkingMemoryV1({
      ...fixture.input,
      reuseExistingOperation: true,
    })).rejects.toMatchObject({ code: 'PUBLISH_INTENT_STALE' });
    expect(await resolveKnowledgeAssetWorkspaceHead(fixture.headInput)).toBeUndefined();
    assertNoWrites();
  });

  it('rejects corrupted snapshot bytes without repairing them', async () => {
    const fixture = await createReusableOperation({}, true);
    fixture.snapshotStore.getSnapshot.mockResolvedValue([...B]);
    const assertNoWrites = trackStoreWrites(fixture.store);
    fixture.snapshotStore.putSnapshot.mockClear();

    await expect(fixture.publisher.stageKnowledgeAssetSharedWorkingMemoryV1({
      ...fixture.input,
      reuseExistingOperation: true,
    })).rejects.toThrow(/snapshot is missing or corrupt/u);
    assertNoWrites();
    expect(fixture.snapshotStore.putSnapshot).not.toHaveBeenCalled();
  });

  it.each(['head', 'snapshot'] as const)('preserves operational %s read errors', async (read) => {
    const fixture = await createReusableOperation({}, true);
    const error = Object.assign(new Error(`${read} temporarily unavailable`), { code: 'STORE_BUSY' });
    const assertNoWrites = trackStoreWrites(fixture.store);
    fixture.snapshotStore.putSnapshot.mockClear();
    if (read === 'head') vi.spyOn(fixture.store, 'query').mockRejectedValueOnce(error);
    else fixture.snapshotStore.getSnapshot.mockRejectedValueOnce(error);

    await expect(fixture.publisher.stageKnowledgeAssetSharedWorkingMemoryV1({
      ...fixture.input,
      reuseExistingOperation: true,
    })).rejects.toBe(error);
    assertNoWrites();
    expect(fixture.snapshotStore.putSnapshot).not.toHaveBeenCalled();
  });

  describe('when the companion refuses for a reason that passes', () => {
    const refusal = () => Object.assign(new Error('retirement is in progress'), {
      code: 'RFC64_LEGACY_SWM_BOUNDARY_RETIREMENT_IN_PROGRESS',
    });

    /** A publisher over a stand-in resolver that refuses `refusals` times, and a stand-in wait. */
    async function fencedPublisher(
      refusals: number,
      wait?: (store: OxigraphStore, publisher: DKGPublisher) => Promise<void>,
    ) {
      const store = new OxigraphStore();
      const writeLocks = new Map<string, Promise<void>>();
      const resolve = vi.fn(() => {
        if (resolve.mock.calls.length <= refusals) throw refusal();
        return undefined;
      });
      const awaitAdmission = vi.fn(async (_input: { contextGraphId: string; kaUal: string; limitMs?: number }) => {
        // Whoever makes the resolver refuse may need the asset's lock to finish.
        expect(writeLocks.size).toBe(0);
        await wait?.(store, publisher);
      });
      const publisher = new DKGPublisher({
        store,
        chain: { chainId: 'none' } as never,
        eventBus: new TypedEventBus(),
        keypair: await generateEd25519Keypair(),
        writeLocks,
        resolveDurableRootMaterializationAtomicCompanion: wait === undefined
          ? resolve : Object.assign(resolve, { awaitAdmission }),
      });
      const stage = (extra: Partial<StageKnowledgeAssetSharedWorkingMemoryInputV1> = {}) => (
        publisher.stageKnowledgeAssetSharedWorkingMemoryV1({
          contextGraphId: CONTEXT_GRAPH_ID,
          kaUal: UAL,
          assertionVersion: VERSION,
          shareOperationId: 'fenced-operation',
          quads: A,
          ...extra,
        }));
      return { store, resolve, awaitAdmission, stage };
    }
    const noWait = async () => {};

    it('waits without the lock and stages again, within one bound over all its waits', async () => {
      const { resolve, awaitAdmission, stage } = await fencedPublisher(2, async () => {
        await new Promise((done) => setTimeout(done, 5));
      });
      await expect(stage()).resolves.toMatchObject({ shareOperationId: 'fenced-operation' });
      expect(resolve).toHaveBeenCalledTimes(3);
      const [first, second] = awaitAdmission.mock.calls.map(([input]) => input);
      expect(first).toEqual({ contextGraphId: CONTEXT_GRAPH_ID, kaUal: UAL, limitMs: 30_000 });
      expect(second!.limitMs).toBeLessThan(30_000);
    });

    it('does not wait when nothing refuses, and gives up after three waits', async () => {
      const free = await fencedPublisher(0, noWait);
      await free.stage();
      expect(free.awaitAdmission).not.toHaveBeenCalled();

      const stuck = await fencedPublisher(100, noWait);
      await expect(stuck.stage()).rejects.toMatchObject({ code: refusal().code });
      expect(stuck.awaitAdmission).toHaveBeenCalledTimes(3);
      expect(stuck.resolve).toHaveBeenCalledTimes(4);
    });

    it('passes the refusal on at once for a resolver that has no wait', async () => {
      const { resolve, stage } = await fencedPublisher(1);
      await expect(stage()).rejects.toMatchObject({ code: refusal().code });
      expect(resolve).toHaveBeenCalledTimes(1);
    });

    it('leaves content alone that another share wrote during the wait', async () => {
      const { store, stage } = await fencedPublisher(1, async (target) => {
        const newer = {
          store: target, graphManager: new GraphManager(target), contextGraphId: CONTEXT_GRAPH_ID, kaUal: UAL,
          assertionVersion: VERSION, shareOperationId: 'newer-share', quads: B, privateTripleCount: 0,
        };
        await storeKnowledgeAssetOperationPublicQuads(newer);
        await storeKnowledgeAssetWorkspaceHead(newer);
      });
      await expect(stage()).rejects.toMatchObject({ code: refusal().code });
      await expect(resolveKnowledgeAssetWorkspaceHead({
        store, graphManager: new GraphManager(store), contextGraphId: CONTEXT_GRAPH_ID, kaUal: UAL,
      })).resolves.toMatchObject({ shareOperationId: 'newer-share' });
    });

    // What a lease does with a finalized copy while the staging waits for it: it removes the copy and its head.
    it.each([
      ['stages over', 'an earlier version', '1'],
      ['gives way after', 'the version being staged', VERSION],
    ])('%s a head that the clean-up removed, of %s', async (outcome, _of, headVersion) => {
      const [agentAddress, kaNumber] = UAL.split('/').slice(1);
      let cleanedUp = false;
      const { store, stage } = await fencedPublisher(1, async (_store, publisher) => {
        cleanedUp = await publisher.clearPublishedKnowledgeAssetSwm(
          CONTEXT_GRAPH_ID,
          { kind: 'named-lifecycle', identity: { agentAddress: agentAddress!, kaNumber: BigInt(kaNumber!) } },
          undefined,
          createOperationContext('system'),
          UAL,
        );
      });
      const graphManager = new GraphManager(store);
      const finalized = {
        store, graphManager, contextGraphId: CONTEXT_GRAPH_ID, kaUal: UAL,
        assertionVersion: headVersion, shareOperationId: 'finalized-share', quads: B, privateTripleCount: 0,
      };
      await storeKnowledgeAssetOperationPublicQuads(finalized);
      await storeKnowledgeAssetWorkspaceHead(finalized);
      const head = () => resolveKnowledgeAssetWorkspaceHead({
        store, graphManager, contextGraphId: CONTEXT_GRAPH_ID, kaUal: UAL,
      });

      if (outcome === 'stages over') {
        await expect(stage()).resolves.toMatchObject({ shareOperationId: 'fenced-operation' });
        await expect(head()).resolves.toMatchObject({ assertionVersion: VERSION, shareOperationId: 'fenced-operation' });
      } else {
        await expect(stage()).rejects.toMatchObject({ code: refusal().code, sharedDuringWait: true });
        await expect(head()).resolves.toBeUndefined();
      }
      expect(cleanedUp).toBe(true);
    });
  });

  it('lets a share of the same asset write only after a staging in progress has ended', async () => {
    const agentAddress = '0x1234567890abcdef1234567890abcdef12345678';
    const store = new OxigraphStore();
    const publisher = new DKGPublisher({
      store, chain: { chainId: 'none' } as never, eventBus: new TypedEventBus(), keypair: await generateEd25519Keypair(),
    });
    await publisher.assertionCreate(CONTEXT_GRAPH_ID, 'asset', agentAddress);
    await publisher.assertionWrite(CONTEXT_GRAPH_ID, 'asset', agentAddress, [...B]);
    const { kaUal, assertionVersion, sharedGraphUri } = await finalizeRootlessAssertionForTest({
      publisher, store, contextGraphId: CONTEXT_GRAPH_ID, name: 'asset', agentAddress,
    });

    // Hold the staging between its graph and its head.
    let reached!: () => void;
    let goOn!: () => void;
    const midway = new Promise<void>((resolve) => { reached = resolve; });
    const held = new Promise<void>((resolve) => { goOn = resolve; });
    const insert = store.insert.bind(store);
    vi.spyOn(store, 'insert').mockImplementation(async (quads) => {
      if (quads.some((quad) => quad.object === '"publish-operation"')) { reached(); await held; }
      return insert(quads);
    });
    const staging = publisher.stageKnowledgeAssetSharedWorkingMemoryV1({
      contextGraphId: CONTEXT_GRAPH_ID, kaUal, assertionVersion, shareOperationId: 'publish-operation', quads: A,
    });
    await midway;
    const waitsForLock = vi.spyOn(publisher.writeLocks, 'set');
    let shared = false;
    const share = publisher.assertionPromote(CONTEXT_GRAPH_ID, 'asset', agentAddress, { publisherPeerId: 'peer' })
      .then((result) => { shared = true; return result; });
    const lockKey = swmKaWriteLockKey(CONTEXT_GRAPH_ID, undefined, kaUal);
    while (!shared && !waitsForLock.mock.calls.some(([key]) => key === lockKey)) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    expect(shared).toBe(false);
    goOn();
    await staging;
    const { shareOperationId } = await share;

    const content = await store.query(`SELECT ?o WHERE { GRAPH <${sharedGraphUri}> { ?s ?p ?o } }`);
    expect(content).toMatchObject({ bindings: [{ o: '"b"' }] });
    await expect(resolveKnowledgeAssetWorkspaceHead({
      store, graphManager: new GraphManager(store), contextGraphId: CONTEXT_GRAPH_ID, kaUal,
    })).resolves.toMatchObject({ shareOperationId });
  });
});

type Change = Partial<StageKnowledgeAssetSharedWorkingMemoryInputV1>;

async function createReusableOperation(
  overrides: Partial<StageKnowledgeAssetSharedWorkingMemoryInputV1> = {},
  externalSnapshots = false,
) {
  const store = new OxigraphStore();
  const graphManager = new GraphManager(store);
  const snapshots = new Map<string, Quad[]>();
  const snapshotStore = {
    putSnapshot: vi.fn<WorkspacePublicSnapshotStore['putSnapshot']>(async ({ digest, quads }) => {
      snapshots.set(digest, quads.map((quad) => ({ ...quad })));
      return { ref: digest, byteLength: 0 };
    }),
    getSnapshot: vi.fn<WorkspacePublicSnapshotStore['getSnapshot']>(async (digest) => snapshots.get(digest) ?? null),
  };
  const publisher = new DKGPublisher({
    store,
    chain: { chainId: 'none' } as never,
    eventBus: new TypedEventBus(),
    keypair: await generateEd25519Keypair(),
    ...(externalSnapshots ? { publicSnapshotStore: snapshotStore } : {}),
  });
  const input: StageKnowledgeAssetSharedWorkingMemoryInputV1 = {
    contextGraphId: CONTEXT_GRAPH_ID,
    kaUal: UAL,
    assertionVersion: VERSION,
    shareOperationId: 'queued-operation',
    quads: A,
    privateMerkleRoot: new Uint8Array(32).fill(7),
    privateTripleCount: 1,
    publisherPeerId: 'original-publisher',
    accessPolicy: 'ownerOnly',
    timestamp: new Date('2026-07-19T12:00:00.000Z'),
    ...overrides,
  };
  const staged = await publisher.stageKnowledgeAssetSharedWorkingMemoryV1(input);
  return {
    store,
    graphManager,
    publisher,
    snapshotStore,
    input,
    staged,
    headInput: { store, graphManager, contextGraphId: CONTEXT_GRAPH_ID, kaUal: UAL },
  };
}

function trackStoreWrites(store: OxigraphStore): () => void {
  const writes = ([
    'insert', 'delete', 'deleteByPattern', 'deleteByPatternWithoutCount',
    'createGraph', 'dropGraph', 'replaceGraph', 'replaceGraphAndSubject',
    'replaceSubject', 'deleteBySubjectPrefix', 'update',
  ] as const).map((method) => vi.spyOn(store, method));
  return () => {
    for (const write of writes) expect(write).not.toHaveBeenCalled();
  };
}

async function readGraphObjects(store: OxigraphStore, graph: string): Promise<string[]> {
  const result = await store.query(
    `CONSTRUCT { ?s ?p ?o } WHERE { GRAPH <${graph}> { ?s ?p ?o } }`,
  );
  if (result.type !== 'quads') throw new Error(`unexpected ${result.type} result`);
  return result.quads.map((quad) => quad.object).sort();
}
