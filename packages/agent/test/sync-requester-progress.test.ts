import { FrozenSharedMemoryManifestRun } from '../src/sync/requester/frozen-shared-memory-manifest.js';
import { describe, expect, it } from 'vitest';
import { SYSTEM_CONTEXT_GRAPHS, contextGraphWorkspaceMetaGraphUri, type OperationContext } from '@origintrail-official/dkg-core';
import { type Quad } from '@origintrail-official/dkg-storage';
import { runDurableSync, runDurableSyncDetailed, type DurableSyncCheckpointWrite, type DurableSyncFetchRequest, type DurableSyncStoreInsertRequest } from '../src/sync/requester/durable-sync.js';
import { uniformDurableSyncBudget } from './durable-sync-test-helpers.js';
import { workspacePublicQuadsDigest } from '@origintrail-official/dkg-publisher';
import { readPublicSnapshotWalkProgress, runSharedMemorySync, syncPublicSnapshotsForMeta } from '../src/sync/requester/shared-memory-sync.js';
import { createRecoveryExecutionAdmission } from '../src/sync/requester/recovery-execution-guard.js';
import { SyncPageAccumulationLimitError, type SyncPageResult } from '../src/sync/requester/page-fetch.js';
import { createUalOnlyExactAssetSelection } from '../src/sync/exact-assets.js';
import type { SyncPhase } from '../src/sync/auth/request-build.js';
import { UNRESTRICTED_SYNC_WORK } from '../src/sync/work-admission.js';

import {
  ctx,
  noop,
  pageResult,
  quad,
  sharedMemoryProcessResult,
  transportError,
} from './_helpers/sync-requester-fixtures.js';

function recorder<A extends unknown[], R>(impl: (...args: A) => R) {
  const calls: A[] = [];
  const fn = (...args: A): R => { calls.push(args); return impl(...args); };
  return Object.assign(fn, { calls });
}

function durableFetchRecorder(
  impl: (request: DurableSyncFetchRequest) => Promise<SyncPageResult>,
) {
  return recorder(impl);
}
const EXACT_UAL = 'did:dkg:base:84532/0x1111111111111111111111111111111111111111/7';
const MISSING_EXACT_UAL = 'did:dkg:base:84532/0x1111111111111111111111111111111111111111/8';

function deniedError(): Error & { syncDenied: boolean } {
  const err = new Error('access denied') as Error & { syncDenied: boolean };
  err.syncDenied = true;
  return err;
}

function durableProcessResult() {
  return {
    verifiedData: [] as Quad[],
    verifiedMeta: [] as Quad[],
    consumedUnpersistedMetaTriples: 0,
    totalFetchedDataQuads: 0,
    totalFetchedMetaQuads: 0,
    rejectedKcs: 0,
    emptyResponses: 1,
    metaOnlyResponses: 0,
    verifiedPrivateOnlyResponses: 0,
    dataRejectedMissingMeta: 0,
  };
}

describe('selected snapshot walk continuation', () => {
  it('does not attribute a short snapshot prefix to a later local yield', async () => {
    let canAdmit = true;
    const fetched: string[] = [];
    const result = await syncPublicSnapshotsForMeta({
      ctx,
      remotePeerId: 'peer-short-prefix',
      contextGraphId: 'cg-short-prefix',
      deadline: Number.MAX_SAFE_INTEGER,
      workAdmission: { ...UNRESTRICTED_SYNC_WORK, canAdmitWork: () => canAdmit },
      snapshotWalk: {
        entries: ['short', 'later'].map(ref => ({ snapshot: { ref, digest: ref, count: 1 }, reuse: false })),
      },
      publicSnapshotStore: {
        getSnapshot: async () => null,
        putSnapshot: async () => { throw new Error('Incomplete snapshots must not be stored'); },
      },
      fetchSyncPages: async (_ctx, _peer, cg, _swm, phase, _graph, _deadline, options) => {
        fetched.push(options!.snapshotRef!);
        canAdmit = false;
        return pageResult(cg, phase, { quads: [] });
      },
      deleteCheckpoint: () => {},
      setCheckpoint: () => {},
    });
    expect(fetched).toEqual(['short']);
    expect(result).toMatchObject({
      completed: false, localYield: true, localYieldFailedPhases: 0, missingCount: 2,
    });
  });

  it('skips an exact resolved prefix and spends the next slice on unresolved snapshots', async () => {
    const first = [quad('resolved-prefix')].map((row) => ({ ...row, graph: '' }));
    const second = [quad('next-unresolved')].map((row) => ({ ...row, graph: '' }));
    const firstDigest = workspacePublicQuadsDigest(first);
    const secondDigest = workspacePublicQuadsDigest(second);
    const snapshots = [
      { ref: firstDigest, digest: firstDigest, count: first.length },
      { ref: secondDigest, digest: secondDigest, count: second.length },
    ];
    const cacheReads: string[] = [];
    const fetchedRefs: string[] = [];
    const readyRefs: string[] = [];

    const result = await syncPublicSnapshotsForMeta({
      ctx,
      remotePeerId: 'peer-resume-prefix',
      contextGraphId: 'cg-resume-prefix',
      deadline: Date.now() + 60_000,
      workAdmission: UNRESTRICTED_SYNC_WORK,
      snapshotWalk: {
        entries: snapshots.map(snapshot => ({ snapshot, reuse: snapshot.ref === firstDigest })),
      },
      publicSnapshotStore: {
        getSnapshot: async (ref) => {
          cacheReads.push(ref);
          return null;
        },
        putSnapshot: async ({ digest }) => ({ ref: digest, byteLength: 1 }),
      },
      fetchSyncPages: async (
        _ctx,
        _peer,
        contextGraphId,
        _includeSharedMemory,
        phase,
        _graph,
        _deadline,
        options,
      ) => {
        expect(phase).toBe('snapshot');
        fetchedRefs.push(options!.snapshotRef!);
        return pageResult(contextGraphId, phase, { quads: second });
      },
      deleteCheckpoint: () => {},
      setCheckpoint: () => {},
      onSnapshotReady: async (snapshot) => { readyRefs.push(snapshot.ref); },
    });

    expect(cacheReads).toEqual([secondDigest]);
    expect(fetchedRefs).toEqual([secondDigest]);
    expect(readyRefs).toEqual([secondDigest]);
    expect(result).toMatchObject({
      readySnapshots: 2,
      totalSnapshots: 2,
      completed: true,
      missingCount: 0,
    });
  });

  it('starts at the first snapshot when a changed manifest has no retained resolution', async () => {
    const first = [quad('changed-manifest-first')].map((row) => ({ ...row, graph: '' }));
    const second = [quad('changed-manifest-second')].map((row) => ({ ...row, graph: '' }));
    const firstDigest = workspacePublicQuadsDigest(first);
    const secondDigest = workspacePublicQuadsDigest(second);
    const snapshots = [
      { ref: firstDigest, digest: firstDigest, count: first.length },
      { ref: secondDigest, digest: secondDigest, count: second.length },
    ];
    const fetchedRefs: string[] = [];

    const result = await syncPublicSnapshotsForMeta({
      ctx,
      remotePeerId: 'peer-changed-manifest',
      contextGraphId: 'cg-changed-manifest',
      deadline: Date.now() + 60_000,
      workAdmission: UNRESTRICTED_SYNC_WORK,
      snapshotWalk: {
        entries: snapshots.map(snapshot => ({ snapshot, reuse: false })),
      },
      publicSnapshotStore: {
        getSnapshot: async () => null,
        putSnapshot: async ({ digest }) => ({ ref: digest, byteLength: 1 }),
      },
      fetchSyncPages: async (
        _ctx,
        _peer,
        contextGraphId,
        _includeSharedMemory,
        phase,
        _graph,
        _deadline,
        options,
      ) => {
        const ref = options!.snapshotRef!;
        fetchedRefs.push(ref);
        return pageResult(contextGraphId, phase, {
          quads: ref === firstDigest ? first : second,
        });
      },
      deleteCheckpoint: () => {},
      setCheckpoint: () => {},
    });

    expect(fetchedRefs).toEqual([firstDigest, secondDigest]);
    expect(result).toMatchObject({
      readySnapshots: 2,
      totalSnapshots: 2,
      completed: true,
      missingCount: 0,
    });
  });
});

