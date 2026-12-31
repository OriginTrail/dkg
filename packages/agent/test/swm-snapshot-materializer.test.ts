/**
 * The REAL store-backed snapshot materializer, against a REAL OxigraphStore —
 * no injected guard answers. This is what proves the production lifecycle
 * wiring, not just `runSharedMemorySync`'s decisions around it:
 *
 *   - `isGraphAssetMaterialized` is CONTENT-based: the pre-fix broken state
 *     (head marker written, assertion graph never written) reads as NOT
 *     materialized; a short graph reads as NOT materialized; and — the
 *     count-only trap — an equal-count graph holding an OLDER version's
 *     content reads as NOT materialized because the digest differs.
 *   - `readStoredHead` returns the NEWEST version (MAX) when append-style
 *     meta inserts left several version rows on one head subject, and flags
 *     that residue for repair.
 *   - `replaceHeadMetadata` collapses the head to a clean subject: old head
 *     rows and every operation the head referenced are deleted, other
 *     subjects (and other KAs' operations) are untouched.
 *   - end-to-end: a node holding version 1 (same quad COUNT as version 2)
 *     catches up to version 2 — the graph is replaced, exactly one head
 *     version remains, and the LIMIT-1 production reader
 *     (`resolveKnowledgeAssetWorkspaceHead`) resolves version 2 instead of an
 *     ambiguous mix. A second round is a pure no-op, which also proves the
 *     digest survives the store round-trip (no churn).
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  GRAPH_KA_CONTENT_SCOPE_VERSION,
  MemoryLayer,
  createGraphKnowledgeAssetScope,
  contextGraphWorkspaceMetaGraphUri,
  knowledgeAssetLayerGraphUri,
  workspaceKnowledgeAssetOperationSnapshotGraph,
  type OperationContext,
} from '@origintrail-official/dkg-core';
import {
  generateKnowledgeAssetShareMetadata,
  FileWorkspacePublicSnapshotStore,
  resolveKnowledgeAssetWorkspaceHead,
  workspacePublicQuadsDigest,
  type WorkspacePublicSnapshotStore,
} from '@origintrail-official/dkg-publisher';
import {
  GraphManager,
  OxigraphStore,
  OxigraphWorkerStore,
  type Quad,
  type TripleStore,
} from '@origintrail-official/dkg-storage';
import {
  canonicalGraphScopedSnapshotManifestQuads,
  materializeGraphScopedSwmRecoveryAsset,
  operationIdentityKey,
  parseGraphScopedSwmRecoveryDescriptors,
} from '../src/sync/graph-scoped-swm-recovery.js';
import { createSharedMemorySnapshotMaterializer } from '../src/sync/requester/swm-snapshot-materializer.js';
import {
  collectPublicSnapshotMetadata,
  runSharedMemorySync,
  type SharedMemorySyncContext,
} from '../src/sync/requester/shared-memory-sync.js';
import type { SyncPageResult } from '../src/sync/requester/page-fetch.js';
import { sharedMemoryRoundFoundNothingMissing } from '../src/sync/shared-memory-diagnostics.js';
import type { RecoveryExecutionGuard } from
  '../src/sync/requester/recovery-execution-guard.js';
import { swmFixtures } from './swm-descriptor-fixtures.js';

const CG = 'ws00-materializer-real-store';
const WS_META = contextGraphWorkspaceMetaGraphUri(CG);
const DKG = 'http://dkg.io/ontology/';
const XSD_INTEGER = 'http://www.w3.org/2001/XMLSchema#integer';
const UAL = 'did:dkg:hardhat:31337/0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/9';
const ctx: OperationContext = { operationId: 'test', operationName: 'sync' } as never;

class MemorySnapshotStore implements WorkspacePublicSnapshotStore {
  readonly snapshots = new Map<string, Quad[]>();
  async putSnapshot(input: { readonly digest: string; readonly quads: readonly Quad[] }) {
    this.snapshots.set(input.digest, input.quads.map((quad) => ({ ...quad })));
    return { ref: input.digest, byteLength: 0 };
  }
  async getSnapshot(ref: string): Promise<Quad[] | null> {
    return this.snapshots.get(ref)?.map((quad) => ({ ...quad })) ?? null;
  }
}

/**
 * One complete graph-scoped share (head + operation meta, payload, digest)
 * for `UAL` at `version`. v1 and v2 payloads deliberately have the SAME quad
 * count with different content: only a digest-binding guard can tell them
 * apart.
 */
/**
 * Thin adapters over the shared builders in `swm-descriptor-fixtures.ts`.
 *
 * The bodies moved so the throw-path row in `sync-requester-progress.test.ts`
 * can build DESCRIPTOR-shaped metadata from the same known-good source instead
 * of hand-rolling a fourth SWM fixture. The positional signatures are kept so
 * every existing call site here is untouched — the 13 pre-existing tests are
 * re-proven behaviourally identical by RUN, not by reading this diff.
 */
const swmFx = swmFixtures(CG);

function share(version: number, operationId: string, marker: string, ual: string = UAL, payloadCount = 2) {
  return swmFx.share({ version, operationId, marker, ual, payloadCount });
}

function manifest(count: number) {
  return swmFx.manifest(count);
}

const v1 = share(1, 'op-v1', 'version-one');
const v2 = share(2, 'op-v2', 'version-two');

function descriptorFor(fixture: typeof v1) {
  const descriptors = parseGraphScopedSwmRecoveryDescriptors({
    contextGraphId: CG,
    metaQuads: fixture.meta,
  });
  expect(descriptors).toHaveLength(1);
  return descriptors[0]!;
}

function materializerFor(store: TripleStore) {
  let invalidations = 0;
  const materializer = createSharedMemorySnapshotMaterializer({
    store,
    writeLocks: new Map<string, Promise<void>>(),
    invalidateListContextGraphsCache: () => { invalidations += 1; },
  });
  return { materializer, invalidations: () => invalidations };
}

function inGraph(quads: readonly Quad[], graph: string): Quad[] {
  return quads.map((quad) => ({ ...quad, graph }));
}

/**
 * Counts the two validation queries so "did the memo answer this, or did the
 * store?" is observable — the same technique as
 * `swm-materialization-witness.test.ts`.
 */
function countingStore(inner: TripleStore) {
  let constructs = 0;
  let countQueries = 0;
  const proxy = new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop === 'query') {
        return async (sparql: string, options?: unknown) => {
          const normalized = sparql.trimStart();
          if (normalized.startsWith('CONSTRUCT')) constructs += 1;
          if (normalized.startsWith('SELECT (COUNT')) countQueries += 1;
          return (target as TripleStore).query(sparql, options as never);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  }) as TripleStore;
  return { store: proxy, constructs: () => constructs, countQueries: () => countQueries };
}

/**
 * Presents `inner` as a store whose revision source sees every writer but
 * whose generation never moves. A memo miss on it cannot be explained by the
 * generation check; `stable` lets a test hold the revision unstable.
 */
function fixedRevisionStore(inner: TripleStore, stable: () => boolean = () => true): TripleStore {
  return new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop === 'writeRevisionCoverage') return 'all-writers';
      if (prop === 'getWriteRevision') return () => ({ generation: 0, stable: stable() });
      return Reflect.get(target, prop, receiver);
    },
  }) as TripleStore;
}

async function distinctObjects(store: TripleStore, graph: string, subject: string, predicate: string): Promise<string[]> {
  const result = await store.query(
    `SELECT DISTINCT ?o WHERE { GRAPH <${graph}> { <${subject}> <${predicate}> ?o } }`,
  );
  if (result.type !== 'bindings') throw new Error(`unexpected ${result.type}`);
  return result.bindings.map((row) => String(row['o'])).sort();
}

describe('createSharedMemorySnapshotMaterializer against a real OxigraphStore', () => {
  it('shares one assertion graph across versions (the premise of the digest guard)', () => {
    expect(v1.assertionGraph).toBe(v2.assertionGraph);
    expect(v1.payload).toHaveLength(v2.payload.length);
    expect(v1.digest).not.toBe(v2.digest);
  });

  describe('isGraphAssetMaterialized', () => {
    it('is false for the pre-fix broken state: marker metadata without content', async () => {
      const store = new OxigraphStore();
      await store.insert([...v1.meta]);
      const { materializer } = materializerFor(store);
      expect(await materializer.isGraphAssetMaterialized(descriptorFor(v1))).toBe(false);
    });

    it('is false for a short (partially written) graph', async () => {
      const store = new OxigraphStore();
      await store.insert(inGraph(v1.payload.slice(0, 1), v1.assertionGraph));
      const { materializer } = materializerFor(store);
      expect(await materializer.isGraphAssetMaterialized(descriptorFor(v1))).toBe(false);
    });

    it('is true for the exact descriptor content (digest survives the store round-trip)', async () => {
      const store = new OxigraphStore();
      await store.insert(inGraph(v1.payload, v1.assertionGraph));
      const { materializer } = materializerFor(store);
      expect(await materializer.isGraphAssetMaterialized(descriptorFor(v1))).toBe(true);
    });

    it('is false when an EQUAL-COUNT graph holds a different version\'s content', async () => {
      // The count-only trap: v1 and v2 have the same quad count and share the
      // assertion graph URI. A count-based guard would report v2 as already
      // materialized and strand the verified newer snapshot forever.
      const store = new OxigraphStore();
      await store.insert(inGraph(v1.payload, v1.assertionGraph));
      const { materializer } = materializerFor(store);
      expect(await materializer.isGraphAssetMaterialized(descriptorFor(v2))).toBe(false);
    });

    it('fails open when the write-revision capability throws', async () => {
      const store = new OxigraphStore();
      await store.insert(inGraph(v1.payload, v1.assertionGraph));
      vi.spyOn(store, 'getWriteRevision').mockImplementation(() => {
        throw new Error('revision probe unavailable');
      });
      const { materializer } = materializerFor(store);

      // A revision-probe failure must fall back to the bounded count + digest
      // validation instead of turning a transient capability error into a
      // materialization failure.
      expect(await materializer.isGraphAssetMaterialized(descriptorFor(v1))).toBe(true);
    });

    it('evicts the oldest entries when the bounded memo reaches its limit', async () => {
      vi.stubEnv('DKG_SWM_MATERIALIZATION_WITNESS', '0');
      // Frozen clock: the memo TTL must not be able to explain a miss below, so
      // the LRU bound is the only thing that can force a revalidation.
      const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
      try {
        const inner = new OxigraphStore();
        const { store, constructs, countQueries } = countingStore(inner);
        const { materializer } = materializerFor(store);
        // One past MATERIALIZATION_MEMO_MAX_ENTRIES (1024), so filling the memo
        // evicts exactly the first descriptor. `-0` is not a prefix of any other
        // generated graph (no index carries a leading zero) and 1025 tracked
        // graphs cannot move the tracker's global floor, so descriptors[0]'s
        // write generation is fixed: eviction is the ONLY thing that can make
        // the re-check below touch the store again.
        const descriptors = Array.from({ length: 1025 }, (_, index) => ({
          ...descriptorFor(v1),
          assertionGraph: `${v1.assertionGraph}-${index}`,
        }));
        for (const descriptor of descriptors) {
          await inner.insert(inGraph(v1.payload, descriptor.assertionGraph));
          expect(await materializer.isGraphAssetMaterialized(descriptor)).toBe(true);
        }
        // Every check above was cold: one count gate plus one read-back each.
        const coldCounts = countQueries();
        const coldConstructs = constructs();
        expect(coldCounts).toBe(descriptors.length);
        expect(coldConstructs).toBe(descriptors.length);

        // The newest entry is still memoized — a warm re-check touches the
        // store not at all. Without this row, "the answer is still true" would
        // also hold with the memo disabled outright.
        expect(await materializer.isGraphAssetMaterialized(descriptors.at(-1)!)).toBe(true);
        expect(countQueries()).toBe(coldCounts);
        expect(constructs()).toBe(coldConstructs);

        // The 1025th entry evicted the first, so rechecking it pays the full
        // COUNT + CONSTRUCT validation again — and still returns the
        // digest-bound answer. Raising the bound, or dropping the eviction
        // loop, leaves this warm and fails here.
        expect(await materializer.isGraphAssetMaterialized(descriptors[0]!)).toBe(true);
        expect(countQueries()).toBe(coldCounts + 1);
        expect(constructs()).toBe(coldConstructs + 1);
      } finally {
        now.mockRestore();
        vi.unstubAllEnvs();
      }
    });

    it('does not memoize a validation that a write raced', async () => {
      // The read-back sees v1, then a writer installs equal-count v2 before the
      // check finishes. The check may report what it read, but it must not keep
      // that answer under the post-write generation.
      vi.stubEnv('DKG_SWM_MATERIALIZATION_WITNESS', '0');
      const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
      try {
        const inner = new OxigraphStore();
        await inner.insert(inGraph(v1.payload, v1.assertionGraph));
        let raceNextConstruct = true;
        const store = new Proxy(inner, {
          get(target, prop, receiver) {
            if (prop === 'query') {
              return async (sparql: string, options?: unknown) => {
                const result = await (target as TripleStore).query(sparql, options as never);
                if (raceNextConstruct && sparql.trimStart().startsWith('CONSTRUCT')) {
                  raceNextConstruct = false;
                  await target.replaceGraph(v2.assertionGraph, inGraph(v2.payload, v2.assertionGraph));
                }
                return result;
              };
            }
            return Reflect.get(target, prop, receiver);
          },
        }) as TripleStore;
        const { materializer } = materializerFor(store);

        expect(await materializer.isGraphAssetMaterialized(descriptorFor(v1))).toBe(true);
        // The store now holds v2. A memoized answer would still say v1.
        expect(await materializer.isGraphAssetMaterialized(descriptorFor(v1))).toBe(false);
      } finally {
        now.mockRestore();
        vi.unstubAllEnvs();
      }
    });

    it('meets the data-loss error of a crashed in-memory worker store instead of a memoized answer', async () => {
      // Without a path, OxigraphWorkerStore keeps its data in the worker
      // thread. When that thread dies the contents are gone and the store
      // fails closed. A memo hit here would report the lost graph as present.
      const store = new OxigraphWorkerStore();
      try {
        await store.insert(inGraph(v1.payload, v1.assertionGraph));
        const { materializer } = materializerFor(store);
        const descriptor = descriptorFor(v1);
        expect(await materializer.isGraphAssetMaterialized(descriptor)).toBe(true);
        expect(await materializer.isGraphAssetMaterialized(descriptor)).toBe(true);

        // An unexpected exit of the idle worker, as an out-of-memory kill would cause.
        await (store as unknown as { worker: { terminate(): Promise<number> } }).worker.terminate();

        await expect(materializer.isGraphAssetMaterialized(descriptor))
          .rejects.toThrow(/IN-MEMORY store's worker crashed/);
      } finally {
        await store.close();
      }
    });

    it('neither keeps nor uses a memo entry while the revision is unstable', async () => {
      // An unstable revision means a write is pending or its outcome is unknown,
      // so an unchanged generation proves nothing.
      vi.stubEnv('DKG_SWM_MATERIALIZATION_WITNESS', '0');
      const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
      try {
        const inner = new OxigraphStore();
        await inner.insert(inGraph(v1.payload, v1.assertionGraph));
        const { store, constructs, countQueries } = countingStore(inner);
        let stable = false;
        const { materializer } = materializerFor(fixedRevisionStore(store, () => stable));
        const descriptor = descriptorFor(v1);

        // Unstable: a validation is not kept, so the second check validates again.
        expect(await materializer.isGraphAssetMaterialized(descriptor)).toBe(true);
        expect(await materializer.isGraphAssetMaterialized(descriptor)).toBe(true);
        expect(countQueries()).toBe(2);
        expect(constructs()).toBe(2);

        // Stable: one validation seeds the memo and the next check uses it.
        stable = true;
        expect(await materializer.isGraphAssetMaterialized(descriptor)).toBe(true);
        expect(await materializer.isGraphAssetMaterialized(descriptor)).toBe(true);
        expect(countQueries()).toBe(3);
        expect(constructs()).toBe(3);

        // Unstable again: the stored entry is bypassed.
        stable = false;
        expect(await materializer.isGraphAssetMaterialized(descriptor)).toBe(true);
        expect(countQueries()).toBe(4);
        expect(constructs()).toBe(4);
      } finally {
        now.mockRestore();
        vi.unstubAllEnvs();
      }
    });

    it('drops its memo entry when it replaces the graph itself', async () => {
      // On this store the generation never moves, so only the materializer
      // forgetting its own entry can make the last check touch the store.
      vi.stubEnv('DKG_SWM_MATERIALIZATION_WITNESS', '0');
      const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
      try {
        const inner = new OxigraphStore();
        await inner.insert(inGraph(v1.payload, v1.assertionGraph));
        const { store, constructs, countQueries } = countingStore(inner);
        const { materializer } = materializerFor(fixedRevisionStore(store));
        const descriptor = descriptorFor(v1);

        expect(await materializer.isGraphAssetMaterialized(descriptor)).toBe(true);
        expect(await materializer.isGraphAssetMaterialized(descriptor)).toBe(true);
        expect(countQueries()).toBe(1);
        expect(constructs()).toBe(1);

        await materializer.replaceGraph(v1.assertionGraph, inGraph(v1.payload, v1.assertionGraph));

        expect(await materializer.isGraphAssetMaterialized(descriptor)).toBe(true);
        expect(countQueries()).toBe(2);
        expect(constructs()).toBe(2);
      } finally {
        now.mockRestore();
        vi.unstubAllEnvs();
      }
    });
  });

  describe('readStoredHead', () => {
    it('is null/clean when no head exists', async () => {
      const store = new OxigraphStore();
      const { materializer } = materializerFor(store);
      expect(await materializer.readStoredHead(descriptorFor(v1))).toEqual({ version: null, needsRepair: false, shareOperationId: null });
    });

    it('reads a single-version head without flagging repair', async () => {
      const store = new OxigraphStore();
      await store.insert([...v1.meta]);
      const { materializer } = materializerFor(store);
      // GH#2273 — the single unambiguous id is exposed so catch-up can compare
      // it against a descriptor's id before deciding whether the head may be
      // rewritten at all.
      expect(await materializer.readStoredHead(descriptorFor(v1))).toEqual({ version: '1', needsRepair: false, shareOperationId: 'op-v1' });
    });

    it('returns the NEWEST version (MAX) for union-insert residue and flags repair', async () => {
      // Append-style meta inserts stacked v1 and v2 rows on one head subject.
      // An arbitrary binding (or MIN) could report "1" and authorize an
      // overwrite-with-older; MAX must win, and the residue must be flagged.
      const store = new OxigraphStore();
      await store.insert([...v1.meta]);
      await store.insert([...v2.meta]);
      const { materializer } = materializerFor(store);
      // GH#2273 — with residue on the head, ANY sampled id would be an
      // arbitrary pick (the exact failure the field exists to prevent), so
      // ambiguity reads as null and the decision routes through repair.
      expect(await materializer.readStoredHead(descriptorFor(v2))).toEqual({ version: '2', needsRepair: true, shareOperationId: null });
    });

    it('tells of the published version that is here, in the same read', async () => {
      const store = new OxigraphStore();
      const { materializer } = materializerFor(store);
      const row = (predicate: string, object: string) => ({ subject: UAL, predicate: `${DKG}${predicate}`, object, graph: `did:dkg:context-graph:${CG}/_meta` });
      const root = `0x${'ab'.repeat(32)}`;
      const query = vi.spyOn(store, 'query');
      const read = async () => {
        query.mockClear();
        const state = await materializer.readStoredHead(descriptorFor(v1));
        expect(query).toHaveBeenCalledTimes(1);
        return state;
      };

      // Not confirmed yet: nothing is published.
      await store.insert([row('assertionVersion', `"2"^^<${XSD_INTEGER}>`), row('status', '"tentative"')]);
      expect((await read()).published).toBeUndefined();
      await store.deleteByPattern({ graph: `did:dkg:context-graph:${CG}/_meta`, subject: UAL, predicate: `${DKG}status` });
      await store.insert([row('status', '"confirmed"'), row('merkleRoot', `"${root}"`)]);
      const published = { version: 2n, merkleRoot: root };
      expect(await read()).toEqual({ version: null, needsRepair: false, shareOperationId: null, published });

      // A stored head stands beside it; two roots name no content.
      await store.insert([...v1.meta, row('merkleRoot', `"0x${'cd'.repeat(32)}"`)]);
      expect(await read()).toEqual({ version: '1', needsRepair: false, shareOperationId: 'op-v1', published: { version: 2n } });
    });
  });

  describe('replaceHeadMetadata', () => {
    it('deletes the head and every referenced operation, sparing unrelated subjects', async () => {
      const store = new OxigraphStore();
      await store.insert([...v1.meta]);
      await store.insert([...v2.meta]);
      const unrelated: Quad = {
        subject: 'urn:dkg:share:other',
        predicate: `${DKG}shareOperationId`,
        object: '"unrelated"',
        graph: WS_META,
      };
      await store.insert([unrelated]);
      const { materializer } = materializerFor(store);

      await materializer.replaceHeadMetadata(CG, descriptorFor(v2));

      expect(await distinctObjects(store, WS_META, v2.headSubject, `${DKG}assertionVersion`)).toEqual([]);
      expect(await distinctObjects(store, WS_META, v1.operationSubject, `${DKG}shareOperationId`)).toEqual([]);
      expect(await distinctObjects(store, WS_META, v2.operationSubject, `${DKG}shareOperationId`)).toEqual([]);
      expect(await distinctObjects(store, WS_META, unrelated.subject, `${DKG}shareOperationId`)).toEqual(['"unrelated"']);
    });

    it('never deletes an operation owned by ANOTHER KA, even if the head references it', async () => {
      // A (corrupt) head row pointing at a foreign share operation must not
      // let this KA's cleanup destroy the other KA's metadata — same kaUal
      // guard the recovery lane's replaceMetaForGraphAssets applies.
      const store = new OxigraphStore();
      const otherUal = 'did:dkg:hardhat:31337/0xcccccccccccccccccccccccccccccccccccccccc/3';
      const foreignOp = `urn:dkg:share:${CG}:foreign-op`;
      await store.insert([...v1.meta]);
      await store.insert([
        { subject: v1.headSubject, predicate: `${DKG}shareOperationId`, object: '"foreign-op"', graph: WS_META },
        { subject: foreignOp, predicate: `${DKG}shareOperationId`, object: '"foreign-op"', graph: WS_META },
        { subject: foreignOp, predicate: `${DKG}kaUal`, object: otherUal, graph: WS_META },
      ]);
      const { materializer } = materializerFor(store);

      await materializer.replaceHeadMetadata(CG, descriptorFor(v1));

      expect(await distinctObjects(store, WS_META, v1.headSubject, `${DKG}shareOperationId`)).toEqual([]);
      expect(await distinctObjects(store, WS_META, v1.operationSubject, `${DKG}shareOperationId`)).toEqual([]);
      expect(await distinctObjects(store, WS_META, foreignOp, `${DKG}shareOperationId`)).toEqual(['"foreign-op"']);
    });
  });

  it('replaceGraph writes atomically and invalidates the list cache', async () => {
    const store = new OxigraphStore();
    const { materializer, invalidations } = materializerFor(store);
    await materializer.replaceGraph(v1.assertionGraph, inGraph(v1.payload, v1.assertionGraph));
    expect(invalidations()).toBe(1);
    const { materializer: checker } = materializerFor(store);
    expect(await checker.isGraphAssetMaterialized(descriptorFor(v1))).toBe(true);
  });

  describe('end-to-end catch-up with the real materializer', () => {
    function realHarness(
      store: TripleStore,
      served: typeof v1,
      servedMeta: Quad[] = served.meta,
      options: Readonly<{
        preloadSnapshot?: boolean;
        omitSnapshotStore?: boolean;
        servedDataQuads?: readonly Quad[];
        onSnapshotRequest?: (ref: string) => void;
        snapshotStore?: WorkspacePublicSnapshotStore;
        ordinaryRootSnapshotApplyAllowed?: (contextGraphId: string) => boolean;
        selectedRecovery?: boolean;
        recoveryGuard?: RecoveryExecutionGuard;
        onExactMaterializedGraphRead?: () => void;
        resolveRootSnapshotAtomicCompanion?:
          SharedMemorySyncContext['resolveRootSnapshotAtomicCompanion'];
      }> = {},
    ) {
      const snapshotStore = options.snapshotStore ?? new MemorySnapshotStore();
      const { materializer } = materializerFor(store);
      let replaceCalls = 0;
      let atomicReplaceCalls = 0;
      const run = async () => {
        if (options.preloadSnapshot !== false) {
          await snapshotStore.putSnapshot({ digest: served.digest, quads: served.payload });
        }
        return runSharedMemorySync({
          mode: options.selectedRecovery
            ? {
                kind: 'selected-recovery',
                recoveryGuard: options.recoveryGuard ?? {
                  signal: new AbortController().signal,
                  assertCurrent: () => undefined,
                },
              }
            : { kind: 'ordinary' },
          ctx,
          remotePeerId: 'peer-source',
          contextGraphIds: [CG],
          createContextGraphSyncDeadline: () => Number.MAX_SAFE_INTEGER,
          fetchSyncPages: async (
            _c, _p, _cg, _inc, phase, _graph, _deadline, fetchOptions,
          ): Promise<SyncPageResult> => {
            if (phase === 'snapshot' && fetchOptions?.snapshotRef) {
              options.onSnapshotRequest?.(fetchOptions.snapshotRef);
            }
            return {
              quads: phase === 'meta'
                ? [...servedMeta]
                : phase === 'snapshot'
                  ? [...served.payload]
                  : [...(options.servedDataQuads ?? [])],
              bytesReceived: 0,
              resumedFromOffset: 0,
              nextOffset: phase === 'meta'
                ? servedMeta.length
                : phase === 'snapshot'
                  ? served.payload.length
                  : (options.servedDataQuads?.length ?? 0),
              checkpointKey: 'k',
              completed: true,
              timedOut: false,
            };
          },
          processSharedMemoryBatch: async (wsDataQuads, wsMetaQuads) => ({
            verifiedData: wsDataQuads,
            verifiedMeta: wsMetaQuads,
            totalFetchedDataQuads: wsDataQuads.length,
            totalFetchedMetaQuads: wsMetaQuads.length,
            droppedDataTriples: 0,
            emptyResponses: 0,
            entityCreators: [],
          }),
          ensureContextGraph: async () => {},
          storeInsert: async (quads) => { await store.insert(quads); },
          snapshotMaterializer: {
            ...materializer,
            replaceGraph: async (graphUri, quads) => {
              replaceCalls += 1;
              return materializer.replaceGraph(graphUri, quads);
            },
            replaceGraphWithAtomicCompanion: async (graphUri, quads, companion) => {
              atomicReplaceCalls += 1;
              return materializer.replaceGraphWithAtomicCompanion(
                graphUri,
                quads,
                companion,
              );
            },
            readExactMaterializedGraph: async (descriptor) => {
              const exact = await materializer.readExactMaterializedGraph(descriptor);
              options.onExactMaterializedGraphRead?.();
              return exact;
            },
          },
          ordinaryRootSnapshotApplyAllowed: options.ordinaryRootSnapshotApplyAllowed,
          resolveRootSnapshotAtomicCompanion:
            options.resolveRootSnapshotAtomicCompanion,
          ...(options.omitSnapshotStore ? {} : { publicSnapshotStore: snapshotStore }),
          deleteCheckpoint: () => {},
          setCheckpoint: () => {},
          ensureOwnedMap: () => new Map(),
          logInfo: () => {},
          logWarn: () => {},
          logDebug: () => {},
        });
      };
      return {
        run,
        replaceCalls: () => replaceCalls,
        atomicReplaceCalls: () => atomicReplaceCalls,
      };
    }

    it('heals the pre-fix broken state through the REAL content guard', async () => {
      // Marker-only store: head + operation rows exist, the assertion graph
      // was never written. The real SPARQL guard must answer "not
      // materialized" so the cached snapshot is finally written.
      const store = new OxigraphStore();
      await store.insert([...v1.meta]);
      const h = realHarness(store, v1);
      const summary = await h.run();
      expect(summary.failedPhases).toBe(0);
      expect(h.replaceCalls()).toBe(1);
      const { materializer } = materializerFor(store);
      expect(await materializer.isGraphAssetMaterialized(descriptorFor(v1))).toBe(true);
    });

    it('atomically materializes an absent store-locator root with its durable companion', async () => {
      const store = new OxigraphStore();
      const markerGraph = 'urn:test:rfc64-late-boundary';
      const markerSubject = 'urn:test:rfc64-late-boundary:store-locator-absent';
      const settle = vi.fn();
      const h = realHarness(store, v1, v1.meta, {
        resolveRootSnapshotAtomicCompanion: () => ({
          graphUri: markerGraph,
          subject: markerSubject,
          quads: [{
            subject: markerSubject,
            predicate: 'urn:test:entry',
            object: '"store-locator-absent"',
            graph: markerGraph,
          }],
          settle,
        }),
      });

      const summary = await h.run();

      expect(summary.failedPhases).toBe(0);
      expect(h.replaceCalls()).toBe(0);
      expect(h.atomicReplaceCalls()).toBe(1);
      expect(settle).toHaveBeenCalledWith(true);
      await expect(store.hasGraph(v1.assertionGraph)).resolves.toBe(true);
      await expect(store.query(
        `ASK { GRAPH <${markerGraph}> { <${markerSubject}> ?p ?o } }`,
      )).resolves.toMatchObject({ type: 'boolean', value: true });
    });

    it('defers an in-flight ordinary root snapshot when catalog authority takes ownership', async () => {
      const store = new OxigraphStore();
      let checks = 0;
      const h = realHarness(store, v1, v1.meta, {
        // The first check models an ordinary sync planned while legacy root
        // scope was still admitted. Authority flips while snapshot loading
        // yields, so the final pre-replace check must veto the mutation.
        ordinaryRootSnapshotApplyAllowed: () => {
          checks += 1;
          return checks === 1;
        },
      });

      const summary = await h.run();

      expect(summary.failedPhases).toBe(0);
      expect(checks).toBeGreaterThanOrEqual(2);
      expect(h.replaceCalls()).toBe(0);
      await expect(store.hasGraph(v1.assertionGraph)).resolves.toBe(false);
      expect(await distinctObjects(store, WS_META, v1.headSubject, `${DKG}shareOperationId`))
        .toEqual([]);
      expect(await distinctObjects(store, WS_META, v1.operationSubject, `${DKG}shareOperationId`))
        .toEqual([]);
    });

    it('atomically establishes a late boundary for selected recovery even when content exists', async () => {
      const store = new OxigraphStore();
      await store.insert(inGraph(v1.payload, v1.assertionGraph));
      await store.insert([...v1.meta]);
      const markerGraph = 'urn:test:rfc64-late-boundary';
      const markerSubject = 'urn:test:rfc64-late-boundary:selected';
      const settle = vi.fn();
      const h = realHarness(store, v1, v1.meta, {
        selectedRecovery: true,
        // Selected recovery is intentional under catalog authority and must
        // not be suppressed by the ordinary lane's authority gate.
        ordinaryRootSnapshotApplyAllowed: () => false,
        resolveRootSnapshotAtomicCompanion: () => ({
          graphUri: markerGraph,
          subject: markerSubject,
          quads: [{
            subject: markerSubject,
            predicate: 'urn:test:entry',
            object: '"selected"',
            graph: markerGraph,
          }],
          settle,
        }),
      });

      const summary = await h.run();

      expect(summary.failedPhases).toBe(0);
      expect(h.replaceCalls()).toBe(0);
      expect(h.atomicReplaceCalls()).toBe(1);
      expect(settle).toHaveBeenCalledWith(true);
      await expect(store.query(
        `ASK { GRAPH <${markerGraph}> { <${markerSubject}> ?p ?o } }`,
      )).resolves.toMatchObject({ type: 'boolean', value: true });
    });

    it('rejects a revoked selected recovery after exact read without preparing a companion', async () => {
      const store = new OxigraphStore();
      await store.insert(inGraph(v1.payload, v1.assertionGraph));
      await store.insert([...v1.meta]);
      const revoked = new Error('selected root recovery revoked after exact read');
      const controller = new AbortController();
      let current = true;
      const resolveCompanion = vi.fn(() => ({
        graphUri: 'urn:test:rfc64-late-boundary',
        subject: 'urn:test:rfc64-late-boundary:revoked',
        quads: [{
          subject: 'urn:test:rfc64-late-boundary:revoked',
          predicate: 'urn:test:entry',
          object: '"revoked"',
          graph: 'urn:test:rfc64-late-boundary',
        }],
      }));
      const h = realHarness(store, v1, v1.meta, {
        selectedRecovery: true,
        recoveryGuard: {
          signal: controller.signal,
          assertCurrent: () => {
            if (!current) throw revoked;
          },
        },
        onExactMaterializedGraphRead: () => {
          current = false;
          controller.abort(revoked);
        },
        resolveRootSnapshotAtomicCompanion: resolveCompanion,
      });

      const summary = await h.run();
      expect(summary.failedPhases).toBe(1);
      expect(resolveCompanion).not.toHaveBeenCalled();
      expect(h.atomicReplaceCalls()).toBe(0);
      await expect(store.query(
        'ASK { GRAPH <urn:test:rfc64-late-boundary> { ?s ?p ?o } }',
      )).resolves.toMatchObject({ type: 'boolean', value: false });
    });

    it('backfills an already-materialized graph-locator descriptor from verified stored bytes', async () => {
      const store = new OxigraphStore();
      await store.insert(inGraph(v1.payload, v1.assertionGraph));
      const graphLocatorMeta = v1.meta.map((quad) => (
        quad.predicate === `${DKG}publicSnapshotRef`
          ? {
              ...quad,
              predicate: `${DKG}publicSnapshotGraph`,
              object: workspaceKnowledgeAssetOperationSnapshotGraph(CG, v1.operationId),
            }
          : quad
      ));
      await store.insert(graphLocatorMeta);
      const markerGraph = 'urn:test:rfc64-late-boundary';
      const markerSubject = 'urn:test:rfc64-late-boundary:graph-locator';
      const h = realHarness(store, v1, graphLocatorMeta, {
        selectedRecovery: true,
        preloadSnapshot: false,
        resolveRootSnapshotAtomicCompanion: () => ({
          graphUri: markerGraph,
          subject: markerSubject,
          quads: [{
            subject: markerSubject,
            predicate: 'urn:test:entry',
            object: '"graph-locator"',
            graph: markerGraph,
          }],
        }),
      });

      const summary = await h.run();

      expect(summary.failedPhases).toBe(0);
      expect(h.atomicReplaceCalls()).toBe(1);
      await expect(store.query(
        `ASK { GRAPH <${markerGraph}> { <${markerSubject}> ?p ?o } }`,
      )).resolves.toMatchObject({ type: 'boolean', value: true });
    });

    it('does not backfill a graph-locator root when ordinary catalog authority denies it', async () => {
      const store = new OxigraphStore();
      await store.insert(inGraph(v1.payload, v1.assertionGraph));
      const graphLocatorMeta = v1.meta.map((quad) => (
        quad.predicate === `${DKG}publicSnapshotRef`
          ? {
              ...quad,
              predicate: `${DKG}publicSnapshotGraph`,
              object: workspaceKnowledgeAssetOperationSnapshotGraph(CG, v1.operationId),
            }
          : quad
      ));
      await store.insert(graphLocatorMeta);
      const markerGraph = 'urn:test:rfc64-late-boundary';
      const markerSubject = 'urn:test:rfc64-late-boundary:graph-locator-denied';
      const resolveCompanion = vi.fn(() => ({
        graphUri: markerGraph,
        subject: markerSubject,
        quads: [{
          subject: markerSubject,
          predicate: 'urn:test:entry',
          object: '"graph-locator-denied"',
          graph: markerGraph,
        }],
      }));
      const h = realHarness(store, v1, graphLocatorMeta, {
        preloadSnapshot: false,
        ordinaryRootSnapshotApplyAllowed: () => false,
        resolveRootSnapshotAtomicCompanion: resolveCompanion,
      });

      const summary = await h.run();

      expect(summary.failedPhases).toBe(0);
      expect(resolveCompanion).not.toHaveBeenCalled();
      expect(h.replaceCalls()).toBe(0);
      expect(h.atomicReplaceCalls()).toBe(0);
      await expect(store.query(
        `ASK { GRAPH <${markerGraph}> { <${markerSubject}> ?p ?o } }`,
      )).resolves.toMatchObject({ type: 'boolean', value: false });
    });

    it('does not backfill a stale graph-locator root when the stored head outranks it', async () => {
      const store = new OxigraphStore();
      await store.insert(inGraph(v1.payload, v1.assertionGraph));
      await store.insert([...v2.meta]);
      const graphLocatorMeta = v1.meta.map((quad) => (
        quad.predicate === `${DKG}publicSnapshotRef`
          ? {
              ...quad,
              predicate: `${DKG}publicSnapshotGraph`,
              object: workspaceKnowledgeAssetOperationSnapshotGraph(CG, v1.operationId),
            }
          : quad
      ));
      const markerGraph = 'urn:test:rfc64-late-boundary';
      const markerSubject = 'urn:test:rfc64-late-boundary:graph-locator-stale';
      const resolveCompanion = vi.fn(() => ({
        graphUri: markerGraph,
        subject: markerSubject,
        quads: [{
          subject: markerSubject,
          predicate: 'urn:test:entry',
          object: '"graph-locator-stale"',
          graph: markerGraph,
        }],
      }));
      const h = realHarness(store, v1, graphLocatorMeta, {
        preloadSnapshot: false,
        ordinaryRootSnapshotApplyAllowed: () => true,
        resolveRootSnapshotAtomicCompanion: resolveCompanion,
      });

      const summary = await h.run();

      expect(summary.failedPhases).toBe(0);
      expect(resolveCompanion).not.toHaveBeenCalled();
      expect(h.replaceCalls()).toBe(0);
      expect(h.atomicReplaceCalls()).toBe(0);
      const { materializer } = materializerFor(store);
      expect(await materializer.isGraphAssetMaterialized(descriptorFor(v1))).toBe(true);
      expect(await materializer.readStoredHead(descriptorFor(v1))).toEqual({
        version: '2',
        needsRepair: false,
        shareOperationId: 'op-v2',
      });
      await expect(store.query(
        `ASK { GRAPH <${markerGraph}> { <${markerSubject}> ?p ?o } }`,
      )).resolves.toMatchObject({ type: 'boolean', value: false });
    });

    it('atomically materializes an absent graph-locator root instead of bulk-inserting it', async () => {
      const store = new OxigraphStore();
      const sourceGraph = workspaceKnowledgeAssetOperationSnapshotGraph(CG, v1.operationId);
      const graphLocatorMeta = v1.meta.map((quad) => (
        quad.predicate === `${DKG}publicSnapshotRef`
          ? {
              ...quad,
              predicate: `${DKG}publicSnapshotGraph`,
              object: sourceGraph,
            }
          : quad
      ));
      const markerGraph = 'urn:test:rfc64-late-boundary';
      const markerSubject = 'urn:test:rfc64-late-boundary:graph-locator-absent';
      const settle = vi.fn();
      const h = realHarness(store, v1, graphLocatorMeta, {
        selectedRecovery: true,
        preloadSnapshot: false,
        omitSnapshotStore: true,
        servedDataQuads: inGraph(v1.payload, sourceGraph),
        resolveRootSnapshotAtomicCompanion: () => ({
          graphUri: markerGraph,
          subject: markerSubject,
          quads: [{
            subject: markerSubject,
            predicate: 'urn:test:entry',
            object: '"graph-locator-absent"',
            graph: markerGraph,
          }],
          settle,
        }),
      });

      const summary = await h.run();

      expect(summary.failedPhases).toBe(0);
      expect(h.replaceCalls()).toBe(0);
      expect(h.atomicReplaceCalls()).toBe(1);
      expect(settle).toHaveBeenCalledWith(true);
      await expect(store.hasGraph(v1.assertionGraph)).resolves.toBe(true);
      await expect(store.hasGraph(sourceGraph)).resolves.toBe(false);
      await expect(store.query(
        `ASK { GRAPH <${markerGraph}> { <${markerSubject}> ?p ?o } }`,
      )).resolves.toMatchObject({ type: 'boolean', value: true });
    });

    it('replaces an equal-count older version and leaves ONE unambiguous head', async () => {
      // Start as a node that fully holds version 1 — content AND metadata.
      // Version 2 has the SAME quad count. The catch-up must (a) see through
      // the equal count via the digest, (b) replace the graph, and (c) swap
      // the head so the LIMIT-1 production reader resolves version 2 — not an
      // arbitrary row from a v1+v2 union pile-up.
      const store = new OxigraphStore();
      await store.insert([...v1.meta]);
      await store.insert(inGraph(v1.payload, v1.assertionGraph));
      const h = realHarness(store, v2);

      const summary = await h.run();
      expect(summary.failedPhases).toBe(0);
      expect(h.replaceCalls()).toBe(1);

      // Graph content is now v2's.
      const { materializer } = materializerFor(store);
      expect(await materializer.isGraphAssetMaterialized(descriptorFor(v2))).toBe(true);
      expect(await materializer.isGraphAssetMaterialized(descriptorFor(v1))).toBe(false);

      // Exactly one head version / operation reference remains.
      expect(await distinctObjects(store, WS_META, v2.headSubject, `${DKG}assertionVersion`))
        .toEqual([`"2"^^<${XSD_INTEGER}>`]);
      expect(await distinctObjects(store, WS_META, v2.headSubject, `${DKG}shareOperationId`))
        .toEqual(['"op-v2"']);
      // The old operation's rows are gone, the new one's are present.
      expect(await distinctObjects(store, WS_META, v1.operationSubject, `${DKG}shareOperationId`)).toEqual([]);
      expect(await distinctObjects(store, WS_META, v2.operationSubject, `${DKG}shareOperationId`)).toEqual(['"op-v2"']);

      // The LIMIT-1 production reader resolves version 2 unambiguously.
      const head = await resolveKnowledgeAssetWorkspaceHead({
        store,
        graphManager: new GraphManager(store),
        contextGraphId: CG,
        kaUal: UAL,
      });
      expect(head?.assertionVersion).toBe('2');
      expect(head?.shareOperationId).toBe('op-v2');

      // A second round is a pure no-op: the real digest guard skips (which
      // also proves the digest survives the store round-trip — no churn).
      const again = await h.run();
      expect(again.failedPhases).toBe(0);
      expect(h.replaceCalls()).toBe(1);
    });

    it('recovers equivalent originator and storage-ACK heads and stores one current pointer', async () => {
      // A later StorageACK can persist the exact same assertion under its own
      // deterministic operation id while an older originator head is replayed
      // by durable metadata sync. This is the production residue observed in
      // the 400/400 canary run: two operation pointers, identical content and
      // policy, different timestamps. It is recoverable, not corrupt.
      const storageAck = share(1, 'storage-ack-equivalent', 'version-one');
      const storageAckMeta = storageAck.meta.map((row) =>
        row.subject === storageAck.operationSubject && row.predicate === `${DKG}publishedAt`
          ? { ...row, object: '"1970-01-01T00:00:01.000Z"^^<http://www.w3.org/2001/XMLSchema#dateTime>' }
          : row);
      const servedMeta = [
        ...v1.meta,
        ...storageAckMeta.filter((row) => row.subject === storageAck.operationSubject),
        ...storageAckMeta.filter((row) =>
          row.subject === storageAck.headSubject && row.predicate === `${DKG}shareOperationId`),
      ];

      const parsed = parseGraphScopedSwmRecoveryDescriptors({
        contextGraphId: CG,
        metaQuads: servedMeta,
      });
      expect(parsed).toHaveLength(1);
      expect(parsed[0]?.shareOperationId).toBe('storage-ack-equivalent');
      expect(parsed[0]?.metadataQuads.filter((row) =>
        row.subject === storageAck.headSubject && row.predicate === `${DKG}shareOperationId`))
        .toEqual([expect.objectContaining({ object: '"storage-ack-equivalent"' })]);

      const store = new OxigraphStore();
      const h = realHarness(store, storageAck, servedMeta);
      const summary = await h.run();
      expect(summary.failedPhases).toBe(0);
      expect(await distinctObjects(store, WS_META, storageAck.headSubject, `${DKG}shareOperationId`))
        .toEqual(['"storage-ack-equivalent"']);
    });

    it('accepts an omitted legacy policy and an explicitly persisted effective default', () => {
      const storageAck = share(1, 'storage-ack-explicit-default', 'version-one');
      const legacyOriginator = v1.meta.filter((row) => !(
        row.subject === v1.operationSubject && row.predicate === `${DKG}accessPolicy`
      ));
      const servedMeta = [
        ...legacyOriginator,
        ...storageAck.meta.filter((row) => row.subject === storageAck.operationSubject),
        ...storageAck.meta.filter((row) =>
          row.subject === storageAck.headSubject && row.predicate === `${DKG}shareOperationId`),
      ];

      expect(parseGraphScopedSwmRecoveryDescriptors({
        contextGraphId: CG,
        metaQuads: servedMeta,
      })).toHaveLength(1);
    });

    it.each([
      'canonical commitment',
      'access policy',
      'allowed peers',
      'publisher identity',
      'author identity',
    ])('rejects equivalent aliases that disagree on %s', (field) => {
      const storageAck = share(1, `storage-ack-${field.replaceAll(' ', '-')}`, 'version-one');
      let localRows = [...v1.meta];
      let remoteRows = [...storageAck.meta];
      const replace = (rows: Quad[], subject: string, predicate: string, object: string) => rows.map(
        (row) => row.subject === subject && row.predicate === predicate ? { ...row, object } : row,
      );
      if (field === 'canonical commitment') {
        remoteRows = replace(
          remoteRows,
          storageAck.operationSubject,
          `${DKG}publicQuadsCount`,
          `"3"^^<${XSD_INTEGER}>`,
        );
      } else if (field === 'access policy') {
        remoteRows = replace(
          remoteRows,
          storageAck.operationSubject,
          `${DKG}accessPolicy`,
          '"ownerOnly"',
        );
      } else if (field === 'allowed peers') {
        localRows = replace(localRows, v1.operationSubject, `${DKG}accessPolicy`, '"allowList"');
        remoteRows = replace(
          remoteRows,
          storageAck.operationSubject,
          `${DKG}accessPolicy`,
          '"allowList"',
        );
        localRows.push({
          subject: v1.operationSubject,
          predicate: `${DKG}allowedPeer`,
          object: '"peer-a"',
          graph: WS_META,
        });
        remoteRows.push({
          subject: storageAck.operationSubject,
          predicate: `${DKG}allowedPeer`,
          object: '"peer-b"',
          graph: WS_META,
        });
      } else if (field === 'publisher identity') {
        remoteRows = replace(
          remoteRows,
          storageAck.operationSubject,
          `${DKG}publisherPeerId`,
          '"peer-other"',
        );
      } else {
        remoteRows = replace(
          remoteRows,
          storageAck.operationSubject,
          'http://www.w3.org/ns/prov#wasAttributedTo',
          '"peer-other"',
        );
      }
      const servedMeta = [
        ...localRows,
        ...remoteRows.filter((row) => row.subject === storageAck.operationSubject),
        ...remoteRows.filter((row) =>
          row.subject === storageAck.headSubject && row.predicate === `${DKG}shareOperationId`),
      ];

      expect(() => parseGraphScopedSwmRecoveryDescriptors({
        contextGraphId: CG,
        metaQuads: servedMeta,
      })).toThrow(/ambiguous shareOperationId/);
    });

    it('materializes from an older graph locator while retaining the newer display alias', async () => {
      const storageAck = share(1, 'storage-ack-locatorless', 'version-one');
      const snapshotGraph = `did:dkg:context-graph:${CG}/_shared_memory_snapshots/_/${v1.operationId}/ka`;
      const graphBackedOriginator = [
        ...v1.meta.filter((row) => !(
          row.subject === v1.operationSubject && row.predicate === `${DKG}publicSnapshotRef`
        )),
        {
          subject: v1.operationSubject,
          predicate: `${DKG}publicSnapshotGraph`,
          object: snapshotGraph,
          graph: WS_META,
        },
      ];
      const locatorlessStorageAck = storageAck.meta
        .filter((row) => !(
          row.subject === storageAck.operationSubject
          && (row.predicate === `${DKG}publicSnapshotRef`
            || row.predicate === `${DKG}publicSnapshotGraph`)
        ))
        .map((row) => row.subject === storageAck.operationSubject
          && row.predicate === `${DKG}publishedAt`
          ? { ...row, object: '"1970-01-01T00:00:01.000Z"^^<http://www.w3.org/2001/XMLSchema#dateTime>' }
          : row);
      const servedMeta = [
        ...graphBackedOriginator,
        ...locatorlessStorageAck.filter((row) => row.subject === storageAck.operationSubject),
        ...locatorlessStorageAck.filter((row) =>
          row.subject === storageAck.headSubject && row.predicate === `${DKG}shareOperationId`),
      ];
      const [descriptor] = parseGraphScopedSwmRecoveryDescriptors({
        contextGraphId: CG,
        metaQuads: servedMeta,
      });
      expect(descriptor).toMatchObject({
        shareOperationId: storageAck.operationId,
        snapshotSource: {
          shareOperationId: v1.operationId,
          locator: { kind: 'graph', graph: snapshotGraph },
        },
      });
      await expect(materializeGraphScopedSwmRecoveryAsset({
        descriptor: descriptor!,
        fetchedDataQuads: inGraph(v1.payload, snapshotGraph),
      })).resolves.toMatchObject({ quads: inGraph(v1.payload, v1.assertionGraph) });
    });

    it('carries the complete three-locator alias class into manifest selection', () => {
      const display = share(1, 'alias-display', 'version-one');
      const graphAlias = share(1, 'alias-graph', 'version-one');
      const persistedAlias = share(1, 'alias-persisted', 'version-one');
      const snapshotGraph = `did:dkg:context-graph:${CG}/_shared_memory_snapshots/_/${graphAlias.operationId}/ka`;
      const withTimestamp = (rows: readonly Quad[], subject: string, timestamp: string) => rows.map(
        (row) => row.subject === subject && row.predicate === `${DKG}publishedAt`
          ? { ...row, object: `"${timestamp}"^^<http://www.w3.org/2001/XMLSchema#dateTime>` }
          : row,
      );
      const displayRows = withTimestamp(
        display.meta.filter((row) => !(row.subject === display.operationSubject
          && row.predicate === `${DKG}publicSnapshotRef`)),
        display.operationSubject,
        '1970-01-01T00:00:02.000Z',
      );
      const graphRows = withTimestamp([
        ...graphAlias.meta.filter((row) => !(row.subject === graphAlias.operationSubject
          && row.predicate === `${DKG}publicSnapshotRef`)),
        {
          subject: graphAlias.operationSubject,
          predicate: `${DKG}publicSnapshotGraph`,
          object: snapshotGraph,
          graph: WS_META,
        },
      ], graphAlias.operationSubject, '1970-01-01T00:00:01.000Z');
      const persistedRows = persistedAlias.meta.map((row) => (
        row.subject === persistedAlias.operationSubject
          && row.predicate === `${DKG}publicSnapshotRef`
          ? { ...row, object: `"sha256:${'8'.repeat(64)}"` }
          : row
      ));
      const servedMeta = [
        ...displayRows,
        ...graphRows.filter((row) => row.subject === graphAlias.operationSubject),
        ...graphRows.filter((row) => row.subject === graphAlias.headSubject
          && row.predicate === `${DKG}shareOperationId`),
        ...persistedRows.filter((row) => row.subject === persistedAlias.operationSubject),
        ...persistedRows.filter((row) => row.subject === persistedAlias.headSubject
          && row.predicate === `${DKG}shareOperationId`),
      ];

      const [descriptor] = parseGraphScopedSwmRecoveryDescriptors({
        contextGraphId: CG,
        metaQuads: servedMeta,
      });
      expect(descriptor).toMatchObject({
        shareOperationId: display.operationId,
        snapshotSource: {
          shareOperationId: graphAlias.operationId,
          locator: { kind: 'graph', graph: snapshotGraph },
        },
      });
      expect(new Set(descriptor?.equivalentOperationSubjects)).toEqual(new Set([
        display.operationSubject,
        graphAlias.operationSubject,
        persistedAlias.operationSubject,
      ]));
      const manifestQuads = canonicalGraphScopedSnapshotManifestQuads(
        servedMeta,
        [descriptor!],
      );
      expect(new Set(manifestQuads
        .filter((row) => row.predicate === `${DKG}publicQuadsDigest`)
        .map((row) => row.subject))).toEqual(new Set([graphAlias.operationSubject]));
      expect(collectPublicSnapshotMetadata(manifestQuads)).toEqual([]);
      expect(descriptor?.metadataQuads).toContainEqual(expect.objectContaining({
        subject: display.headSubject,
        predicate: `${DKG}shareOperationId`,
        object: `"${display.operationId}"`,
      }));
    });

    it('requests and materializes the persisted ref from an older equivalent alias', async () => {
      const selected = share(1, 'storage-ack-digest-fallback', 'version-one');
      const persistedRef = `sha256:${'9'.repeat(64)}`;
      const olderPersisted = v1.meta.map((row) => (
        row.subject === v1.operationSubject && row.predicate === `${DKG}publicSnapshotRef`
          ? { ...row, object: `"${persistedRef}"` }
          : row
      ));
      const newerDigestFallback = selected.meta
        .filter((row) => !(
          row.subject === selected.operationSubject
          && (row.predicate === `${DKG}publicSnapshotRef`
            || row.predicate === `${DKG}publicSnapshotGraph`)
        ))
        .map((row) => row.subject === selected.operationSubject
          && row.predicate === `${DKG}publishedAt`
          ? { ...row, object: '"1970-01-01T00:00:01.000Z"^^<http://www.w3.org/2001/XMLSchema#dateTime>' }
          : row);
      const servedMeta = [
        ...olderPersisted,
        ...newerDigestFallback.filter((row) => row.subject === selected.operationSubject),
        ...newerDigestFallback.filter((row) => (
          row.subject === selected.headSubject && row.predicate === `${DKG}shareOperationId`
        )),
      ];
      const [descriptor] = parseGraphScopedSwmRecoveryDescriptors({
        contextGraphId: CG,
        metaQuads: servedMeta,
      });
      expect(descriptor).toMatchObject({
        shareOperationId: selected.operationId,
        snapshotSource: {
          shareOperationId: v1.operationId,
          locator: { kind: 'store', ref: persistedRef, provenance: 'persisted-ref' },
        },
      });
      expect(collectPublicSnapshotMetadata(
        canonicalGraphScopedSnapshotManifestQuads(servedMeta, [descriptor!]),
      ).map((snapshot) => snapshot.ref)).toEqual([persistedRef]);

      const directory = await mkdtemp(join(tmpdir(), 'dkg-swm-alias-snapshot-'));
      const snapshotStore = new FileWorkspacePublicSnapshotStore(directory, undefined, {
        gc: { enabled: false },
      });
      const requestedRefs: string[] = [];
      let networkAvailable = true;
      const store = new OxigraphStore();
      const h = realHarness(store, selected, servedMeta, {
        preloadSnapshot: false,
        snapshotStore,
        onSnapshotRequest: (ref) => {
          if (!networkAvailable) throw new Error('snapshot source unavailable');
          requestedRefs.push(ref);
        },
      });
      try {
        const summary = await h.run();
        expect(summary).toMatchObject({
          failedPhases: 0,
          swmCoverage: { snapshotsTotal: 1, snapshotsResolved: 1 },
        });
        expect(requestedRefs).toEqual([persistedRef]);
        expect(await store.countQuads(v1.assertionGraph)).toBe(v1.payload.length);

        networkAvailable = false;
        await expect(h.run()).resolves.toMatchObject({
          failedPhases: 0,
          swmCoverage: { snapshotsTotal: 1, snapshotsResolved: 1 },
        });
        expect(requestedRefs).toEqual([persistedRef]);
        await expect(resolveKnowledgeAssetWorkspaceHead({
          store,
          graphManager: new GraphManager(store),
          contextGraphId: CG,
          kaUal: UAL,
        })).resolves.toMatchObject({ shareOperationId: selected.operationId });
      } finally {
        snapshotStore.stopGarbageCollection();
        await store.close();
        await rm(directory, { recursive: true, force: true });
      }
    });

    it('still fails closed when two head operations disagree on content', () => {
      const conflicting = share(1, 'op-conflicting', 'different-content');
      const poisonedMeta = [
        ...v1.meta,
        ...conflicting.meta.filter((row) => row.subject === conflicting.operationSubject),
        ...conflicting.meta.filter((row) =>
          row.subject === conflicting.headSubject && row.predicate === `${DKG}shareOperationId`),
      ];
      expect(() => parseGraphScopedSwmRecoveryDescriptors({
        contextGraphId: CG,
        metaQuads: poisonedMeta,
      })).toThrow(/ambiguous shareOperationId/);
    });

    describe('what a catch-up finds the node already holds (#3296)', () => {
      // A member that received a graph's writes before its catch-up ran is
      // served content it already has, and nothing is inserted. Readiness can
      // still rest on that round: every asset found already held is counted,
      // and an asset left to the catalog lane is counted apart, never as held.
      const graphLocator = (fixture: typeof v1): Quad[] => fixture.meta.map((quad) => (
        quad.predicate === `${DKG}publicSnapshotRef`
          ? {
              ...quad,
              predicate: `${DKG}publicSnapshotGraph`,
              object: workspaceKnowledgeAssetOperationSnapshotGraph(CG, fixture.operationId),
            }
          : quad
      ));
      const boundary = () => ({
        graphUri: 'urn:test:rfc64-late-boundary',
        subject: 'urn:test:rfc64-late-boundary:held',
        quads: [{
          subject: 'urn:test:rfc64-late-boundary:held',
          predicate: 'urn:test:entry',
          object: '"held"',
          graph: 'urn:test:rfc64-late-boundary',
        }],
      });

      it('counts a snapshot the node already holds; nothing is inserted and nothing is missing', async () => {
        const store = new OxigraphStore();
        await store.insert([...v1.meta]);
        await store.insert(inGraph(v1.payload, v1.assertionGraph));
        const h = realHarness(store, v1);

        const summary = await h.run();

        expect(summary).toMatchObject({
          failedPhases: 0,
          insertedDataTriples: 0,
          alreadyHeldAssets: 1,
          catalogDeferredAssets: 0,
          swmCoverage: { snapshotsTotal: 1, snapshotsResolved: 1, missingCount: 0, manifestComplete: true },
        });
        expect(summary.completedPhases).toBeGreaterThan(0);
        expect(h.replaceCalls()).toBe(0);
        expect(sharedMemoryRoundFoundNothingMissing(summary)).toBe(true);
      });

      it('counts a snapshot that a newer stored version supersedes', async () => {
        const store = new OxigraphStore();
        await store.insert([...v2.meta]);
        await store.insert(inGraph(v2.payload, v2.assertionGraph));
        const h = realHarness(store, v1);

        const summary = await h.run();

        expect(summary).toMatchObject({
          failedPhases: 0, insertedDataTriples: 0, alreadyHeldAssets: 1, supersededUnprovenAssets: 0,
        });
        expect(h.replaceCalls()).toBe(0);
        expect(sharedMemoryRoundFoundNothingMissing(summary)).toBe(true);
      });

      // A newer stored head is kept either way, but it proves the asset held
      // only with its own content in the store. The first row is the review's
      // case: v2's metadata alone in an empty store, then the peer's v1 snapshot.
      it.each([
        ['only its metadata', () => [...v2.meta]],
        ['the older version\'s bytes under it', () => [...v2.meta, ...inGraph(v1.payload, v2.assertionGraph)]],
      ])('reports a snapshot missing when the newer stored head it keeps has %s', async (_state, seed) => {
        const store = new OxigraphStore();
        await store.insert(seed());
        const h = realHarness(store, v1);

        const summary = await h.run();

        expect(summary).toMatchObject({
          failedPhases: 0,
          insertedDataTriples: 0,
          alreadyHeldAssets: 0,
          supersededUnprovenAssets: 1,
          swmCoverage: { snapshotsTotal: 1, snapshotsResolved: 0, missingCount: 1, manifestComplete: true },
        });
        expect(sharedMemoryRoundFoundNothingMissing(summary)).toBe(false);
        // Never overwritten with the older snapshot: the head stays v2.
        expect(h.replaceCalls()).toBe(0);
        const { materializer } = materializerFor(store);
        expect(await materializer.readStoredHead(descriptorFor(v1)))
          .toEqual({ version: '2', needsRepair: false, shareOperationId: 'op-v2' });
      });

      it('counts an asset the round writes as data, not as held', async () => {
        const h = realHarness(new OxigraphStore(), v1);

        const summary = await h.run();

        expect(summary.insertedDataTriples).toBeGreaterThan(0);
        expect(summary).toMatchObject({ failedPhases: 0, alreadyHeldAssets: 0 });
        expect(sharedMemoryRoundFoundNothingMissing(summary)).toBe(false);
      });

      it('counts a root snapshot left to the catalog lane as deferred, never as held', async () => {
        const store = new OxigraphStore();
        await store.insert([...v1.meta]);
        await store.insert(inGraph(v1.payload, v1.assertionGraph));
        const h = realHarness(store, v1, v1.meta, { ordinaryRootSnapshotApplyAllowed: () => false });

        const summary = await h.run();

        expect(summary).toMatchObject({ failedPhases: 0, alreadyHeldAssets: 0, catalogDeferredAssets: 1 });
        expect(sharedMemoryRoundFoundNothingMissing(summary)).toBe(false);
      });

      it.each([false, true])(
        'counts a graph-locator root the node already holds (durable boundary: %s)',
        async (withBoundary) => {
          const store = new OxigraphStore();
          const meta = graphLocator(v1);
          await store.insert(inGraph(v1.payload, v1.assertionGraph));
          await store.insert(meta);
          const h = realHarness(store, v1, meta, {
            selectedRecovery: true,
            preloadSnapshot: false,
            ...(withBoundary ? { resolveRootSnapshotAtomicCompanion: boundary } : {}),
          });

          const summary = await h.run();

          expect(summary).toMatchObject({
            failedPhases: 0, insertedDataTriples: 0, alreadyHeldAssets: 1, catalogDeferredAssets: 0,
          });
          expect(h.atomicReplaceCalls()).toBe(withBoundary ? 1 : 0);
          expect(sharedMemoryRoundFoundNothingMissing(summary)).toBe(true);
        },
      );

      it('counts a graph-locator root that a newer stored head supersedes', async () => {
        const store = new OxigraphStore();
        await store.insert(inGraph(v2.payload, v2.assertionGraph));
        await store.insert([...v2.meta]);
        const h = realHarness(store, v1, graphLocator(v1), {
          preloadSnapshot: false,
          ordinaryRootSnapshotApplyAllowed: () => true,
        });

        const summary = await h.run();

        expect(summary).toMatchObject({
          failedPhases: 0, insertedDataTriples: 0, alreadyHeldAssets: 1, supersededUnprovenAssets: 0,
        });
        expect(sharedMemoryRoundFoundNothingMissing(summary)).toBe(true);
      });

      // No snapshot ref covers a graph-locator root, so only the count keeps a
      // round from reading as complete when the newer head's content is absent.
      it.each([
        ['only its metadata', () => [...v2.meta]],
        ['the older version\'s bytes under it', () => [...v2.meta, ...inGraph(v1.payload, v1.assertionGraph)]],
      ])('leaves a graph-locator root missing when the newer stored head it keeps has %s', async (_state, seed) => {
        const store = new OxigraphStore();
        await store.insert(seed());
        const h = realHarness(store, v1, graphLocator(v1), {
          preloadSnapshot: false,
          ordinaryRootSnapshotApplyAllowed: () => true,
        });

        const summary = await h.run();

        expect(summary).toMatchObject({
          failedPhases: 0, insertedDataTriples: 0, alreadyHeldAssets: 0, supersededUnprovenAssets: 1,
        });
        expect(summary.swmCoverage).toBeUndefined();
        expect(h.replaceCalls()).toBe(0);
        expect(sharedMemoryRoundFoundNothingMissing(summary)).toBe(false);
      });

      it('a held asset beside one missing under a newer stored head does not prove the round', async () => {
        const otherUal = 'did:dkg:hardhat:31337/0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb/10';
        const otherV1 = share(1, 'op-other-v1', 'other-one', otherUal);
        const otherV2 = share(2, 'op-other-v2', 'other-two', otherUal);
        const store = new OxigraphStore();
        await store.insert([...graphLocator(v1), ...inGraph(v1.payload, v1.assertionGraph)]);
        await store.insert([...otherV2.meta]);
        const h = realHarness(store, v1, [...graphLocator(v1), ...graphLocator(otherV1)], {
          preloadSnapshot: false,
          ordinaryRootSnapshotApplyAllowed: () => true,
        });

        const summary = await h.run();

        expect(summary).toMatchObject({ failedPhases: 0, alreadyHeldAssets: 1, supersededUnprovenAssets: 1 });
        expect(sharedMemoryRoundFoundNothingMissing(summary)).toBe(false);
      });

      it.each([1, 2])(
        'counts a graph-locator root left to the catalog lane at authority check %i as deferred',
        async (deniedAtCheck) => {
          const store = new OxigraphStore();
          const meta = graphLocator(v1);
          await store.insert(inGraph(v1.payload, v1.assertionGraph));
          await store.insert(meta);
          let checks = 0;
          const h = realHarness(store, v1, meta, {
            preloadSnapshot: false,
            ordinaryRootSnapshotApplyAllowed: () => {
              checks += 1;
              return checks < deniedAtCheck;
            },
          });

          const summary = await h.run();

          expect(checks).toBe(deniedAtCheck);
          expect(summary).toMatchObject({ failedPhases: 0, alreadyHeldAssets: 0, catalogDeferredAssets: 1 });
          expect(sharedMemoryRoundFoundNothingMissing(summary)).toBe(false);
        },
      );
    });
  });
});

/**
 * T9 / T9b (#2050) — a PARTIAL round must leave its own progress readable.
 *
 * The G7 defect: `replaceHeadMetadata` is delete-only, and the only statement
 * that writes head rows — `storeInsert(processed.verifiedMeta)` — sits BELOW the
 * `continue` on the incomplete branch. So a round that materializes some KAs and
 * then abandons the rest writes their assertion graphs and no head rows at all:
 * content present, heads absent, invisible to every head reader. That is the
 * r26 residual.
 *
 * This needs no Chunk 2 yield to reproduce. A snapshot-phase fetch that returns
 * `completed: false` already drives `syncPublicSnapshotsForMeta` to its early
 * return, which makes `snapshotPhaseUsable` false and skips the bulk insert —
 * the same branch a deadline yield will take.
 *
 * Asserted over the FULL final quad set rather than per-KA presence, so an
 * over-broad "insert everything" implementation fails here too: heads must exist
 * for exactly the KAs that were materialized, and for no others.
 */
/**
 * Runs a round over `shares` where the first `materializeCount` snapshots are
 * pre-cached (so they materialize from cache) and the next one is NOT cached
 * and its network fetch returns incomplete — the partial-round branch.
 */
async function runPartial(store: OxigraphStore, shares: ReturnType<typeof manifest>, materializeCount: number) {
  const snapshotStore = new MemorySnapshotStore();
  for (const s of shares.slice(0, materializeCount)) {
    await snapshotStore.putSnapshot({ digest: s.digest, quads: s.payload });
  }
  const { materializer } = materializerFor(store);
  return runSharedMemorySync({
    mode: { kind: 'ordinary' },
    ctx,
    remotePeerId: 'peer-source',
    contextGraphIds: [CG],
    createContextGraphSyncDeadline: () => Number.MAX_SAFE_INTEGER,
    fetchSyncPages: async (_c, _p, _cg, _inc, phase): Promise<SyncPageResult> => {
      if (phase === 'meta') {
        const quads = shares.flatMap((s) => s.meta);
        return { quads, bytesReceived: 0, resumedFromOffset: 0, nextOffset: quads.length, checkpointKey: 'k', completed: true, timedOut: false };
      }
      if (phase === 'snapshot') {
        // The uncached snapshot cannot be served: the phase ends incomplete,
        // which is exactly what a mid-list deadline produces.
        return { quads: [], bytesReceived: 0, resumedFromOffset: 0, nextOffset: 0, checkpointKey: 'snap', completed: false, timedOut: true };
      }
      return { quads: [], bytesReceived: 0, resumedFromOffset: 0, nextOffset: 0, checkpointKey: 'k', completed: true, timedOut: false };
    },
    processSharedMemoryBatch: async (wsDataQuads, wsMetaQuads) => ({
      verifiedData: wsDataQuads, verifiedMeta: wsMetaQuads,
      totalFetchedDataQuads: wsDataQuads.length, totalFetchedMetaQuads: wsMetaQuads.length,
      droppedDataTriples: 0, emptyResponses: 0, entityCreators: [],
    }),
    ensureContextGraph: async () => {},
    storeInsert: async (quads) => { await store.insert(quads); },
    snapshotMaterializer: materializer,
    publicSnapshotStore: snapshotStore,
    deleteCheckpoint: () => {},
    setCheckpoint: () => {},
    ensureOwnedMap: () => new Map(),
    logInfo: () => {}, logWarn: () => {}, logDebug: () => {},
  });
}

describe('T9 — a partial round leaves content AND head rows for what it materialized', () => {
  const stores: OxigraphStore[] = [];
  afterEach(async () => { await Promise.all(stores.splice(0).map((s) => s.close().catch(() => {}))); });

  /** Which of these KAs currently carry ANY head row in the store. */
  async function headsPresent(store: TripleStore, shares: ReturnType<typeof manifest>): Promise<string[]> {
    const present: string[] = [];
    for (const s of shares) {
      const r = await store.query(`ASK { GRAPH <${WS_META}> { <${s.headSubject}> ?p ?o } }`);
      if (r.type === 'boolean' && r.value) present.push(s.headSubject);
    }
    return present.sort();
  }

  async function graphsPresent(store: TripleStore, shares: ReturnType<typeof manifest>): Promise<string[]> {
    const present: string[] = [];
    for (const s of shares) {
      const r = await store.query(`ASK { GRAPH <${s.assertionGraph}> { ?s ?p ?o } }`);
      if (r.type === 'boolean' && r.value) present.push(s.assertionGraph);
    }
    return present.sort();
  }


  it('writes head rows for exactly the KAs it materialized, and none for the rest', async () => {
    const store = new OxigraphStore();
    stores.push(store);
    const shares = manifest(5);

    await runPartial(store, shares, 2);

    // The two cached KAs were written to the store...
    expect(await graphsPresent(store, shares))
      .toEqual([shares[0]!.assertionGraph, shares[1]!.assertionGraph].sort());

    // ...and their heads must be readable, or the content is invisible to every
    // head reader. PRE-FIX THIS IS `[]`: the bulk meta insert is skipped on the
    // incomplete branch and nothing else writes a head row.
    expect(await headsPresent(store, shares))
      .toEqual([shares[0]!.headSubject, shares[1]!.headSubject].sort());
  });

  it('does not certify a KA it never materialized', async () => {
    // The over-broad direction: an implementation that inserts all verified meta
    // on the partial branch would stamp head rows for KAs 3-5, whose assertion
    // graphs were never written — a head certifying an unwritten graph, which is
    // the precise failure the withhold rule exists to prevent.
    const store = new OxigraphStore();
    stores.push(store);
    const shares = manifest(5);

    await runPartial(store, shares, 2);

    const heads = await headsPresent(store, shares);
    for (const s of shares.slice(2)) {
      expect(heads).not.toContain(s.headSubject);
    }
  });
});

/**
 * T9b (#2050) — the r26 RESIDUAL: content already materialized, head row absent
 * or stale. Nothing rewrites it pre-fix, so the KA stays invisible forever.
 *
 * This is the third head-deleting exit, and it is the one neither T9 row can
 * reach: both of those go through the MATERIALIZE path, while this state short-
 * circuits at `isGraphAssetMaterialized() === true` and returns early. A node
 * that ran a partial round before the fix is left in exactly this state — the
 * graph is written, so the content guard says "already materialized", and the
 * head that would advertise it was deleted and never rewritten.
 *
 * Both cases run on the PARTIAL branch deliberately. On a complete round the
 * bulk `storeInsert(processed.verifiedMeta)` writes every head anyway and would
 * mask the exit entirely — the assertion would pass with the repair removed.
 * With the round incomplete, the exit's own insert is the ONLY thing that can
 * write these head rows, which is what makes the mutant `storedHead.needsRepair
 * || !headCertifiesDescriptor(…)` → `storedHead.needsRepair` fail here.
 */
describe('T9b — the already-materialized exit repairs an absent or stale head', () => {
  const stores: OxigraphStore[] = [];
  afterEach(async () => { await Promise.all(stores.splice(0).map((s) => s.close().catch(() => {}))); });

  async function headVersions(store: TripleStore, headSubject: string): Promise<string[]> {
    return distinctObjects(store, WS_META, headSubject, `${DKG}assertionVersion`);
  }

  it('writes the head for content that is present with NO head row at all', async () => {
    const store = new OxigraphStore();
    stores.push(store);
    const shares = manifest(3);
    const target = shares[0]!;

    // The r26 residual, reproduced exactly: assertion graph written by an
    // earlier partial round, zero head rows. `needsRepair` is FALSE here
    // (`readStoredHead` returns `{version: null, needsRepair: false}` when the
    // subject carries nothing), so a repair gated only on `needsRepair` never
    // fires and the KA stays stranded.
    await store.insert(inGraph(target.payload, target.assertionGraph));
    expect(await headVersions(store, target.headSubject)).toEqual([]);

    await runPartial(store, shares, 2);

    expect(await headVersions(store, target.headSubject))
      .toEqual([`"1"^^<${XSD_INTEGER}>`]);
  });

  it('replaces a head pinned at an OLDER version than the content', async () => {
    // Same exit, stale rather than absent: the head advertises v1 while the
    // graph already holds the descriptor's content. One version row before,
    // exactly one after — and it must be the descriptor's, not the stale one.
    const store = new OxigraphStore();
    stores.push(store);
    // The stored head must be STRICTLY OLDER than the descriptor, or the in-lock
    // version guard short-circuits at `storedVersionOutranksDescriptor` and exit
    // 3 is never reached. An earlier draft pre-seeded a v1 head against a v1
    // descriptor: the guard returned early, the stale rows survived untouched —
    // and the version assertion STILL PASSED, because both heads read "1". It
    // could not tell the two states apart.
    const base = manifest(3);
    const ual = base[0]!.headSubject.replace('#dkg-swm-head', '');
    // Same UAL, payload and digest, VERSION 2. A graph-scoped KA keeps ONE
    // assertion graph across versions, so the pre-seeded content still matches.
    const target = share(2, 'op-ka-1-v2', 'ka-1', ual, 2);
    const shares = [target, ...base.slice(1)];

    await store.insert(inGraph(target.payload, target.assertionGraph));
    await store.insert(base[0]!.meta.filter((q) => q.subject === base[0]!.headSubject));
    expect(await headVersions(store, target.headSubject)).toEqual([`"1"^^<${XSD_INTEGER}>`]);

    await runPartial(store, shares, 2);

    const versions = await headVersions(store, target.headSubject);
    expect(versions).toEqual([`"2"^^<${XSD_INTEGER}>`]);
    // The stale operation subject must not survive alongside the fresh one.
    expect(await distinctObjects(store, WS_META, target.headSubject, `${DKG}shareOperationId`))
      .toEqual([`"${target.operationId}"`]);
  });
});