describe('a failing step of the snapshot walk carries the walk\'s progress out', () => {
  const entry = (ref: string, reuse: boolean, count = 1) => ({ snapshot: { ref, digest: ref, count }, reuse });
  const written = [{ ...quad('written'), graph: '' }];
  const writtenDigest = workspacePublicQuadsDigest(written);
  /** A store whose existence probe (the reuse step) fails for `failing` and finds every other snapshot present. */
  const storeProbing = (failing: string, failure: Error, probes: string[] = []) => ({
    getSnapshot: async () => null,
    putSnapshot: async ({ digest }: { digest: string }) => ({ ref: digest, byteLength: 1 }),
    lifecycle: {
      finalizedCleanupEnabled: false as const,
      snapshotExists: async (ref: string) => {
        probes.push(ref);
        if (ref === failing) throw failure;
        return true;
      },
      markPublished: async () => {},
    },
  });
  const walk = (
    publicSnapshotStore: Parameters<typeof syncPublicSnapshotsForMeta>[0]['publicSnapshotStore'],
    entries: ReturnType<typeof entry>[],
    options: {
      executionBoundary?: ReturnType<typeof createRecoveryExecutionAdmission>;
      workAdmission?: typeof UNRESTRICTED_SYNC_WORK;
      /** Collects the ref of every snapshot the walk asked the transport for. */
      fetched?: string[];
    } = {},
  ) => syncPublicSnapshotsForMeta({
    ctx,
    remotePeerId: 'peer-throwing-step',
    contextGraphId: 'cg-throwing-step',
    deadline: Date.now() + 60_000,
    workAdmission: options.workAdmission ?? UNRESTRICTED_SYNC_WORK,
    snapshotWalk: { entries },
    publicSnapshotStore,
    ...(options.executionBoundary ? { executionBoundary: options.executionBoundary } : {}),
    fetchSyncPages: async (_ctx, _peer, contextGraphId, _swm, phase, _graph, _deadline, fetchOptions) => {
      options.fetched?.push(fetchOptions!.snapshotRef!);
      return pageResult(contextGraphId, phase, { quads: written });
    },
    deleteCheckpoint: () => {},
    setCheckpoint: () => {},
  });
  const rejection = async (run: Promise<unknown>): Promise<unknown> => {
    try { await run; } catch (error) { return error; }
    throw new Error('expected the walk to reject');
  };

  it('carries the progress out of an existence probe that throws on the second of two reuse entries', async () => {
    const failure = Object.assign(new Error('too many open files'), { code: 'EMFILE' });
    const error = await rejection(walk(storeProbing('second', failure), [entry('first', true), entry('second', true)]));
    expect(error).toBe(failure);
    expect(readPublicSnapshotWalkProgress(error)).toEqual({
      readySnapshots: 1, totalSnapshots: 2, missingCount: 1, missingSample: ['second'],
    });
  });

  it('reports the same progress for a store write that throws after a reused entry (the step that already did)', async () => {
    const failure = new Error('disk full');
    const store = { ...storeProbing('none', failure), putSnapshot: async (): Promise<never> => { throw failure; } };
    const error = await rejection(walk(store, [entry('first', true), { snapshot: { ref: writtenDigest, digest: writtenDigest, count: 1 }, reuse: false }]));
    expect(error).toBe(failure);
    expect(readPublicSnapshotWalkProgress(error)).toEqual({
      readySnapshots: 1, totalSnapshots: 2, missingCount: 1, missingSample: [writtenDigest],
    });
  });

  it('counts the failed entry and every one after it as unresolved, and probes none of the later ones', async () => {
    const probes: string[] = [];
    const error = await rejection(walk(storeProbing('second', new Error('probe failed'), probes),
      [entry('first', true), entry('second', true), entry('third', true)]));
    expect(probes).toEqual(['first', 'second']);
    expect(readPublicSnapshotWalkProgress(error)).toEqual({
      readySnapshots: 1, totalSnapshots: 3, missingCount: 2, missingSample: ['second', 'third'],
    });
  });

  /** An execution boundary that can be revoked mid-step; once revoked, `assertCurrent` throws `revoked`. */
  const revocable = () => {
    const revoked = new Error('recovery revoked');
    let current = true;
    const executionBoundary = createRecoveryExecutionAdmission({
      signal: new AbortController().signal,
      assertCurrent: () => { if (!current) throw revoked; },
    });
    return { revoked, revoke: () => { current = false; }, executionBoundary };
  };

  it('lets a revoked boundary win over a failing probe, with no progress attached', async () => {
    const { revoked, revoke, executionBoundary } = revocable();
    const store = storeProbing('second', new Error('probe failed'));
    const probe = store.lifecycle.snapshotExists;
    store.lifecycle.snapshotExists = async ref => {
      // The boundary is revoked while the second probe is in flight.
      if (ref === 'second') revoke();
      return probe(ref);
    };
    const error = await rejection(walk(store, [entry('first', true), entry('second', true)], { executionBoundary }));
    expect(error).toBe(revoked);
    expect(readPublicSnapshotWalkProgress(error)).toBeUndefined();
  });

  it('reports a boundary revoked during a probe that succeeds as the revocation, with no progress attached', async () => {
    const { revoked, revoke, executionBoundary } = revocable();
    const store = storeProbing('none', new Error('unused'));
    const probe = store.lifecycle.snapshotExists;
    store.lifecycle.snapshotExists = async ref => {
      if (ref === 'second') revoke();
      return probe(ref);
    };
    const error = await rejection(walk(store, [entry('first', true), entry('second', true)], { executionBoundary }));
    expect(error).toBe(revoked);
    expect(readPublicSnapshotWalkProgress(error)).toBeUndefined();
  });

  it('lets a revoked boundary win over a failing store write, with no progress attached', async () => {
    const { revoked, revoke, executionBoundary } = revocable();
    const store = {
      ...storeProbing('none', new Error('unused')),
      // The boundary is revoked while the write is in flight, which then fails on its own.
      putSnapshot: async (): Promise<never> => { revoke(); throw new Error('disk full'); },
    };
    const error = await rejection(walk(store, [entry('first', true), entry(writtenDigest, false)], { executionBoundary }));
    expect(error).toBe(revoked);
    expect(readPublicSnapshotWalkProgress(error)).toBeUndefined();
  });

  describe('reuse comes before the work-admission check', () => {
    const spent = { ...UNRESTRICTED_SYNC_WORK, canAdmitWork: () => false };
    /** A store whose existence probe finds nothing: the file is gone. */
    const storeAbsent = (probes: string[] = []) => {
      const store = storeProbing('none', new Error('unused'));
      return {
        ...store,
        lifecycle: { ...store.lifecycle, snapshotExists: async (ref: string): Promise<boolean> => { probes.push(ref); return false; } },
      };
    };

    it('counts every reusable entry as ready while this pass\'s allowance is spent, without spending any work', async () => {
      const probes: string[] = [];
      const fetched: string[] = [];
      const result = await walk(storeProbing('none', new Error('unused'), probes),
        [entry('first', true), entry('second', true)], { workAdmission: spent, fetched });
      expect(probes).toEqual(['first', 'second']);
      expect(fetched).toEqual([]);
      expect(result).toMatchObject({ readySnapshots: 2, totalSnapshots: 2, missingCount: 0, completed: true });
      expect(result.localYield).toBeUndefined();
    });

    it('yields at the first entry that needs work, after the reused entries before it', async () => {
      const probes: string[] = [];
      const fetched: string[] = [];
      const result = await walk(storeProbing('none', new Error('unused'), probes),
        [entry('first', true), entry(writtenDigest, false), entry('third', true)], { workAdmission: spent, fetched });
      expect(probes).toEqual(['first']);
      expect(fetched).toEqual([]);
      expect(result).toMatchObject({
        readySnapshots: 1, totalSnapshots: 3, missingCount: 2, missingSample: [writtenDigest, 'third'],
        completed: false, localYield: true,
      });
    });

    it('falls through to the normal fetch path when the reuse probe finds the file absent', async () => {
      const probes: string[] = [];
      const fetched: string[] = [];
      const result = await walk(storeAbsent(probes), [entry(writtenDigest, true)], { fetched });
      expect(probes).toEqual([writtenDigest]);
      expect(fetched).toEqual([writtenDigest]);
      expect(result).toMatchObject({ readySnapshots: 1, completedPhases: 1, missingCount: 0, completed: true });
    });

    it('holds an entry whose file is absent to the work-admission check, as a local yield and not a failure', async () => {
      const fetched: string[] = [];
      const result = await walk(storeAbsent(), [entry(writtenDigest, true)], { workAdmission: spent, fetched });
      expect(fetched).toEqual([]);
      expect(result).toMatchObject({
        readySnapshots: 0, totalSnapshots: 1, missingCount: 1, missingSample: [writtenDigest],
        completed: false, localYield: true,
      });
    });
  });
});

describe('sync requester progress accounting', () => {
  it.each(['data', 'meta'] as const)(
    'rejects RFC-64 control graphs returned in verified %s before insert',
    async (verifiedPhase) => {
    const contextGraphId = 'rfc64-control-boundary';
    const controlQuad = {
      ...quad('urn:dkg:sync:applied-cg:test'),
      graph: `did:dkg:context-graph:${contextGraphId}/_sync/applied-cg`,
    };
    const storeInsert = recorder(async () => {});

    const summary = await runDurableSync({
      ctx,
      remotePeerId: 'peer-legacy',
      contextGraphIds: [contextGraphId],
      durableSyncBudget: uniformDurableSyncBudget(() => Date.now() + 60_000),
      fetchSyncPages: async ({ phase }) => pageResult(contextGraphId, phase, {
        quads: phase === 'data' ? [controlQuad] : [],
      }),
      processDurableBatchInWorker: async () => ({
        ...durableProcessResult(),
        emptyResponses: 0,
        verifiedData: verifiedPhase === 'data' ? [controlQuad] : [],
        verifiedMeta: verifiedPhase === 'meta' ? [controlQuad] : [],
        totalFetchedDataQuads: verifiedPhase === 'data' ? 1 : 0,
        totalFetchedMetaQuads: verifiedPhase === 'meta' ? 1 : 0,
      }),
      storeInsert,
      deleteCheckpoint: () => {},
      setCheckpoint: () => {},
      logInfo: noop,
      logWarn: noop,
      logDebug: noop,
    });

    expect(storeInsert.calls).toHaveLength(0);
    expect(summary.insertedTriples).toBe(0);
    expect(summary.failedPhases).toBe(1);
    },
  );

  it('does not count a denied durable graph but counts the subsequent clean-empty graph', async () => {
    const deniedCgs: string[] = [];
    const fetchSyncPages = durableFetchRecorder(async ({
      contextGraphId,
      phase,
    }) => {
      if (contextGraphId === 'pending-join') throw deniedError();
      return pageResult(contextGraphId, phase);
    });

    const summary = await runDurableSync({
      ctx,
      remotePeerId: 'peer-a',
      contextGraphIds: ['pending-join', 'open-cg'],
      onAccessDenied: (cg) => deniedCgs.push(cg),
      durableSyncBudget: uniformDurableSyncBudget(() => Date.now() + 60_000),
      fetchSyncPages,
      processDurableBatchInWorker: async () => durableProcessResult(),
      storeInsert: async () => {},
      deleteCheckpoint: () => {},
      setCheckpoint: () => {},
      logInfo: noop,
      logWarn: noop,
      logDebug: noop,
    });

    expect(deniedCgs).toEqual(['pending-join']);
    expect(summary.deniedPhases).toBe(1);
    expect(summary.failedPeers).toBe(0);
    expect(summary.completedPhases).toBe(2);
    expect(fetchSyncPages.calls).toContainEqual([
      expect.objectContaining({
        ctx,
        remotePeerId: 'peer-a',
        contextGraphId: 'open-cg',
        phase: 'meta',
        graphUri: expect.any(String),
        fetchContext: expect.objectContaining({
          deadline: expect.any(Number),
        }),
      }),
    ]);
  });

  it('does not count a transport-failed durable graph but counts the subsequent clean-empty graph', async () => {
    const fetchSyncPages = durableFetchRecorder(async ({
      contextGraphId,
      phase,
    }) => {
      if (contextGraphId === 'shed-cg') throw transportError('sync responder busy');
      return pageResult(contextGraphId, phase);
    });

    const summary = await runDurableSync({
      ctx,
      remotePeerId: 'peer-a',
      contextGraphIds: ['shed-cg', 'next-cg'],
      durableSyncBudget: uniformDurableSyncBudget(() => Date.now() + 60_000),
      fetchSyncPages,
      processDurableBatchInWorker: async () => durableProcessResult(),
      storeInsert: async () => {},
      deleteCheckpoint: () => {},
      setCheckpoint: () => {},
      logInfo: noop,
      logWarn: noop,
      logDebug: noop,
    });

    expect(summary.failedPeers).toBe(1);
    expect(summary.failedPhases).toBe(0);
    expect(summary.deniedPhases).toBe(0);
    expect(summary.completedPhases).toBe(2);
    expect(fetchSyncPages.calls).toContainEqual([
      expect.objectContaining({
        ctx,
        remotePeerId: 'peer-a',
        contextGraphId: 'next-cg',
        phase: 'data',
        graphUri: expect.any(String),
        fetchContext: expect.objectContaining({
          deadline: expect.any(Number),
        }),
      }),
    ]);
  });

  it('counts multiple durable context-graph failures as one failed peer', async () => {
    const fetchSyncPages = durableFetchRecorder(async ({
      contextGraphId,
      phase,
    }) => {
      if (contextGraphId.startsWith('fail-')) throw transportError(`sync responder busy for ${contextGraphId}`);
      return pageResult(contextGraphId, phase);
    });

    const summary = await runDurableSync({
      ctx,
      remotePeerId: 'peer-a',
      contextGraphIds: ['fail-one', 'fail-two', 'next-cg'],
      durableSyncBudget: uniformDurableSyncBudget(() => Date.now() + 60_000),
      fetchSyncPages,
      processDurableBatchInWorker: async () => durableProcessResult(),
      storeInsert: async () => {},
      deleteCheckpoint: () => {},
      setCheckpoint: () => {},
      logInfo: noop,
      logWarn: noop,
      logDebug: noop,
    });

    expect(summary.failedPeers).toBe(1);
    expect(summary.failedPhases).toBe(0);
    expect(summary.deniedPhases).toBe(0);
    expect(summary.completedPhases).toBe(2);
    expect(fetchSyncPages.calls).toContainEqual([
      expect.objectContaining({
        ctx,
        remotePeerId: 'peer-a',
        contextGraphId: 'next-cg',
        phase: 'data',
        graphUri: expect.any(String),
        fetchContext: expect.objectContaining({
          deadline: expect.any(Number),
        }),
      }),
    ]);
  });

  it('does not count a verification-failed durable graph but counts the subsequent clean-empty graph', async () => {
    const phases: string[] = [];
    const fetchSyncPages = durableFetchRecorder(async ({
      contextGraphId,
      phase,
    }) => pageResult(contextGraphId, phase, {
      quads: phase === 'data' && contextGraphId === 'verify-fails'
        ? [quad(contextGraphId)]
        : [],
    }));

    const summary = await runDurableSync({
      ctx,
      remotePeerId: 'peer-a',
      contextGraphIds: ['verify-fails', 'next-cg'],
      onPhase: (phase, status) => phases.push(`${phase}:${status}`),
      durableSyncBudget: uniformDurableSyncBudget(() => Date.now() + 60_000),
      fetchSyncPages,
      processDurableBatchInWorker: async (dataQuads) => {
        if (dataQuads.some((q) => q.subject === 'verify-fails')) {
          throw new Error('verification failed');
        }
        return durableProcessResult();
      },
      storeInsert: async () => {},
      deleteCheckpoint: () => {},
      setCheckpoint: () => {},
      logInfo: noop,
      logWarn: noop,
      logDebug: noop,
    });

    expect(summary.failedPeers).toBe(0);
    expect(summary.failedPhases).toBe(1);
    expect(summary.deniedPhases).toBe(0);
    expect(summary.completedPhases).toBe(2);
    expect(fetchSyncPages.calls).toContainEqual([
      expect.objectContaining({
        ctx,
        remotePeerId: 'peer-a',
        contextGraphId: 'next-cg',
        phase: 'data',
        graphUri: expect.any(String),
        fetchContext: expect.objectContaining({
          deadline: expect.any(Number),
        }),
      }),
    ]);
    expect(phases.slice(0, 4)).toEqual(['fetch:start', 'fetch:end', 'verify:start', 'verify:end']);
  });

  it('does not count a store-failed durable graph but counts the subsequent clean-empty graph', async () => {
    const fetchSyncPages = durableFetchRecorder(async ({
      contextGraphId,
      phase,
    }) => pageResult(contextGraphId, phase, {
      quads: phase === 'data' && contextGraphId === 'store-fails'
        ? [quad(contextGraphId)]
        : [],
    }));

    const summary = await runDurableSync({
      ctx,
      remotePeerId: 'peer-a',
      contextGraphIds: ['store-fails', 'next-cg'],
      durableSyncBudget: uniformDurableSyncBudget(() => Date.now() + 60_000),
      fetchSyncPages,
      processDurableBatchInWorker: async (dataQuads) => ({
        ...durableProcessResult(),
        emptyResponses: dataQuads.length === 0 ? 1 : 0,
        verifiedData: dataQuads,
        totalFetchedDataQuads: dataQuads.length,
      }),
      storeInsert: async ({ quads }) => {
        if (quads.some((q) => q.subject === 'store-fails')) {
          throw new Error('store unavailable');
        }
      },
      deleteCheckpoint: () => {},
      setCheckpoint: () => {},
      logInfo: noop,
      logWarn: noop,
      logDebug: noop,
    });

    expect(summary.failedPeers).toBe(0);
    expect(summary.failedPhases).toBe(1);
    expect(summary.insertedDataTriples).toBe(0);
    expect(summary.completedPhases).toBe(2);
    expect(fetchSyncPages.calls).toContainEqual([
      expect.objectContaining({
        ctx,
        remotePeerId: 'peer-a',
        contextGraphId: 'next-cg',
        phase: 'data',
        graphUri: expect.any(String),
        fetchContext: expect.objectContaining({
          deadline: expect.any(Number),
        }),
      }),
    ]);
  });

  it('counts both clean zero-offset empty durable phases as complete', async () => {
    const summary = await runDurableSync({
      ctx,
      remotePeerId: 'peer-a',
      contextGraphIds: ['empty-cg'],
      durableSyncBudget: uniformDurableSyncBudget(() => Date.now() + 60_000),
      fetchSyncPages: async ({ contextGraphId, phase }) => (
        pageResult(contextGraphId, phase)
      ),
      processDurableBatchInWorker: async () => durableProcessResult(),
      storeInsert: async () => {},
      deleteCheckpoint: () => {},
      setCheckpoint: () => {},
      logInfo: noop,
      logWarn: noop,
      logDebug: noop,
    });

    expect(summary.completedPhases).toBe(2);
    expect(summary.checkpointAdvances).toBe(0);
  });

  it('counts resumed durable completion as progress without advancing the checkpoint', async () => {
    const summary = await runDurableSync({
      ctx,
      remotePeerId: 'peer-a',
      contextGraphIds: ['resumed-cg'],
      // Full rootless snapshots now require a fresh, complete META manifest
      // before DATA. Exercise phase-level progress accounting on the delta
      // path, where independent resumed META/DATA cursors remain valid.
      sinceBatchIdFor: () => 'progress-cursor',
      durableSyncBudget: uniformDurableSyncBudget(() => Date.now() + 60_000),
      fetchSyncPages: async ({ contextGraphId, phase }) => (
        pageResult(contextGraphId, phase, { resumedFromOffset: 500, nextOffset: 500 })
      ),
      processDurableBatchInWorker: async () => durableProcessResult(),
      storeInsert: async () => {},
      deleteCheckpoint: () => {},
      setCheckpoint: () => {},
      logInfo: noop,
      logWarn: noop,
      logDebug: noop,
    });

    expect(summary.resumedPhases).toBe(2);
    expect(summary.completedPhases).toBe(2);
    expect(summary.checkpointAdvances).toBe(0);
  });

  it('counts only the clean-empty durable phase when its sibling times out', async () => {
    const setCheckpoint = recorder((_key: string, _checkpoint: DurableSyncCheckpointWrite) => {});
    const deleteCheckpoint = recorder((_key: string) => {});
    const fetchSyncPages = durableFetchRecorder(async ({
      contextGraphId,
      phase,
    }) => phase === 'data'
      ? pageResult(contextGraphId, phase, { completed: false, timedOut: true, nextOffset: 500 })
      : pageResult(contextGraphId, phase));

    const summary = await runDurableSync({
      ctx,
      remotePeerId: 'peer-a',
      contextGraphIds: ['large-cg'],
      durableSyncBudget: uniformDurableSyncBudget(() => Date.now() + 60_000),
      fetchSyncPages,
      processDurableBatchInWorker: async () => durableProcessResult(),
      storeInsert: async () => {},
      deleteCheckpoint,
      setCheckpoint,
      logInfo: noop,
      logWarn: noop,
      logDebug: noop,
    });

    expect(summary.timedOutPhases).toBe(1);
    expect(summary.completedPhases).toBe(1);
    expect(summary.checkpointAdvances).toBe(1);
    expect(deleteCheckpoint.calls).toContainEqual(['large-cg:meta']);
    expect(setCheckpoint.calls).toContainEqual([
      'large-cg:data',
      { offset: 500, responderSessionOffset: undefined },
    ]);
  });

  it('does not report durable checkpoint progress when data is rejected for missing meta', async () => {
    const setCheckpoint = recorder((_key: string, _checkpoint: DurableSyncCheckpointWrite) => {});
    const deleteCheckpoint = recorder((_key: string) => {});
    const fetchSyncPages = durableFetchRecorder(async ({
      contextGraphId,
      phase,
    }) => pageResult(contextGraphId, phase, {
      nextOffset: phase === 'data' ? 500 : 5,
    }));

    const summary = await runDurableSync({
      ctx,
      remotePeerId: 'peer-a',
      contextGraphIds: ['missing-meta-cg'],
      durableSyncBudget: uniformDurableSyncBudget(() => Date.now() + 60_000),
      fetchSyncPages,
      processDurableBatchInWorker: async () => ({
        ...durableProcessResult(),
        emptyResponses: 0,
        dataRejectedMissingMeta: 1,
      }),
      storeInsert: async () => {},
      deleteCheckpoint,
      setCheckpoint,
      logInfo: noop,
      logWarn: noop,
      logDebug: noop,
    });

    expect(summary.dataRejectedMissingMeta).toBe(1);
    expect(summary.completedPhases).toBe(0);
    expect(summary.checkpointAdvances).toBe(0);
    expect(deleteCheckpoint.calls).toEqual([]);
    expect(setCheckpoint.calls).toEqual([]);
  });

  it('does not advance durable checkpoints when integrity verification rejects a KA', async () => {
    const storeInsert = recorder(async (_request: DurableSyncStoreInsertRequest) => {});
    const setCheckpoint = recorder((_key: string, _checkpoint: DurableSyncCheckpointWrite) => {});
    const deleteCheckpoint = recorder((_key: string) => {});
    const logWarn = recorder((_ctx: OperationContext, _message: string) => {});
    const fetchSyncPages = durableFetchRecorder(async ({
      contextGraphId,
      phase,
    }) => pageResult(contextGraphId, phase, {
      nextOffset: phase === 'data' ? 500 : 5,
    }));

    const summary = await runDurableSync({
      ctx,
      remotePeerId: 'peer-a',
      contextGraphIds: ['rejected-integrity-cg'],
      durableSyncBudget: uniformDurableSyncBudget(() => Date.now() + 60_000),
      fetchSyncPages,
      processDurableBatchInWorker: async () => ({
        ...durableProcessResult(),
        emptyResponses: 0,
        rejectedKcs: 1,
        totalFetchedDataQuads: 500,
        totalFetchedMetaQuads: 5,
      }),
      storeInsert,
      deleteCheckpoint,
      setCheckpoint,
      logInfo: noop,
      logWarn,
      logDebug: noop,
    });

    expect(summary.rejectedKcs).toBe(1);
    expect(summary.completedPhases).toBe(0);
    expect(summary.checkpointAdvances).toBe(0);
    expect(storeInsert.calls).toEqual([]);
    expect(deleteCheckpoint.calls).toEqual([]);
    expect(setCheckpoint.calls).toEqual([]);
    expect(logWarn.calls).toContainEqual([
      ctx,
      expect.stringContaining('failed durable integrity verification'),
    ]);
  });

  it('advances only the durable meta checkpoint after storing metadata-only responses', async () => {
    const metaQuad = quad('meta-only-meta');
    const storeInsert = recorder(async (_request: DurableSyncStoreInsertRequest) => {});
    const setCheckpoint = recorder((_key: string, _checkpoint: DurableSyncCheckpointWrite) => {});
    const deleteCheckpoint = recorder((_key: string) => {});
    const fetchSyncPages = durableFetchRecorder(async ({
      contextGraphId,
      phase,
    }) => phase === 'meta'
      ? pageResult(contextGraphId, phase, { nextOffset: 5, completed: false, timedOut: true })
      : pageResult(contextGraphId, phase));

    const summary = await runDurableSync({
      ctx,
      remotePeerId: 'peer-a',
      contextGraphIds: ['meta-only-cg'],
      sinceBatchIdFor: () => 'meta-only-cursor',
      durableSyncBudget: uniformDurableSyncBudget(() => Date.now() + 60_000),
      fetchSyncPages,
      processDurableBatchInWorker: async () => ({
        ...durableProcessResult(),
        emptyResponses: 0,
        metaOnlyResponses: 1,
        verifiedMeta: [metaQuad],
        totalFetchedMetaQuads: 1,
      }),
      storeInsert,
      deleteCheckpoint,
      setCheckpoint,
      logInfo: noop,
      logWarn: noop,
      logDebug: noop,
    });

    expect(summary.metaOnlyResponses).toBe(1);
    expect(summary.insertedMetaTriples).toBe(1);
    expect(summary.completedPhases).toBe(0);
    expect(summary.checkpointAdvances).toBe(0);
    expect(storeInsert.calls).toHaveLength(1);
    expect(storeInsert.calls[0]![0].quads).toEqual([metaQuad]);
    expect(storeInsert.calls[0]![0]).toHaveProperty('signal', undefined);
    expect(deleteCheckpoint.calls).toEqual([]);
    expect(setCheckpoint.calls).toHaveLength(1);
    expect(setCheckpoint.calls).toContainEqual([
      'meta-only-cg:meta',
      { offset: 5, responderSessionOffset: undefined },
    ]);
  });

  it('advances the meta cursor when every fetched metadata row was deliberately discarded', async () => {
    const setCheckpoint = recorder((_key: string, _checkpoint: DurableSyncCheckpointWrite) => {});
    const deleteCheckpoint = recorder((_key: string) => {});
    const storeInsert = recorder(async (_request: DurableSyncStoreInsertRequest) => {});
    const fetchSyncPages = durableFetchRecorder(async ({
      contextGraphId,
      phase,
    }) => phase === 'meta'
      ? pageResult(contextGraphId, phase, { nextOffset: 3, completed: false })
      : pageResult(contextGraphId, phase));

    const summary = await runDurableSync({
      ctx,
      remotePeerId: 'peer-a',
      contextGraphIds: ['discarded-controls'],
      sinceBatchIdFor: () => 'discarded-controls-cursor',
      durableSyncBudget: uniformDurableSyncBudget(() => Date.now() + 60_000),
      fetchSyncPages,
      processDurableBatchInWorker: async () => ({
        ...durableProcessResult(),
        emptyResponses: 0,
        metaOnlyResponses: 1,
        // Pure-sync-control page: worker aggregates 3 discarded controls into
        // consumedUnpersistedMetaTriples. Regression guard for the shipped path.
        consumedUnpersistedMetaTriples: 3,
        totalFetchedMetaQuads: 3,
      }),
      storeInsert,
      deleteCheckpoint,
      setCheckpoint,
      logInfo: noop,
      logWarn: noop,
      logDebug: noop,
    });

    expect(summary.metaOnlyResponses).toBe(1);
    expect(summary.checkpointAdvances).toBe(0);
    expect(storeInsert.calls).toEqual([]);
    expect(deleteCheckpoint.calls).toEqual([]);
    expect(setCheckpoint.calls).toEqual([[
      'discarded-controls:meta',
      { offset: 3, responderSessionOffset: undefined },
    ]]);
  });

  it('keeps the meta cursor pinned when discarded rows do not account for the whole page', async () => {
    const setCheckpoint = recorder((_key: string, _checkpoint: DurableSyncCheckpointWrite) => {});
    const deleteCheckpoint = recorder((_key: string) => {});
    const fetchSyncPages = durableFetchRecorder(async ({
      contextGraphId,
      phase,
    }) => phase === 'meta'
      ? pageResult(contextGraphId, phase, { nextOffset: 3, completed: false })
      : pageResult(contextGraphId, phase));

    await runDurableSync({
      ctx,
      remotePeerId: 'peer-a',
      contextGraphIds: ['partially-discarded-controls'],
      durableSyncBudget: uniformDurableSyncBudget(() => Date.now() + 60_000),
      fetchSyncPages,
      processDurableBatchInWorker: async () => ({
        ...durableProcessResult(),
        emptyResponses: 0,
        metaOnlyResponses: 1,
        consumedUnpersistedMetaTriples: 2,
        totalFetchedMetaQuads: 3,
      }),
      storeInsert: async () => {},
      deleteCheckpoint,
      setCheckpoint,
      logInfo: noop,
      logWarn: noop,
      logDebug: noop,
    });

    expect(deleteCheckpoint.calls).toEqual([]);
    expect(setCheckpoint.calls).toEqual([]);
  });

  it('advances the meta cursor when the whole page is non-IRI subjects dropped at ingest (#1921)', async () => {
    // All-non-IRI metadata-only page: the worker aggregates every dropped row
    // into consumedUnpersistedMetaTriples === totalFetchedMetaQuads and no meta
    // is persisted. The requester must still advance the meta cursor (the rows
    // were deliberately consumed) or durable sync pins on the same poisoned page.
    const setCheckpoint = recorder((_key: string, _checkpoint: DurableSyncCheckpointWrite) => {});
    const deleteCheckpoint = recorder((_key: string) => {});
    const storeInsert = recorder(async (_request: DurableSyncStoreInsertRequest) => {});
    const fetchSyncPages = durableFetchRecorder(async ({
      contextGraphId,
      phase,
    }) => phase === 'meta'
      ? pageResult(contextGraphId, phase, { nextOffset: 3, completed: false })
      : pageResult(contextGraphId, phase));

    const summary = await runDurableSync({
      ctx,
      remotePeerId: 'peer-a',
      contextGraphIds: ['discarded-non-iri'],
      sinceBatchIdFor: () => 'discarded-non-iri-cursor',
      durableSyncBudget: uniformDurableSyncBudget(() => Date.now() + 60_000),
      fetchSyncPages,
      processDurableBatchInWorker: async () => ({
        ...durableProcessResult(),
        emptyResponses: 0,
        metaOnlyResponses: 1,
        consumedUnpersistedMetaTriples: 3,
        totalFetchedMetaQuads: 3,
      }),
      storeInsert,
      deleteCheckpoint,
      setCheckpoint,
      logInfo: noop,
      logWarn: noop,
      logDebug: noop,
    });

    expect(summary.metaOnlyResponses).toBe(1);
    expect(summary.checkpointAdvances).toBe(0);
    expect(storeInsert.calls).toEqual([]);
    expect(deleteCheckpoint.calls).toEqual([]);
    expect(setCheckpoint.calls).toEqual([[
      'discarded-non-iri:meta',
      { offset: 3, responderSessionOffset: undefined },
    ]]);
  });

  it('advances the meta cursor when a mixed page is fully discarded by controls + non-IRI drops (#1921)', async () => {
    // A mixed all-discarded page (some unverified controls + some non-IRI rows):
    // the worker sums both reasons into consumedUnpersistedMetaTriples === the
    // fetched total, so the requester advances the cursor rather than pinning.
    const setCheckpoint = recorder((_key: string, _checkpoint: DurableSyncCheckpointWrite) => {});
    const deleteCheckpoint = recorder((_key: string) => {});
    const storeInsert = recorder(async (_request: DurableSyncStoreInsertRequest) => {});
    const fetchSyncPages = durableFetchRecorder(async ({
      contextGraphId,
      phase,
    }) => phase === 'meta'
      ? pageResult(contextGraphId, phase, { nextOffset: 3, completed: false })
      : pageResult(contextGraphId, phase));

    const summary = await runDurableSync({
      ctx,
      remotePeerId: 'peer-a',
      contextGraphIds: ['discarded-mixed'],
      sinceBatchIdFor: () => 'discarded-mixed-cursor',
      durableSyncBudget: uniformDurableSyncBudget(() => Date.now() + 60_000),
      fetchSyncPages,
      processDurableBatchInWorker: async () => ({
        ...durableProcessResult(),
        emptyResponses: 0,
        metaOnlyResponses: 1,
        consumedUnpersistedMetaTriples: 3,
        totalFetchedMetaQuads: 3,
      }),
      storeInsert,
      deleteCheckpoint,
      setCheckpoint,
      logInfo: noop,
      logWarn: noop,
      logDebug: noop,
    });

    expect(summary.metaOnlyResponses).toBe(1);
    expect(storeInsert.calls).toEqual([]);
    expect(deleteCheckpoint.calls).toEqual([]);
    expect(setCheckpoint.calls).toEqual([[
      'discarded-mixed:meta',
      { offset: 3, responderSessionOffset: undefined },
    ]]);
  });

  it('deletes only the durable meta checkpoint after completing metadata-only responses', async () => {
    const metaQuad = quad('meta-only-complete-meta');
    const storeInsert = recorder(async (_request: DurableSyncStoreInsertRequest) => {});
    const setCheckpoint = recorder((_key: string, _checkpoint: DurableSyncCheckpointWrite) => {});
    const deleteCheckpoint = recorder((_key: string) => {});
    const fetchSyncPages = durableFetchRecorder(async ({
      contextGraphId,
      phase,
    }) => pageResult(contextGraphId, phase, {
      nextOffset: phase === 'meta' ? 5 : 0,
    }));

    const summary = await runDurableSync({
      ctx,
      remotePeerId: 'peer-a',
      contextGraphIds: ['meta-only-complete'],
      durableSyncBudget: uniformDurableSyncBudget(() => Date.now() + 60_000),
      fetchSyncPages,
      processDurableBatchInWorker: async () => ({
        ...durableProcessResult(),
        emptyResponses: 0,
        metaOnlyResponses: 1,
        verifiedMeta: [metaQuad],
        totalFetchedMetaQuads: 1,
      }),
      storeInsert,
      deleteCheckpoint,
      setCheckpoint,
      logInfo: noop,
      logWarn: noop,
      logDebug: noop,
    });

    expect(summary.metaOnlyResponses).toBe(1);
    expect(summary.insertedMetaTriples).toBe(1);
    expect(summary.completedPhases).toBe(0);
    expect(summary.checkpointAdvances).toBe(0);
    expect(storeInsert.calls).toHaveLength(1);
    expect(storeInsert.calls[0]![0].quads).toEqual([metaQuad]);
    expect(storeInsert.calls[0]![0]).toHaveProperty('signal', undefined);
    expect(deleteCheckpoint.calls).toHaveLength(1);
    expect(deleteCheckpoint.calls).toContainEqual(['meta-only-complete:meta']);
    expect(setCheckpoint.calls).toEqual([]);
  });

  it('stores verified private-only metadata and advances both durable checkpoints cleanly', async () => {
    const metaQuad = quad('verified-private-only-meta');
    const storeInsert = recorder(async (_request: DurableSyncStoreInsertRequest) => {});
    const setCheckpoint = recorder((_key: string, _checkpoint: DurableSyncCheckpointWrite) => {});
    const deleteCheckpoint = recorder((_key: string) => {});
    const fetchSyncPages = durableFetchRecorder(async ({
      contextGraphId,
      phase,
    }) => pageResult(contextGraphId, phase, {
      quads: phase === 'meta' ? [metaQuad] : [],
      nextOffset: phase === 'meta' ? 1 : 0,
    }));

    const summary = await runDurableSync({
      ctx,
      remotePeerId: 'peer-a',
      contextGraphIds: ['verified-private-only-cg'],
      durableSyncBudget: uniformDurableSyncBudget(() => Date.now() + 60_000),
      fetchSyncPages,
      processDurableBatchInWorker: async () => ({
        ...durableProcessResult(),
        emptyResponses: 0,
        verifiedPrivateOnlyResponses: 1,
        verifiedMeta: [metaQuad],
        totalFetchedMetaQuads: 1,
      }),
      storeInsert,
      deleteCheckpoint,
      setCheckpoint,
      logInfo: noop,
      logWarn: noop,
      logDebug: noop,
    });

    expect(summary).toMatchObject({
      insertedTriples: 1,
      insertedMetaTriples: 1,
      insertedDataTriples: 0,
      metaOnlyResponses: 0,
      verifiedPrivateOnlyResponses: 1,
      completedPhases: 1,
      checkpointAdvances: 1,
      rejectedKcs: 0,
      dataRejectedMissingMeta: 0,
    });
    expect(storeInsert.calls).toEqual([
      [
        expect.objectContaining({
          quads: [metaQuad],
          signal: undefined,
        }),
      ],
    ]);
    expect(deleteCheckpoint.calls).toEqual([
      ['verified-private-only-cg:meta'],
      ['verified-private-only-cg:data'],
    ]);
    expect(setCheckpoint.calls).toEqual([]);
  });

  it('does not count a denied shared-memory graph but counts the subsequent clean-empty graph', async () => {
    const fetchSyncPages = recorder(async (
      _ctx: OperationContext,
      _peer: string,
      contextGraphId: string,
      _includeSharedMemory: boolean,
      phase: SyncPhase,
    ) => {
      if (contextGraphId === 'denied-swm') throw deniedError();
      return pageResult(contextGraphId, phase);
    });

    const summary = await runSharedMemorySync({
      mode: { kind: 'ordinary' },
      ctx,
      remotePeerId: 'peer-a',
      contextGraphIds: ['denied-swm', 'open-swm'],
      createContextGraphSyncDeadline: () => Date.now() + 60_000,
      fetchSyncPages,
      processSharedMemoryBatch: async () => sharedMemoryProcessResult(),
      ensureContextGraph: async () => {},
      storeInsert: async () => {},
      deleteCheckpoint: () => {},
      setCheckpoint: () => {},
      ensureOwnedMap: () => new Map(),
      logInfo: noop,
      logWarn: noop,
      logDebug: noop,
    });

    expect(summary.deniedPhases).toBe(1);
    expect(summary.failedPeers).toBe(0);
    expect(summary.completedPhases).toBe(2);
    expect(fetchSyncPages.calls).toContainEqual([
      ctx,
      'peer-a',
      'open-swm',
      true,
      'data',
      expect.any(String),
      expect.any(Number),
      expect.objectContaining({ workAdmission: expect.any(Object) }),
    ]);
  });

  it('counts multiple shared-memory context-graph failures as one failed peer', async () => {
    const fetchSyncPages = recorder(async (
      _ctx: OperationContext,
      _peer: string,
      contextGraphId: string,
      _includeSharedMemory: boolean,
      phase: SyncPhase,
    ) => {
      if (contextGraphId.startsWith('fail-')) throw transportError(`sync responder busy for ${contextGraphId}`);
      return pageResult(contextGraphId, phase);
    });

    const summary = await runSharedMemorySync({
      mode: { kind: 'ordinary' },
      ctx,
      remotePeerId: 'peer-a',
      contextGraphIds: ['fail-one', 'fail-two', 'open-swm'],
      createContextGraphSyncDeadline: () => Date.now() + 60_000,
      fetchSyncPages,
      processSharedMemoryBatch: async () => sharedMemoryProcessResult(),
      ensureContextGraph: async () => {},
      storeInsert: async () => {},
      deleteCheckpoint: () => {},
      setCheckpoint: () => {},
      ensureOwnedMap: () => new Map(),
      logInfo: noop,
      logWarn: noop,
      logDebug: noop,
    });

    expect(summary.failedPeers).toBe(1);
    expect(summary.failedPhases).toBe(0);
    expect(summary.deniedPhases).toBe(0);
    expect(summary.completedPhases).toBe(2);
    expect(fetchSyncPages.calls).toContainEqual([
      ctx,
      'peer-a',
      'open-swm',
      true,
      'data',
      expect.any(String),
      expect.any(Number),
      expect.objectContaining({ workAdmission: expect.any(Object) }),
    ]);
  });

  it('continues shared-memory sync after a post-response verifier failure without marking the peer unreachable', async () => {
    const fetchSyncPages = recorder(async (
      _ctx: OperationContext,
      _peer: string,
      contextGraphId: string,
      _includeSharedMemory: boolean,
      phase: SyncPhase,
    ) => pageResult(contextGraphId, phase, {
      quads: phase === 'data' ? [quad(contextGraphId)] : [],
    }));

    const summary = await runSharedMemorySync({
      mode: { kind: 'ordinary' },
      ctx,
      remotePeerId: 'peer-a',
      contextGraphIds: ['verify-fails-swm', 'open-swm'],
      createContextGraphSyncDeadline: () => Date.now() + 60_000,
      fetchSyncPages,
      processSharedMemoryBatch: async (dataQuads) => {
        if (dataQuads.some((q) => q.subject === 'verify-fails-swm')) {
          throw new Error('SWM verification failed');
        }
        return sharedMemoryProcessResult();
      },
      ensureContextGraph: async () => {},
      storeInsert: async () => {},
      deleteCheckpoint: () => {},
      setCheckpoint: () => {},
      ensureOwnedMap: () => new Map(),
      logInfo: noop,
      logWarn: noop,
      logDebug: noop,
    });

    expect(summary.failedPeers).toBe(0);
    expect(summary.failedPhases).toBe(1);
    expect(summary.completedPhases).toBe(2);
    expect(fetchSyncPages.calls).toContainEqual([
      ctx,
      'peer-a',
      'open-swm',
      true,
      'data',
      expect.any(String),
      expect.any(Number),
      expect.objectContaining({ workAdmission: expect.any(Object) }),
    ]);
  });

  it('counts shared-memory snapshot validation failures as phase failures after the peer responded', async () => {
    const snapshotMeta: Quad[] = [
      {
        subject: 'did:dkg:assertion:with-bad-snapshot',
        predicate: 'http://dkg.io/ontology/publicSnapshotRef',
        object: '"bad-ref"',
        graph: 'did:dkg:context-graph:bad-snapshot-swm/_shared_memory_meta',
      } as Quad,
      {
        subject: 'did:dkg:assertion:with-bad-snapshot',
        predicate: 'http://dkg.io/ontology/publicQuadsDigest',
        object: '"expected-digest"',
        graph: 'did:dkg:context-graph:bad-snapshot-swm/_shared_memory_meta',
      } as Quad,
      {
        subject: 'did:dkg:assertion:with-bad-snapshot',
        predicate: 'http://dkg.io/ontology/publicQuadsCount',
        object: '"1"',
        graph: 'did:dkg:context-graph:bad-snapshot-swm/_shared_memory_meta',
      } as Quad,
    ];
    const fetchSyncPages = recorder(async (
      _ctx: OperationContext,
      _peer: string,
      contextGraphId: string,
      _includeSharedMemory: boolean,
      phase: SyncPhase,
    ) => pageResult(contextGraphId, phase, {
      checkpointKey: phase === 'snapshot' ? `${contextGraphId}:snapshot:bad-ref` : `${contextGraphId}:${phase}`,
      quads: phase === 'snapshot'
        ? [quad('wrong-snapshot-data')]
        : (phase === 'meta' && contextGraphId === 'bad-snapshot-swm' ? snapshotMeta : []),
    }));

    const summary = await runSharedMemorySync({
      mode: { kind: 'ordinary' },
      ctx,
      remotePeerId: 'peer-a',
      contextGraphIds: ['bad-snapshot-swm', 'open-swm'],
      createContextGraphSyncDeadline: () => Date.now() + 60_000,
      fetchSyncPages,
      processSharedMemoryBatch: async (_dataQuads, metaQuads) => ({
        ...sharedMemoryProcessResult(),
        emptyResponses: metaQuads.length === 0 ? 1 : 0,
        verifiedMeta: metaQuads,
        totalFetchedMetaQuads: metaQuads.length,
      }),
      ensureContextGraph: async () => {},
      storeInsert: async () => {},
      publicSnapshotStore: {
        getSnapshot: async () => null,
        putSnapshot: async () => ({ ref: 'bad-ref', byteLength: 0 }),
      },
      deleteCheckpoint: () => {},
      setCheckpoint: () => {},
      ensureOwnedMap: () => new Map(),
      logInfo: noop,
      logWarn: noop,
      logDebug: noop,
    });

    expect(summary.failedPeers).toBe(0);
    expect(summary.failedPhases).toBe(1);
    expect(summary.completedPhases).toBe(2);
    expect(fetchSyncPages.calls).toContainEqual([
      ctx,
      'peer-a',
      'open-swm',
      true,
      'data',
      expect.any(String),
      expect.any(Number),
      expect.objectContaining({ workAdmission: expect.any(Object) }),
    ]);
  });

  it('counts both clean zero-offset empty shared-memory phases as complete', async () => {
    const summary = await runSharedMemorySync({
      mode: { kind: 'ordinary' },
      ctx,
      remotePeerId: 'peer-a',
      contextGraphIds: ['empty-swm'],
      createContextGraphSyncDeadline: () => Date.now() + 60_000,
      fetchSyncPages: async (
        _ctx: OperationContext,
        _peer: string,
        contextGraphId: string,
        _includeSharedMemory: boolean,
        phase: SyncPhase,
      ) => pageResult(contextGraphId, phase),
      processSharedMemoryBatch: async () => sharedMemoryProcessResult(),
      ensureContextGraph: async () => {},
      storeInsert: async () => {},
      deleteCheckpoint: () => {},
      setCheckpoint: () => {},
      ensureOwnedMap: () => new Map(),
      logInfo: noop,
      logWarn: noop,
      logDebug: noop,
    });

    expect(summary.snapshotPlaneIncomplete).toBe(0);
    expect(summary.localYield).toBeUndefined();
    expect(summary.completedPhases).toBe(2);
    expect(summary.checkpointAdvances).toBe(0);
  });

  it('counts only the clean-empty shared-memory phase when its sibling times out', async () => {
    const summary = await runSharedMemorySync({
      mode: { kind: 'ordinary' },
      ctx,
      remotePeerId: 'peer-a',
      contextGraphIds: ['partial-empty-swm'],
      createContextGraphSyncDeadline: () => Date.now() + 60_000,
      fetchSyncPages: async (
        _ctx: OperationContext,
        _peer: string,
        contextGraphId: string,
        _includeSharedMemory: boolean,
        phase: SyncPhase,
      ) => phase === 'data'
        ? pageResult(contextGraphId, phase, {
            completed: false,
            timedOut: true,
            nextOffset: 500,
          })
        : pageResult(contextGraphId, phase),
      processSharedMemoryBatch: async () => sharedMemoryProcessResult(),
      ensureContextGraph: async () => {},
      storeInsert: async () => {},
      deleteCheckpoint: () => {},
      setCheckpoint: () => {},
      ensureOwnedMap: () => new Map(),
      logInfo: noop,
      logWarn: noop,
      logDebug: noop,
    });

    expect(summary.timedOutPhases).toBe(1);
    expect(summary.completedPhases).toBe(1);
    expect(summary.checkpointAdvances).toBe(1);
  });

  it('restarts incomplete shared-memory snapshots because their unverified prefix is not persisted', async () => {
    const setCheckpoint = recorder((_key: string, _offset: number) => {});
    const deleteCheckpoint = recorder((_key: string) => {});
    const storeInsert = recorder(async (_quads: Quad[]) => {});
    const ensureContextGraph = recorder(async (_contextGraphId: string) => {});
    const snapshotMeta: Quad[] = [
      {
        subject: 'did:dkg:assertion:with-snapshot',
        predicate: 'http://dkg.io/ontology/publicSnapshotRef',
        object: '"snapshot-ref"',
        graph: 'did:dkg:context-graph:large-swm/_shared_memory_meta',
      } as Quad,
      {
        subject: 'did:dkg:assertion:with-snapshot',
        predicate: 'http://dkg.io/ontology/publicQuadsDigest',
        object: '"snapshot-digest"',
        graph: 'did:dkg:context-graph:large-swm/_shared_memory_meta',
      } as Quad,
      {
        subject: 'did:dkg:assertion:with-snapshot',
        predicate: 'http://dkg.io/ontology/publicQuadsCount',
        object: '"10"',
        graph: 'did:dkg:context-graph:large-swm/_shared_memory_meta',
      } as Quad,
    ];
    const fetchSyncPages = recorder(async (
      _ctx: OperationContext,
      _peer: string,
      contextGraphId: string,
      _includeSharedMemory: boolean,
      phase: SyncPhase,
    ) => phase === 'snapshot'
      ? pageResult(contextGraphId, phase, {
        checkpointKey: `${contextGraphId}:snapshot:snapshot-ref`,
        completed: false,
        timedOut: true,
        nextOffset: 500,
      })
      : pageResult(contextGraphId, phase));

    const summary = await runSharedMemorySync({
      mode: { kind: 'ordinary' },
      ctx,
      remotePeerId: 'peer-a',
      contextGraphIds: ['large-swm'],
      createContextGraphSyncDeadline: () => Date.now() + 60_000,
      fetchSyncPages,
      processSharedMemoryBatch: async () => ({
        ...sharedMemoryProcessResult(),
        emptyResponses: 0,
        verifiedMeta: snapshotMeta,
        totalFetchedMetaQuads: snapshotMeta.length,
      }),
      ensureContextGraph,
      storeInsert,
      publicSnapshotStore: {
        getSnapshot: async () => null,
        putSnapshot: async () => ({ ref: 'snapshot-ref', byteLength: 0 }),
      },
      deleteCheckpoint,
      setCheckpoint,
      ensureOwnedMap: () => new Map(),
      logInfo: noop,
      logWarn: noop,
      logDebug: noop,
    });

    expect(summary.failedPeers).toBe(0);
    expect(summary.timedOutPhases).toBe(1);
    expect(summary.checkpointAdvances).toBe(0);
    expect(summary.insertedTriples).toBe(0);
    expect(setCheckpoint.calls).toEqual([]);
    expect(deleteCheckpoint.calls).toContainEqual(['large-swm:snapshot:snapshot-ref']);
    expect(storeInsert.calls).toEqual([]);
    expect(ensureContextGraph.calls).toEqual([]);
  });

  it('stores shared-memory data and advances only data checkpoints on snapshot timeout', async () => {
    const setCheckpoint = recorder((_key: string, _offset: number) => {});
    const deleteCheckpoint = recorder((_key: string) => {});
    const storeInsert = recorder(async (_quads: Quad[]) => {});
    const ensureContextGraph = recorder(async (_contextGraphId: string) => {});
    const dataQuad = quad('large-swm-data');
    const snapshotMeta: Quad[] = [
      {
        subject: 'did:dkg:assertion:with-snapshot',
        predicate: 'http://dkg.io/ontology/publicSnapshotRef',
        object: '"snapshot-ref"',
        graph: 'did:dkg:context-graph:large-swm/_shared_memory_meta',
      } as Quad,
      {
        subject: 'did:dkg:assertion:with-snapshot',
        predicate: 'http://dkg.io/ontology/publicQuadsDigest',
        object: '"snapshot-digest"',
        graph: 'did:dkg:context-graph:large-swm/_shared_memory_meta',
      } as Quad,
      {
        subject: 'did:dkg:assertion:with-snapshot',
        predicate: 'http://dkg.io/ontology/publicQuadsCount',
        object: '"10"',
        graph: 'did:dkg:context-graph:large-swm/_shared_memory_meta',
      } as Quad,
    ];
    const fetchSyncPages = recorder(async (
      _ctx: OperationContext,
      _peer: string,
      contextGraphId: string,
      _includeSharedMemory: boolean,
      phase: SyncPhase,
    ) => {
      if (phase === 'snapshot') {
        return pageResult(contextGraphId, phase, {
          checkpointKey: `${contextGraphId}:snapshot:snapshot-ref`,
          completed: false,
          timedOut: true,
          nextOffset: 500,
        });
      }
      if (phase === 'data') {
        return pageResult(contextGraphId, phase, {
          completed: false,
          timedOut: true,
          nextOffset: 7,
        });
      }
      return pageResult(contextGraphId, phase, {
        completed: false,
        timedOut: true,
        nextOffset: 5,
      });
    });

    const summary = await runSharedMemorySync({
      mode: { kind: 'ordinary' },
      ctx,
      remotePeerId: 'peer-a',
      contextGraphIds: ['large-swm'],
      createContextGraphSyncDeadline: () => Date.now() + 60_000,
      fetchSyncPages,
      processSharedMemoryBatch: async () => ({
        ...sharedMemoryProcessResult(),
        emptyResponses: 0,
        verifiedData: [dataQuad],
        verifiedMeta: snapshotMeta,
        totalFetchedDataQuads: 1,
        totalFetchedMetaQuads: snapshotMeta.length,
      }),
      ensureContextGraph,
      storeInsert,
      publicSnapshotStore: {
        getSnapshot: async () => null,
        putSnapshot: async () => ({ ref: 'snapshot-ref', byteLength: 0 }),
      },
      deleteCheckpoint,
      setCheckpoint,
      ensureOwnedMap: () => new Map(),
      logInfo: noop,
      logWarn: noop,
      logDebug: noop,
    });

    expect(summary.failedPeers).toBe(0);
    expect(summary.timedOutPhases).toBe(2);
    expect(summary.checkpointAdvances).toBe(1);
    expect(summary.insertedDataTriples).toBe(1);
    expect(summary.insertedMetaTriples).toBe(0);
    expect(ensureContextGraph.calls).toContainEqual(['large-swm']);
    expect(storeInsert.calls).toHaveLength(1);
    expect(storeInsert.calls).toContainEqual([[dataQuad]]);
    expect(setCheckpoint.calls).not.toContainEqual(['large-swm:snapshot:snapshot-ref', expect.any(Number)]);
    expect(setCheckpoint.calls).toContainEqual(['large-swm:data', 7]);
    expect(setCheckpoint.calls).not.toContainEqual(['large-swm:meta', expect.any(Number)]);
    expect(deleteCheckpoint.calls).toContainEqual(['large-swm:snapshot:snapshot-ref']);
  });
});

describe('exact durable fetch disposition', () => {
  async function runExact(options: {
    meta?: Partial<SyncPageResult>;
    data?: Partial<SyncPageResult>;
    rawMeta?: Quad[];
    rawData?: Quad[];
    rejectedKcs?: number;
    dataRejectedMissingMeta?: number;
    fetchError?: Error;
    abortAfterMeta?: boolean;
    exactUals?: string[];
  } = {}) {
    const controller = new AbortController();
    return runDurableSyncDetailed({
      ctx,
      remotePeerId: 'exact-peer',
      contextGraphIds: ['exact-cg'],
      durableSyncBudget: uniformDurableSyncBudget(() => Date.now() + 60_000),
      exactAssetSelectionFor: () => createUalOnlyExactAssetSelection(
        options.exactUals ?? [EXACT_UAL],
      ),
      fetchSyncPages: async ({ phase }) => {
        if (options.fetchError) throw options.fetchError;
        const page = pageResult('exact-cg', phase, {
          quads: phase === 'meta' ? (options.rawMeta ?? []) : (options.rawData ?? []),
          ...(phase === 'meta' ? options.meta : options.data),
        });
        if (phase === 'meta' && options.abortAfterMeta) {
          controller.abort(new Error('cancelled after exact metadata'));
        }
        return page;
      },
      signal: controller.signal,
      processDurableBatchInWorker: async (data, meta) => ({
        ...durableProcessResult(),
        verifiedData: data,
        verifiedMeta: meta,
        totalFetchedDataQuads: data.length,
        totalFetchedMetaQuads: meta.length,
        emptyResponses: data.length === 0 && meta.length === 0 ? 1 : 0,
        rejectedKcs: options.rejectedKcs ?? 0,
        dataRejectedMissingMeta: options.dataRejectedMissingMeta ?? 0,
      }),
      storeInsert: async () => {},
      deleteCheckpoint: () => {},
      setCheckpoint: () => {},
      logInfo: noop,
      logWarn: noop,
      logDebug: noop,
    });
  }

  it('distinguishes fresh clean absence without changing public completion', async () => {
    const detailed = await runExact();
    const projected = await runDurableSync({
      ctx,
      remotePeerId: 'exact-peer-public',
      contextGraphIds: ['exact-cg'],
      durableSyncBudget: uniformDurableSyncBudget(() => Date.now() + 60_000),
      exactAssetSelectionFor: () => createUalOnlyExactAssetSelection([EXACT_UAL]),
      fetchSyncPages: async ({ phase }) => pageResult('exact-cg', phase),
      processDurableBatchInWorker: async () => durableProcessResult(),
      storeInsert: async () => {},
      deleteCheckpoint: () => {},
      setCheckpoint: () => {},
      logInfo: noop,
      logWarn: noop,
      logDebug: noop,
    });

    expect(detailed.exactFetchDisposition).toBe('clean-absent');
    expect(detailed).not.toHaveProperty('exactResponderCapability');
    expect(detailed.result.complete).toBe(false);
    expect(projected.complete).toBe(false);
    expect(projected).not.toHaveProperty('exactFetchDisposition');
  });

  it('classifies returned exact descriptor and content as found', async () => {
    const assertionGraph = 'did:dkg:context-graph:exact-cg/_verifiable_memory/asset/7';
    const detailed = await runExact({
      rawMeta: [
        {
          subject: EXACT_UAL,
          predicate: 'http://dkg.io/ontology/kaUal',
          object: EXACT_UAL,
          graph: 'did:dkg:context-graph:exact-cg/_meta',
        } as Quad,
        {
          subject: EXACT_UAL,
          predicate: 'http://dkg.io/ontology/assertionGraph',
          object: assertionGraph,
          graph: 'did:dkg:context-graph:exact-cg/_meta',
        } as Quad,
      ],
      rawData: [{
        subject: 'http://example.com/entity',
        predicate: 'http://example.com/value',
        object: '"present"',
        graph: assertionGraph,
      } as Quad],
      meta: { nextOffset: 2 },
      data: { nextOffset: 1 },
    });

    expect(detailed.exactFetchDisposition).toBe('found');
  });

  it.each([
    ['resumed empty suffix', { meta: { resumedFromOffset: 4, nextOffset: 4 } }],
    ['reused offset-zero responder session', { meta: { responderSessionStartedFresh: false } }],
    ['resumed empty data suffix', { data: { resumedFromOffset: 4, nextOffset: 4 } }],
    ['reused offset-zero data responder session', { data: { responderSessionStartedFresh: false } }],
    ['partial phase', { data: { completed: false } }],
    ['timed out phase', { data: { completed: false, timedOut: true } }],
    ['integrity rejection', { rejectedKcs: 1 }],
    ['missing metadata rejection', { dataRejectedMissingMeta: 1 }],
    ['denial', { fetchError: deniedError() }],
    ['abort', { abortAfterMeta: true }],
  ])('keeps %s incomplete', async (_label, options) => {
    const detailed = await runExact(options);
    expect(detailed.exactFetchDisposition).toBe('incomplete');
  });

  it('keeps an old responder filtered prefix incomplete', async () => {
    const detailed = await runExact({
      rawMeta: [quad('did:dkg:other-asset')],
      rawData: [quad('http://example.com/unrelated')],
      meta: { nextOffset: 1 },
      data: { nextOffset: 1 },
    });
    expect(detailed.exactFetchDisposition).toBe('incomplete');
    expect(detailed.exactResponderCapability).toBe('legacy-filter-unsupported');
  });

  it('does not infer legacy capability from a partial batched hit', async () => {
    const assertionGraph = 'did:dkg:context-graph:exact-cg/_verifiable_memory/asset/7';
    const detailed = await runExact({
      exactUals: [EXACT_UAL, MISSING_EXACT_UAL],
      rawMeta: [
        {
          subject: EXACT_UAL,
          predicate: 'http://dkg.io/ontology/kaUal',
          object: EXACT_UAL,
          graph: 'did:dkg:context-graph:exact-cg/_meta',
        } as Quad,
        {
          subject: EXACT_UAL,
          predicate: 'http://dkg.io/ontology/assertionGraph',
          object: assertionGraph,
          graph: 'did:dkg:context-graph:exact-cg/_meta',
        } as Quad,
      ],
      rawData: [{
        subject: 'http://example.com/entity',
        predicate: 'http://example.com/value',
        object: '"present"',
        graph: assertionGraph,
      } as Quad],
      meta: { nextOffset: 2 },
      data: { nextOffset: 1 },
    });

    expect(detailed.exactFetchDisposition).toBe('incomplete');
    expect(detailed).not.toHaveProperty('exactResponderCapability');
  });

  it('infers legacy capability when a batched request misses every requested descriptor', async () => {
    const detailed = await runExact({
      exactUals: [EXACT_UAL, MISSING_EXACT_UAL],
      rawMeta: [quad('did:dkg:legacy-prefix-asset')],
      rawData: [quad('http://example.com/legacy-prefix-data')],
      meta: { nextOffset: 1 },
      data: { nextOffset: 1 },
    });

    expect(detailed.exactFetchDisposition).toBe('incomplete');
    expect(detailed.exactResponderCapability).toBe('legacy-filter-unsupported');
  });

  it('does not verify or store an exact phase rejected by its accumulation limit', async () => {
    const processDurableBatchInWorker = recorder(async () => durableProcessResult());
    const storeInsert = recorder(async (_request: DurableSyncStoreInsertRequest) => {});
    const fetchSyncPages = durableFetchRecorder(async () => {
      throw new SyncPageAccumulationLimitError('bytes', 11, 10);
    });
    const detailed = await runDurableSyncDetailed({
      ctx,
      remotePeerId: 'legacy-exact-peer',
      contextGraphIds: ['exact-cg'],
      durableSyncBudget: uniformDurableSyncBudget(() => Date.now() + 60_000),
      exactAssetSelectionFor: () => createUalOnlyExactAssetSelection([EXACT_UAL]),
      fetchSyncPages,
      processDurableBatchInWorker,
      storeInsert,
      deleteCheckpoint: () => {},
      setCheckpoint: () => {},
      logInfo: noop,
      logWarn: noop,
      logDebug: noop,
    });

    expect(detailed.exactFetchDisposition).toBe('incomplete');
    expect(detailed.result.failedPhases).toBe(1);
    expect(fetchSyncPages.calls).toHaveLength(1);
    expect(fetchSyncPages.calls[0][0].phase).toBe('meta');
    expect(processDurableBatchInWorker.calls).toHaveLength(0);
    expect(storeInsert.calls).toHaveLength(0);
  });

  it('does not treat skipped agents metadata as a clean exact response', async () => {
    const fetchedPhases: string[] = [];
    const detailed = await runDurableSyncDetailed({
      ctx,
      remotePeerId: 'exact-agents-peer',
      contextGraphIds: [SYSTEM_CONTEXT_GRAPHS.AGENTS],
      syncAgentsMeta: false,
      durableSyncBudget: uniformDurableSyncBudget(() => Date.now() + 60_000),
      exactAssetSelectionFor: () => createUalOnlyExactAssetSelection([EXACT_UAL]),
      fetchSyncPages: async ({ contextGraphId, phase }) => {
        fetchedPhases.push(phase);
        return pageResult(contextGraphId, phase);
      },
      processDurableBatchInWorker: async () => durableProcessResult(),
      storeInsert: async () => {},
      deleteCheckpoint: () => {},
      setCheckpoint: () => {},
      logInfo: noop,
      logWarn: noop,
      logDebug: noop,
    });

    expect(fetchedPhases).toEqual(['data']);
    expect(detailed.exactFetchDisposition).toBe('incomplete');
  });

  it('aggregates exact outcomes across Context Graphs without overwriting an incomplete result', async () => {
    const detailed = await runDurableSyncDetailed({
      ctx,
      remotePeerId: 'exact-multi-cg-peer',
      contextGraphIds: ['exact-incomplete-cg', 'exact-clean-cg'],
      durableSyncBudget: uniformDurableSyncBudget(() => Date.now() + 60_000),
      exactAssetSelectionFor: () => createUalOnlyExactAssetSelection([EXACT_UAL]),
      fetchSyncPages: async ({ contextGraphId, phase }) => pageResult(contextGraphId, phase, {
        ...(contextGraphId === 'exact-incomplete-cg' && phase === 'data'
          ? { completed: false }
          : {}),
      }),
      processDurableBatchInWorker: async () => durableProcessResult(),
      storeInsert: async () => {},
      deleteCheckpoint: () => {},
      setCheckpoint: () => {},
      logInfo: noop,
      logWarn: noop,
      logDebug: noop,
    });

    expect(detailed.exactFetchDisposition).toBe('incomplete');
  });

  it('keeps normalization failures on the asynchronous requester boundary', async () => {
    let publicResult: ReturnType<typeof runDurableSync> | undefined;
    let detailedResult: ReturnType<typeof runDurableSyncDetailed> | undefined;

    expect(() => {
      publicResult = runDurableSync(null as never);
      detailedResult = runDurableSyncDetailed(null as never);
    }).not.toThrow();
    await expect(publicResult).rejects.toThrow();
    await expect(detailedResult).rejects.toThrow();
  });
});


describe('completed metadata suffixes at the requester boundary', () => {
  it.each([false, true])('does not infer whole coverage or retain a completed suffix (nonempty=%s)', async nonempty => {
    const manifestRun = new FrozenSharedMemoryManifestRun();
    let metaFetches = 0;
    const payload = [quad('urn:suffix-payload')];
    const digest = workspacePublicQuadsDigest(payload);
    const graph = contextGraphWorkspaceMetaGraphUri('cg-suffix');
    const metadata: Quad[] = [
      { subject: 'urn:suffix', predicate: 'http://dkg.io/ontology/publicQuadsDigest', object: `"${digest}"`, graph },
      { subject: 'urn:suffix', predicate: 'http://dkg.io/ontology/publicQuadsCount', object: '"1"', graph },
    ];
    const run = () => runSharedMemorySync({
      mode: { kind: 'ordinary' }, manifestRun, ctx, remotePeerId: 'peer-suffix', contextGraphIds: ['cg-suffix'],
      createContextGraphSyncDeadline: () => Date.now() + 60_000,
      fetchSyncPages: async (_ctx, _peer, cg, _shared, phase) => {
        if (phase === 'meta') metaFetches++;
        return pageResult(cg, phase, phase === 'meta' ? {
          resumedFromOffset: 4, nextOffset: nonempty ? 4 + metadata.length : 4, quads: nonempty ? metadata : [],
        } : {});
      },
      processSharedMemoryBatch: async (_data, meta) => ({ ...sharedMemoryProcessResult(),
        verifiedMeta: meta, totalFetchedMetaQuads: meta.length, emptyResponses: nonempty ? 0 : 1 }),
      publicSnapshotStore: { getSnapshot: async () => payload, putSnapshot: async () => ({ ref: digest, byteLength: 0 }) },
      ensureContextGraph: async () => {}, storeInsert: async () => {},
      deleteCheckpoint: () => {}, setCheckpoint: () => {}, ensureOwnedMap: () => new Map(),
      logInfo: noop, logWarn: noop, logDebug: noop,
    });
    try {
      const first = await run();
      if (nonempty) expect(first.swmCoverage).toMatchObject({ snapshotsTotal: 1, manifestComplete: false });
      else expect(first.swmCoverage?.manifestComplete).not.toBe(true);
      const second = await run();
      if (nonempty) expect(second.swmCoverage).toMatchObject({ snapshotsTotal: 1, manifestComplete: false });
      else expect(second.swmCoverage?.manifestComplete).not.toBe(true);
      expect(metaFetches).toBe(2);
    } finally { manifestRun.close(); }
  });
});
