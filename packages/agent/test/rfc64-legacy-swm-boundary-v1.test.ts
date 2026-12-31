// SPDX-License-Identifier: Apache-2.0

import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  type AuthorCatalogScopeV1,
  contextGraphSharedMemoryMetaUri,
  contextGraphWorkspaceGraphUri,
  contextGraphWorkspaceMetaGraphUri,
  createGraphKnowledgeAssetScope,
  knowledgeAssetLayerGraphUri,
  MemoryLayer,
} from '@origintrail-official/dkg-core';
import {
  BlazegraphStore,
  OxigraphStore,
  SparqlHttpStore,
  StoreOperationTimeoutError,
  StoreSchedulerBusyError,
  type Quad,
  type QueryResult,
  type TripleStore,
} from '@origintrail-official/dkg-storage';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  acquireRfc64LegacySwmBoundaryReceiverLeaseV1,
  initializeRfc64LegacySwmBoundaryV1,
  prepareRfc64LateLegacySwmBoundaryV1,
  markRfc64LegacySwmRepublishedV1,
  readRfc64LegacySwmBoundaryCountV1,
  readRfc64LegacySwmBoundaryRevisionV1,
  retireRfc64LegacySwmAfterFinalizedVmV1,
  resolveRfc64LegacySwmColdBootstrapOmissionsV1,
} from '../src/rfc64/legacy-swm-boundary-v1.js';
import { createStartStoreRead, START_STORE_READ_RETRY_MS } from '../src/start-store-read.js';
import { legacySwmBoundaryFixtureQuadsV1 } from
  './_helpers/legacy-swm-boundary-fixture.js';
import { openStoreCalls } from './_helpers/open-store-calls.js';

const CONTEXT_GRAPH_ID = '0x1111111111111111111111111111111111111111/legacy-boundary';
const SECOND_CONTEXT_GRAPH_ID =
  '0x1111111111111111111111111111111111111111/legacy-boundary-two';
const META_GRAPH = contextGraphWorkspaceMetaGraphUri(CONTEXT_GRAPH_ID);
const SUBGRAPH_META_GRAPH = contextGraphSharedMemoryMetaUri(
  CONTEXT_GRAPH_ID,
  'private-lane',
);
const UAL_ONE = 'did:dkg:otp:20430/0x1111111111111111111111111111111111111111/1';
const UAL_TWO = 'did:dkg:otp:20430/0x1111111111111111111111111111111111111111/2';
const ROOT_SCOPE = Object.freeze({
  networkId: 'otp:20430',
  contextGraphId: CONTEXT_GRAPH_ID,
  governanceChainId: null,
  governanceContractAddress: null,
  ownershipTransitionDigest: null,
  subGraphName: null,
  authorAddress: '0x1111111111111111111111111111111111111111',
  era: '0',
  bucketCount: '1',
}) as AuthorCatalogScopeV1;
const SECOND_ROOT_SCOPE = Object.freeze({
  ...ROOT_SCOPE,
  contextGraphId: SECOND_CONTEXT_GRAPH_ID,
}) as AuthorCatalogScopeV1;

describe('RFC-64 10.0.16 legacy SWM boundary', () => {
  const roots: string[] = [];

  afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, {
      recursive: true,
      force: true,
    })));
  });

  it('changes marker generation when a retired graph receives an equal-count replacement', async () => {
    const root = await secureTempRoot(roots);
    const store = new OxigraphStore();
    const owner = {};
    await initializeRfc64LegacySwmBoundaryV1(owner, root, store);
    const first = prepareRfc64LateLegacySwmBoundaryV1(owner, CONTEXT_GRAPH_ID, UAL_ONE, 'first', '1');
    await store.insert(first.quads); first.settle(true);
    const revision = readRfc64LegacySwmBoundaryRevisionV1(owner, CONTEXT_GRAPH_ID);
    expect(revision).toBeGreaterThan(0);
    expect(await retireRfc64LegacySwmAfterFinalizedVmV1(owner, CONTEXT_GRAPH_ID, UAL_ONE, '1')).toBe('retired');
    expect(readRfc64LegacySwmBoundaryRevisionV1(owner, CONTEXT_GRAPH_ID)).toBe(0);
    const replacement = prepareRfc64LateLegacySwmBoundaryV1(owner, CONTEXT_GRAPH_ID, UAL_TWO, 'replacement', '1');
    await store.insert(replacement.quads); replacement.settle(true);
    expect(readRfc64LegacySwmBoundaryCountV1(owner, CONTEXT_GRAPH_ID)).toBe(1);
    expect(readRfc64LegacySwmBoundaryRevisionV1(owner, CONTEXT_GRAPH_ID)).toBeGreaterThan(revision);
  });

  it('retires a finalized VM twin marker only after its physical SWM root and head are gone', async () => {
    const root = await secureTempRoot(roots);
    const store = new OxigraphStore();
    const owner = {};
    await initializeRfc64LegacySwmBoundaryV1(owner, root, store);
    const prepared = prepareRfc64LateLegacySwmBoundaryV1(
      owner, CONTEXT_GRAPH_ID, UAL_ONE, 'vm-twin-one', '1',
    );
    const swmGraph = knowledgeAssetLayerGraphUri(
      CONTEXT_GRAPH_ID,
      MemoryLayer.SharedWorkingMemory,
      createGraphKnowledgeAssetScope(UAL_ONE, '1'),
    );
    const swmQuad = {
      graph: swmGraph, subject: 'urn:test:vm-twin',
      predicate: 'urn:test:content', object: '"verified"',
    };
    const headQuad = {
      graph: contextGraphSharedMemoryMetaUri(CONTEXT_GRAPH_ID),
      subject: `${UAL_ONE}#dkg-swm-head`,
      predicate: 'urn:test:version', object: '"1"',
    };
    await store.insert([...prepared.quads, swmQuad, headQuad]);
    prepared.settle(true);

    expect(await retireRfc64LegacySwmAfterFinalizedVmV1(
      owner, CONTEXT_GRAPH_ID, UAL_ONE, '1',
    )).toBe('kept');
    expect(readRfc64LegacySwmBoundaryCountV1(owner, CONTEXT_GRAPH_ID)).toBe(1);

    await store.delete([swmQuad]);
    expect(await retireRfc64LegacySwmAfterFinalizedVmV1(
      owner, CONTEXT_GRAPH_ID, UAL_ONE, '1',
    )).toBe('kept');
    await store.delete([headQuad]);
    expect(await retireRfc64LegacySwmAfterFinalizedVmV1(
      owner, CONTEXT_GRAPH_ID, UAL_ONE, '1',
    )).toBe('retired');
    expect(readRfc64LegacySwmBoundaryCountV1(owner, CONTEXT_GRAPH_ID)).toBe(0);

    const restartedOwner = {};
    await initializeRfc64LegacySwmBoundaryV1(restartedOwner, root, store);
    expect(readRfc64LegacySwmBoundaryCountV1(restartedOwner, CONTEXT_GRAPH_ID)).toBe(0);
  });

  it('leaves a root marker in place when the retired twin belongs to a named subgraph', async () => {
    const root = await secureTempRoot(roots);
    const store = new OxigraphStore();
    const owner = {};
    await initializeRfc64LegacySwmBoundaryV1(owner, root, store);
    // A root share left its marker; its root graph and head are not stored.
    const marker = prepareRfc64LateLegacySwmBoundaryV1(
      owner, CONTEXT_GRAPH_ID, UAL_ONE, 'root-share', '1',
    );
    await store.insert([...marker.quads]);
    marker.settle(true);
    const markerRows = async () => {
      const result = await store.query(
        `SELECT ?p WHERE { GRAPH <${marker.graphUri}> { <${marker.subject}> ?p ?o } }`,
      );
      return result.type === 'bindings' ? result.bindings.length : -1;
    };

    // A verified twin in a named subgraph says nothing about the root share.
    expect(await retireRfc64LegacySwmAfterFinalizedVmV1(
      owner, CONTEXT_GRAPH_ID, UAL_ONE, '1', 'private-lane',
    )).toBe('kept');
    expect(readRfc64LegacySwmBoundaryCountV1(owner, CONTEXT_GRAPH_ID)).toBe(1);
    expect(await markerRows()).toBe(1);

    // The same call for the root namespace is what retires it.
    expect(await retireRfc64LegacySwmAfterFinalizedVmV1(
      owner, CONTEXT_GRAPH_ID, UAL_ONE, '1',
    )).toBe('retired');
    expect(readRfc64LegacySwmBoundaryCountV1(owner, CONTEXT_GRAPH_ID)).toBe(0);
    expect(await markerRows()).toBe(0);
  });

  it.each([
    { share: 'a newer version', inFlightVersion: '2' },
    { share: 'the same version', inFlightVersion: '1' },
  ])('holds finalized VM twin retirement behind an in-flight share of $share', async ({ inFlightVersion }) => {
    const root = await secureTempRoot(roots);
    const store = new OxigraphStore();
    const owner = {};
    await initializeRfc64LegacySwmBoundaryV1(owner, root, store);
    const swmGraph = knowledgeAssetLayerGraphUri(
      CONTEXT_GRAPH_ID,
      MemoryLayer.SharedWorkingMemory,
      createGraphKnowledgeAssetScope(UAL_ONE, inFlightVersion),
    );
    const swmQuad = {
      graph: swmGraph, subject: 'urn:test:vm-twin',
      predicate: 'urn:test:content', object: '"shared-again"',
    };
    const headQuad = {
      graph: contextGraphSharedMemoryMetaUri(CONTEXT_GRAPH_ID),
      subject: `${UAL_ONE}#dkg-swm-head`,
      predicate: 'urn:test:version', object: JSON.stringify(inFlightVersion),
    };
    const markerSubjects = async () => {
      const result = await store.query(
        `SELECT ?s WHERE { GRAPH <${finalized.graphUri}> { ?s ?p ?o } }`,
      );
      return (result.type === 'bindings' ? result.bindings.map((row) => row['s']) : []).sort();
    };

    // Version 1 was shared and finalized; its SWM graph and head are already cleaned up.
    const finalized = prepareRfc64LateLegacySwmBoundaryV1(
      owner, CONTEXT_GRAPH_ID, UAL_ONE, 'finalized-share', '1',
    );
    await store.insert([...finalized.quads]);
    finalized.settle(true);
    // The same asset is being shared again: marker prepared, nothing committed yet.
    const inFlight = prepareRfc64LateLegacySwmBoundaryV1(
      owner, CONTEXT_GRAPH_ID, UAL_ONE, 'in-flight-share', inFlightVersion,
    );
    const query = store.query.bind(store);
    const absenceChecks = vi.fn();
    vi.spyOn(store, 'query').mockImplementation(async (sparql, options) => {
      if (options?.source?.startsWith('agent.rfc64.legacySwmBoundary.finalizedVm')) {
        absenceChecks();
      }
      return query(sparql, options);
    });

    let outcome: boolean | undefined;
    const retirement = retireRfc64LegacySwmAfterFinalizedVmV1(
      owner, CONTEXT_GRAPH_ID, UAL_ONE, '1',
    ).then((retired) => {
      outcome = retired;
      return retired;
    });
    for (let turn = 0; turn < 20; turn += 1) {
      await new Promise<void>((resolve) => { setImmediate(resolve); });
    }
    // The graph and head are absent at this moment. Rechecking them before the
    // share settles would retire evidence for a root that is about to commit.
    expect(absenceChecks).not.toHaveBeenCalled();
    expect(outcome).toBeUndefined();
    // The same asset is refused while its own retirement holds the fence ...
    expectFenceRejection(() => prepareRfc64LateLegacySwmBoundaryV1(
      owner, CONTEXT_GRAPH_ID, UAL_ONE, 'same-asset-during-finalized-vm-retirement', '3',
    ));
    // ... but a different asset of the same graph is not what this retirement reads or
    // deletes, so it is admitted (GH#3052).
    prepareRfc64LateLegacySwmBoundaryV1(
      owner, CONTEXT_GRAPH_ID, UAL_TWO, 'other-asset-during-finalized-vm-retirement', '1',
    ).settle(false);
    // The same UAL on another context graph is a different asset scope: admitted.
    const unrelatedPreparation = prepareRfc64LateLegacySwmBoundaryV1(
      owner, SECOND_CONTEXT_GRAPH_ID, UAL_ONE, 'other-cg-during-finalized-vm-retirement', '1',
    );
    unrelatedPreparation.settle(false);

    await store.replaceGraphAndSubject!(
      swmGraph,
      [swmQuad],
      inFlight.graphUri,
      inFlight.subject,
      [...inFlight.quads],
    );
    await store.insert([headQuad]);
    inFlight.settle(true);

    // The committed share is visible to the recheck, so no marker is retired.
    await expect(retirement).resolves.toBe('kept');
    expect(absenceChecks).toHaveBeenCalled();
    expect(readRfc64LegacySwmBoundaryCountV1(owner, CONTEXT_GRAPH_ID)).toBe(1);
    expect(await store.countQuads(swmGraph)).toBe(1);
    expect(await markerSubjects()).toEqual([finalized.subject, inFlight.subject].sort());
    // The asset's fence is released with its retirement.
    const afterRetirement = prepareRfc64LateLegacySwmBoundaryV1(
      owner, CONTEXT_GRAPH_ID, UAL_ONE, 'same-asset-after-finalized-vm-retirement', '3',
    );
    afterRetirement.settle(false);

    const restartedOwner = {};
    await initializeRfc64LegacySwmBoundaryV1(restartedOwner, root, store);
    expect(readRfc64LegacySwmBoundaryCountV1(restartedOwner, CONTEXT_GRAPH_ID)).toBe(1);

    // Once the newer share is finalized and cleaned up too, both markers retire:
    // not while its graph is still stored, even with the head already removed.
    await store.delete([headQuad]);
    await expect(retireRfc64LegacySwmAfterFinalizedVmV1(
      restartedOwner, CONTEXT_GRAPH_ID, UAL_ONE, inFlightVersion,
    )).resolves.toBe('kept');
    await store.delete([swmQuad]);
    await expect(retireRfc64LegacySwmAfterFinalizedVmV1(
      restartedOwner, CONTEXT_GRAPH_ID, UAL_ONE, inFlightVersion,
    )).resolves.toBe('retired');
    expect(readRfc64LegacySwmBoundaryCountV1(restartedOwner, CONTEXT_GRAPH_ID)).toBe(0);
    expect(await markerSubjects()).toEqual([]);
  });

  describe('GH#3052 the finalized-VM retirement fences one asset, not the graph', () => {
    /** UAL_ONE was shared and its VM twin published: its SWM graph and head are gone, its marker is not. */
    async function publishedAssetOne() {
      const root = await secureTempRoot(roots);
      const store = new OxigraphStore();
      const owner = {};
      await initializeRfc64LegacySwmBoundaryV1(owner, root, store);
      const shared = prepareRfc64LateLegacySwmBoundaryV1(owner, CONTEXT_GRAPH_ID, UAL_ONE, 'finalized-share', '1');
      await store.insert([...shared.quads]);
      shared.settle(true);
      return { store, owner };
    }
    /**
     * Whether `pending` settles in time. The retirement and the lease need a few answers of the store,
     * which take milliseconds; a retirement that is waiting on a share would wait for good.
     */
    const inTime = async (pending: Promise<unknown>, limitMs = 5_000) => {
      let done = false;
      void pending.then(() => { done = true; }, () => { done = true; });
      for (const end = performance.now() + limitMs; performance.now() < end && !done;) {
        await new Promise<void>((resolve) => { setImmediate(resolve); });
      }
      return done;
    };

    it('does not wait for the in-flight share of another asset, and does not disturb it', async () => {
      const { owner } = await publishedAssetOne();
      const inFlightTwo = prepareRfc64LateLegacySwmBoundaryV1(
        owner, CONTEXT_GRAPH_ID, UAL_TWO, 'in-flight-share-of-two', '1',
      );
      const retirement = retireRfc64LegacySwmAfterFinalizedVmV1(owner, CONTEXT_GRAPH_ID, UAL_ONE, '1');
      const finishedWithoutWaiting = await inTime(retirement);
      inFlightTwo.settle(true); // always release, so a failing run does not leak its preparation
      await expect(retirement).resolves.toBe('retired');

      expect(finishedWithoutWaiting).toBe(true);
      // UAL_ONE's marker is retired; UAL_TWO's committed share stays tracked.
      expect(readRfc64LegacySwmBoundaryCountV1(owner, CONTEXT_GRAPH_ID)).toBe(1);
    });

    it('keeps the entry and the count of an asset prepared while another asset is being retired', async () => {
      const { store, owner } = await publishedAssetOne();
      const remove = store.delete.bind(store);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let reached!: () => void;
      const insideDelete = new Promise<void>((resolve) => { reached = resolve; });
      vi.spyOn(store, 'delete').mockImplementation(async (quads, options) => {
        if (options?.source === 'agent.rfc64.legacySwmBoundary.retireLate') {
          reached();
          await gate;
        }
        return remove(quads, options);
      });
      const retirement = retireRfc64LegacySwmAfterFinalizedVmV1(owner, CONTEXT_GRAPH_ID, UAL_ONE, '1');
      await insideDelete;

      const duringRetirement = prepareRfc64LateLegacySwmBoundaryV1(
        owner, CONTEXT_GRAPH_ID, UAL_TWO, 'prepared-mid-retirement', '1',
      );
      release();
      await expect(retirement).resolves.toBe('retired');

      // UAL_ONE is retired, UAL_TWO is still tracked; its rollback then removes only its own entry.
      expect(readRfc64LegacySwmBoundaryCountV1(owner, CONTEXT_GRAPH_ID)).toBe(1);
      duringRetirement.settle(false);
      expect(readRfc64LegacySwmBoundaryCountV1(owner, CONTEXT_GRAPH_ID)).toBe(0);
    });

    it('releases the asset scope and the graph scope together when a share settles', async () => {
      const { owner } = await publishedAssetOne();
      prepareRfc64LateLegacySwmBoundaryV1(owner, CONTEXT_GRAPH_ID, UAL_ONE, 'second-generation', '2').settle(false);

      // A leaked preparation on either scope would hang one of these.
      expect(await inTime(retireRfc64LegacySwmAfterFinalizedVmV1(owner, CONTEXT_GRAPH_ID, UAL_ONE, '1'))).toBe(true);
      const lease = acquireRfc64LegacySwmBoundaryReceiverLeaseV1(owner, ROOT_SCOPE);
      expect(await inTime(lease)).toBe(true);
      (await lease).release();
    });

    it('releases both scopes when the outcome of a share is unknown, and keeps its witness', async () => {
      const { owner } = await publishedAssetOne();
      // The publisher reports an undecided compound commit as `undefined`: the marker must stay tracked.
      prepareRfc64LateLegacySwmBoundaryV1(owner, CONTEXT_GRAPH_ID, UAL_ONE, 'undecided-share', '2').settle(undefined);

      expect(await inTime(retireRfc64LegacySwmAfterFinalizedVmV1(owner, CONTEXT_GRAPH_ID, UAL_ONE, '1'))).toBe(true);
      const lease = acquireRfc64LegacySwmBoundaryReceiverLeaseV1(owner, ROOT_SCOPE);
      expect(await inTime(lease)).toBe(true);
      (await lease).release();
      // The version-2 witness survived the version-1 retirement (a settle(false) would have removed it).
      expect(readRfc64LegacySwmBoundaryCountV1(owner, CONTEXT_GRAPH_ID)).toBe(1);
    });

    it('lets the receiver lease and the republish retirement wait for a share of any asset of the graph', async () => {
      const { owner } = await publishedAssetOne();
      const inFlightTwo = prepareRfc64LateLegacySwmBoundaryV1(
        owner, CONTEXT_GRAPH_ID, UAL_TWO, 'in-flight-share-of-two', '1',
      );

      // Graph-wide sources drain the GRAPH scope, so a share registered on it holds them back.
      const lease = acquireRfc64LegacySwmBoundaryReceiverLeaseV1(owner, ROOT_SCOPE);
      expect(await inTime(lease, 50)).toBe(false);
      inFlightTwo.settle(false);
      (await lease).release();

      const inFlightTwoAgain = prepareRfc64LateLegacySwmBoundaryV1(
        owner, CONTEXT_GRAPH_ID, UAL_TWO, 'in-flight-share-of-two-again', '1',
      );
      const republish = markRfc64LegacySwmRepublishedV1(
        owner, CONTEXT_GRAPH_ID, [{ kaUal: UAL_ONE, assertionVersion: '1' }],
      );
      expect(await inTime(republish, 50)).toBe(false);
      inFlightTwoAgain.settle(false);
      await republish;
    });

    it('keeps the receiver lease and the republish retirement graph-wide: they refuse a different asset too', async () => {
      const { owner } = await publishedAssetOne();
      const lease = await acquireRfc64LegacySwmBoundaryReceiverLeaseV1(owner, ROOT_SCOPE);
      expectFenceRejection(() => prepareRfc64LateLegacySwmBoundaryV1(
        owner, CONTEXT_GRAPH_ID, UAL_TWO, 'other-asset-during-receiver-lease', '1',
      ));
      lease.release();

      // An in-flight share of UAL_ONE keeps the republish retirement draining, so its fence stays up.
      const inFlight = prepareRfc64LateLegacySwmBoundaryV1(owner, CONTEXT_GRAPH_ID, UAL_ONE, 'in-flight-share-of-one', '2');
      const republish = markRfc64LegacySwmRepublishedV1(
        owner, CONTEXT_GRAPH_ID, [{ kaUal: UAL_ONE, assertionVersion: '1' }],
      );
      expectFenceRejection(() => prepareRfc64LateLegacySwmBoundaryV1(
        owner, CONTEXT_GRAPH_ID, UAL_TWO, 'other-asset-during-republish', '1',
      ));
      inFlight.settle(false);
      await republish;
    });
  });

  it('captures once, remains private by count, and retires only after explicit republish', async () => {
    const root = await secureTempRoot(roots);
    const store = new OxigraphStore();
    const listGraphs = vi.spyOn(store, 'listGraphs');
    await store.insert(legacySwmBoundaryFixtureQuadsV1({
      graph: META_GRAPH,
      contextGraphId: CONTEXT_GRAPH_ID,
      ual: UAL_ONE,
      operation: 'urn:dkg:workspace-operation:first-capture',
      head: { shareOperationId: 'first-capture' },
      operationShareOperationIds: ['first-capture'],
    }));
    const firstOwner = {};
    await initializeRfc64LegacySwmBoundaryV1(firstOwner, root, store);

    expect(readRfc64LegacySwmBoundaryCountV1(firstOwner, CONTEXT_GRAPH_ID)).toBe(1);

    // A later restart must load the immutable first-upgrade capture instead of
    // silently classifying a new 10.0.16 share as historical.
    await store.insert(legacySwmBoundaryFixtureQuadsV1({
      graph: SUBGRAPH_META_GRAPH,
      contextGraphId: CONTEXT_GRAPH_ID,
      ual: UAL_TWO,
      operation: 'urn:dkg:workspace-operation:late-named',
      head: { shareOperationId: 'late-named' },
      operationShareOperationIds: ['late-named'],
    }));
    const restartedOwner = {};
    await initializeRfc64LegacySwmBoundaryV1(restartedOwner, root, store);
    expect(readRfc64LegacySwmBoundaryCountV1(restartedOwner, CONTEXT_GRAPH_ID)).toBe(1);

    // A non-captured UAL is a no-op; the captured UAL is cleared only after the
    // caller has already committed its exact catalog projection.
    await markRfc64LegacySwmRepublishedV1(
      restartedOwner,
      CONTEXT_GRAPH_ID,
      [{ kaUal: UAL_TWO, assertionVersion: '1' }],
    );
    expect(readRfc64LegacySwmBoundaryCountV1(restartedOwner, CONTEXT_GRAPH_ID)).toBe(1);
    await markRfc64LegacySwmRepublishedV1(
      restartedOwner,
      CONTEXT_GRAPH_ID,
      [{ kaUal: UAL_ONE, assertionVersion: '1' }],
    );
    expect(readRfc64LegacySwmBoundaryCountV1(restartedOwner, CONTEXT_GRAPH_ID)).toBe(0);

    const secondRestartOwner = {};
    await initializeRfc64LegacySwmBoundaryV1(secondRestartOwner, root, store);
    expect(readRfc64LegacySwmBoundaryCountV1(secondRestartOwner, CONTEXT_GRAPH_ID)).toBe(0);
    expect(listGraphs).not.toHaveBeenCalled();
  });

  it('persists an atomic post-capture legacy SHARE companion until that exact UAL is republished', async () => {
    const root = await secureTempRoot(roots);
    const store = new OxigraphStore();
    const firstOwner = {};
    await initializeRfc64LegacySwmBoundaryV1(firstOwner, root, store);
    expect(readRfc64LegacySwmBoundaryCountV1(firstOwner, CONTEXT_GRAPH_ID)).toBe(0);

    const companion = prepareRfc64LateLegacySwmBoundaryV1(
      firstOwner,
      CONTEXT_GRAPH_ID,
      UAL_ONE,
      'late-legacy-share-one',
      '1',
    );
    await store.replaceGraphAndSubject!(
      'urn:test:late-legacy-swm',
      [{
        graph: 'urn:test:late-legacy-swm',
        subject: 'urn:test:entity',
        predicate: 'urn:test:predicate',
        object: '"value"',
      }],
      companion.graphUri,
      companion.subject,
      [...companion.quads],
    );
    companion.settle(true);
    expect(readRfc64LegacySwmBoundaryCountV1(firstOwner, CONTEXT_GRAPH_ID)).toBe(1);

    const restartedOwner = {};
    await initializeRfc64LegacySwmBoundaryV1(restartedOwner, root, store);
    expect(readRfc64LegacySwmBoundaryCountV1(restartedOwner, CONTEXT_GRAPH_ID)).toBe(1);
    await markRfc64LegacySwmRepublishedV1(
      restartedOwner,
      CONTEXT_GRAPH_ID,
      [{ kaUal: UAL_TWO, assertionVersion: '1' }],
    );
    expect(readRfc64LegacySwmBoundaryCountV1(restartedOwner, CONTEXT_GRAPH_ID)).toBe(1);
    await markRfc64LegacySwmRepublishedV1(
      restartedOwner,
      CONTEXT_GRAPH_ID,
      [{ kaUal: UAL_ONE, assertionVersion: '1' }],
    );
    expect(readRfc64LegacySwmBoundaryCountV1(restartedOwner, CONTEXT_GRAPH_ID)).toBe(0);

    const secondRestartOwner = {};
    await initializeRfc64LegacySwmBoundaryV1(secondRestartOwner, root, store);
    expect(readRfc64LegacySwmBoundaryCountV1(secondRestartOwner, CONTEXT_GRAPH_ID)).toBe(0);
  });

  it('authorizes only durable, exactly scoped late-marker omissions', async () => {
    const root = await secureTempRoot(roots);
    const store = new OxigraphStore();
    const owner = {};
    await initializeRfc64LegacySwmBoundaryV1(owner, root, store);
    const swmGraph = `${contextGraphWorkspaceGraphUri(CONTEXT_GRAPH_ID)}`
      + '/0x1111111111111111111111111111111111111111/1';

    const provisional = prepareRfc64LateLegacySwmBoundaryV1(
      owner,
      CONTEXT_GRAPH_ID,
      UAL_ONE,
      'provisional-share',
      '1',
    );
    await expect(resolveRfc64LegacySwmColdBootstrapOmissionsV1(
      owner,
      ROOT_SCOPE,
    )).resolves.toEqual(new Set());
    provisional.settle(false);

    const durable = prepareRfc64LateLegacySwmBoundaryV1(
      owner,
      CONTEXT_GRAPH_ID,
      UAL_ONE,
      'durable-share',
      '1',
    );
    await store.replaceGraphAndSubject!(
      swmGraph,
      [{
        graph: swmGraph,
        subject: 'urn:test:legacy-entity',
        predicate: 'urn:test:value',
        object: '"preserved"',
      }],
      durable.graphUri,
      durable.subject,
      [...durable.quads],
    );
    durable.settle(true);

    await expect(resolveRfc64LegacySwmColdBootstrapOmissionsV1(
      owner,
      ROOT_SCOPE,
    )).resolves.toEqual(new Set([swmGraph]));
    await expect(resolveRfc64LegacySwmColdBootstrapOmissionsV1(owner, {
      ...ROOT_SCOPE,
      networkId: 'otp:2043',
    })).resolves.toEqual(new Set());
    await expect(resolveRfc64LegacySwmColdBootstrapOmissionsV1(owner, {
      ...ROOT_SCOPE,
      authorAddress: '0x2222222222222222222222222222222222222222',
    })).resolves.toEqual(new Set());
    await expect(resolveRfc64LegacySwmColdBootstrapOmissionsV1(owner, {
      ...ROOT_SCOPE,
      contextGraphId:
        '0x1111111111111111111111111111111111111111/foreign-boundary',
    })).resolves.toEqual(new Set());
  });

  it('authorizes an unretired immutable capture and filters it after durable retirement', async () => {
    const root = await secureTempRoot(roots);
    const store = new OxigraphStore();
    await store.insert(legacySwmBoundaryFixtureQuadsV1({
      graph: META_GRAPH,
      contextGraphId: CONTEXT_GRAPH_ID,
      ual: UAL_ONE,
      operation: 'urn:dkg:workspace-operation:cold-bootstrap-capture',
      head: { shareOperationId: 'cold-bootstrap-capture-share' },
      operationShareOperationIds: ['cold-bootstrap-capture-share'],
    }));
    const owner = {};
    await initializeRfc64LegacySwmBoundaryV1(owner, root, store);
    const swmGraph = `${contextGraphWorkspaceGraphUri(CONTEXT_GRAPH_ID)}`
      + '/0x1111111111111111111111111111111111111111/1';

    await expect(resolveRfc64LegacySwmColdBootstrapOmissionsV1(
      owner,
      ROOT_SCOPE,
    )).resolves.toEqual(new Set([swmGraph]));
    await markRfc64LegacySwmRepublishedV1(
      owner,
      CONTEXT_GRAPH_ID,
      [{ kaUal: UAL_ONE, assertionVersion: '1' }],
    );
    await expect(resolveRfc64LegacySwmColdBootstrapOmissionsV1(
      owner,
      ROOT_SCOPE,
    )).resolves.toEqual(new Set());
  });

  it('keeps root markers untouched by a named-scope receiver lease', async () => {
    const root = await secureTempRoot(roots);
    const store = new OxigraphStore();
    const owner = {};
    await initializeRfc64LegacySwmBoundaryV1(owner, root, store);
    const swmGraph = `${contextGraphWorkspaceGraphUri(CONTEXT_GRAPH_ID)}`
      + '/0x1111111111111111111111111111111111111111/1';
    const companion = prepareRfc64LateLegacySwmBoundaryV1(
      owner,
      CONTEXT_GRAPH_ID,
      UAL_ONE,
      'named-scope-noop-share',
      '2',
    );
    await store.replaceGraphAndSubject!(
      swmGraph,
      [{
        graph: swmGraph,
        subject: 'urn:test:root-only',
        predicate: 'urn:test:version',
        object: '"2"',
      }],
      companion.graphUri,
      companion.subject,
      [...companion.quads],
    );
    companion.settle(true);

    const lease = await acquireRfc64LegacySwmBoundaryReceiverLeaseV1(owner, {
      ...ROOT_SCOPE,
      subGraphName: 'private-lane',
    });
    await lease.retireAppliedAssets([{ kaUal: UAL_ONE, assertionVersion: '2' }]);
    lease.release();

    expect(readRfc64LegacySwmBoundaryCountV1(owner, CONTEXT_GRAPH_ID)).toBe(1);
    await expect(resolveRfc64LegacySwmColdBootstrapOmissionsV1(owner, ROOT_SCOPE))
      .resolves.toEqual(new Set([swmGraph]));
  });

  it('fences receiver retirement per context graph and releases it synchronously', async () => {
    const root = await secureTempRoot(roots);
    const store = new OxigraphStore();
    const owner = {};
    await initializeRfc64LegacySwmBoundaryV1(owner, root, store);

    const lease = await acquireRfc64LegacySwmBoundaryReceiverLeaseV1(
      owner,
      ROOT_SCOPE,
    );
    expectFenceRejection(() => prepareRfc64LateLegacySwmBoundaryV1(
      owner,
      CONTEXT_GRAPH_ID,
      UAL_ONE,
      'same-cg-during-receiver-lease',
      '1',
    ));

    const unrelatedPreparation = prepareRfc64LateLegacySwmBoundaryV1(
      owner,
      SECOND_CONTEXT_GRAPH_ID,
      UAL_TWO,
      'other-cg-during-receiver-lease',
      '1',
    );
    unrelatedPreparation.settle(false);

    lease.release();
    const immediateSameGraphPreparation = prepareRfc64LateLegacySwmBoundaryV1(
      owner,
      CONTEXT_GRAPH_ID,
      UAL_ONE,
      'same-cg-after-receiver-release',
      '1',
    );
    immediateSameGraphPreparation.settle(false);
  });

  it('clears the preparation fence before an acquisition failure is observed', async () => {
    const root = await secureTempRoot(roots);
    const store = new OxigraphStore();
    const query = store.query.bind(store);
    let failBoundaryRead = false;
    vi.spyOn(store, 'query').mockImplementation(async (sparql, options) => {
      if (
        failBoundaryRead
        && options?.source === 'agent.rfc64.legacySwmBoundary.readLate'
      ) {
        throw new Error('simulated boundary evidence read failure');
      }
      return query(sparql, options);
    });
    const owner = {};
    await initializeRfc64LegacySwmBoundaryV1(owner, root, store);
    failBoundaryRead = true;

    const failedAcquisition = acquireRfc64LegacySwmBoundaryReceiverLeaseV1(
      owner,
      ROOT_SCOPE,
    );
    const unrelatedPreparation = prepareRfc64LateLegacySwmBoundaryV1(
      owner,
      SECOND_ROOT_SCOPE.contextGraphId,
      UAL_TWO,
      'other-cg-during-acquire-failure',
      '1',
    );
    unrelatedPreparation.settle(false);
    await expect(failedAcquisition)
      .rejects.toThrow('simulated boundary evidence read failure');
    const immediatePreparation = prepareRfc64LateLegacySwmBoundaryV1(
      owner,
      CONTEXT_GRAPH_ID,
      UAL_ONE,
      'immediate-post-acquire-failure',
      '1',
    );
    immediatePreparation.settle(false);
  });

  it('keeps a newer same-UAL generation while an older catalog retirement races its commit', async () => {
    const root = await secureTempRoot(roots);
    const store = new OxigraphStore();
    const owner = {};
    await initializeRfc64LegacySwmBoundaryV1(owner, root, store);
    const swmGraph = 'urn:test:same-ual-generations';
    const swmQuad = (version: string) => ({
      graph: swmGraph,
      subject: 'urn:test:entity',
      predicate: 'urn:test:version',
      object: JSON.stringify(version),
    });

    const first = prepareRfc64LateLegacySwmBoundaryV1(
      owner,
      CONTEXT_GRAPH_ID,
      UAL_ONE,
      'same-ual-generation-one',
      '1',
    );
    await store.replaceGraphAndSubject!(
      swmGraph,
      [swmQuad('1')],
      first.graphUri,
      first.subject,
      [...first.quads],
    );
    first.settle(true);

    const second = prepareRfc64LateLegacySwmBoundaryV1(
      owner,
      CONTEXT_GRAPH_ID,
      UAL_ONE,
      'same-ual-generation-two',
      '2',
    );
    const retireFirst = markRfc64LegacySwmRepublishedV1(
      owner,
      CONTEXT_GRAPH_ID,
      [{ kaUal: UAL_ONE, assertionVersion: '1' }],
    );
    expectFenceRejection(() => prepareRfc64LateLegacySwmBoundaryV1(
      owner,
      CONTEXT_GRAPH_ID,
      UAL_ONE,
      'same-ual-generation-three',
      '3',
    ));
    const unrelatedPreparation = prepareRfc64LateLegacySwmBoundaryV1(
      owner,
      SECOND_CONTEXT_GRAPH_ID,
      UAL_TWO,
      'other-cg-during-explicit-retirement',
      '1',
    );
    unrelatedPreparation.settle(false);
    await store.replaceGraphAndSubject!(
      swmGraph,
      [swmQuad('2')],
      second.graphUri,
      second.subject,
      [...second.quads],
    );
    second.settle(true);
    await retireFirst;
    expect(readRfc64LegacySwmBoundaryCountV1(owner, CONTEXT_GRAPH_ID)).toBe(1);
    const afterRetirement = prepareRfc64LateLegacySwmBoundaryV1(
      owner,
      CONTEXT_GRAPH_ID,
      UAL_ONE,
      'same-ual-generation-three',
      '3',
    );
    afterRetirement.settle(false);

    const restartedOwner = {};
    await initializeRfc64LegacySwmBoundaryV1(restartedOwner, root, store);
    expect(readRfc64LegacySwmBoundaryCountV1(restartedOwner, CONTEXT_GRAPH_ID)).toBe(1);
    await markRfc64LegacySwmRepublishedV1(
      restartedOwner,
      CONTEXT_GRAPH_ID,
      [{ kaUal: UAL_ONE, assertionVersion: '2' }],
    );
    expect(readRfc64LegacySwmBoundaryCountV1(restartedOwner, CONTEXT_GRAPH_ID)).toBe(0);
  });

  it('fails closed when persistent boundary state was not initialized', () => {
    const refusal = thrownBy(() => prepareRfc64LateLegacySwmBoundaryV1(
      {},
      CONTEXT_GRAPH_ID,
      UAL_ONE,
      'missing-persistence',
      '1',
    ));
    expect((refusal as Error).message).toContain('boundary persistence is unavailable');
    // Only the retirement fence is a retryable refusal: its code must not leak onto the others.
    expect(Reflect.get(refusal as object, 'code')).toBeUndefined();
  });

  it('rolls back only a newly prepared process-local witness on a known non-commit', async () => {
    const root = await secureTempRoot(roots);
    const store = new OxigraphStore();
    const owner = {};
    await initializeRfc64LegacySwmBoundaryV1(owner, root, store);

    const companion = prepareRfc64LateLegacySwmBoundaryV1(
      owner,
      CONTEXT_GRAPH_ID,
      UAL_ONE,
      'clean-capability-refusal',
      '1',
    );
    expect(readRfc64LegacySwmBoundaryCountV1(owner, CONTEXT_GRAPH_ID)).toBe(1);
    companion.settle(false);
    expect(readRfc64LegacySwmBoundaryCountV1(owner, CONTEXT_GRAPH_ID)).toBe(0);

    const restartedOwner = {};
    await initializeRfc64LegacySwmBoundaryV1(restartedOwner, root, store);
    expect(readRfc64LegacySwmBoundaryCountV1(restartedOwner, CONTEXT_GRAPH_ID)).toBe(0);
  });

  it('fails closed when a head subject and its canonical UAL differ', async () => {
    const root = await secureTempRoot(roots);
    const store = new OxigraphStore();
    const corruptHead = `${UAL_TWO}#dkg-swm-head`;
    await store.insert(legacySwmBoundaryFixtureQuadsV1({
      graph: META_GRAPH,
      contextGraphId: CONTEXT_GRAPH_ID,
      ual: UAL_ONE,
      operation: 'urn:dkg:workspace-operation:corrupt-head',
      head: {
        subject: corruptHead,
        shareOperationId: 'corrupt-share',
      },
      operationShareOperationIds: ['corrupt-share'],
    }));

    await expect(initializeRfc64LegacySwmBoundaryV1({}, root, store)).rejects.toThrow(
      `RFC-64 legacy SWM head identity differs for ${UAL_ONE}`,
    );
  });

  it('captures only the exact root when root and named-subgraph heads coexist', async () => {
    const root = await secureTempRoot(roots);
    const store = new OxigraphStore();
    await store.insert([
      ...legacySwmBoundaryFixtureQuadsV1({
        graph: META_GRAPH,
        contextGraphId: CONTEXT_GRAPH_ID,
        ual: UAL_ONE,
        operation: 'urn:dkg:workspace-operation:root',
        head: { shareOperationId: 'share-root' },
        operationShareOperationIds: ['share-root'],
      }),
      ...legacySwmBoundaryFixtureQuadsV1({
        graph: SUBGRAPH_META_GRAPH,
        contextGraphId: CONTEXT_GRAPH_ID,
        ual: UAL_TWO,
        operation: 'urn:dkg:workspace-operation:named',
        head: { shareOperationId: 'share-named' },
        operationShareOperationIds: ['share-named'],
      }),
    ]);

    const owner = {};
    await initializeRfc64LegacySwmBoundaryV1(owner, root, store);

    expect(readRfc64LegacySwmBoundaryCountV1(owner, CONTEXT_GRAPH_ID)).toBe(1);
    await markRfc64LegacySwmRepublishedV1(
      owner,
      CONTEXT_GRAPH_ID,
      [{ kaUal: UAL_ONE, assertionVersion: '1' }],
    );
    expect(readRfc64LegacySwmBoundaryCountV1(owner, CONTEXT_GRAPH_ID)).toBe(0);
  });

  it('captures the root graph with one behavioral store read and no graph enumeration', async () => {
    const root = await secureTempRoot(roots);
    const store = new OxigraphStore();
    await store.insert(legacySwmBoundaryFixtureQuadsV1({
      graph: META_GRAPH,
      contextGraphId: CONTEXT_GRAPH_ID,
      ual: UAL_ONE,
      operation: 'urn:dkg:workspace-operation:bounded-read',
      head: { shareOperationId: 'bounded-read' },
      operationShareOperationIds: ['bounded-read'],
    }));
    const listGraphs = vi.spyOn(store, 'listGraphs');
    const query = vi.spyOn(store, 'query');

    const owner = {};
    await initializeRfc64LegacySwmBoundaryV1(owner, root, store);

    expect(readRfc64LegacySwmBoundaryCountV1(owner, CONTEXT_GRAPH_ID)).toBe(1);
    expect(listGraphs).not.toHaveBeenCalled();
    const captureQueryCalls = query.mock.calls.filter(([, options]) => (
      options?.source === 'agent.rfc64.legacySwmBoundary.readHeads'
    ));
    expect(captureQueryCalls).toHaveLength(1);
    // The fail-closed head cap (legacy-swm-boundary-v1.ts: bindings.length >
    // RFC64_LEGACY_SWM_HEAD_LIMIT_V1) is only reachable while the query fetches
    // one row MORE than the limit, so pin that exact relationship.
    expect(captureQueryCalls[0]![0]).toContain('LIMIT 100001');
  });

  it.each([
    {
      name: 'a non-binding capture result',
      captureResult: { type: 'boolean', value: true } as const,
      error: 'query did not return bindings',
    },
    {
      name: 'an incomplete head binding',
      captureResult: {
        type: 'bindings',
        bindings: [{
          metaGraph: META_GRAPH,
          ual: UAL_ONE,
          contextGraphId: `"${CONTEXT_GRAPH_ID}"`,
        }],
      } as const,
      error: 'returned an incomplete head',
    },
  ])('fails closed on $name', async ({ captureResult, error }) => {
    const root = await secureTempRoot(roots);
    const store = scriptedCaptureStore(captureResult as QueryResult);

    await expect(
      initializeRfc64LegacySwmBoundaryV1({}, root, store),
    ).rejects.toThrow(error);
  });

  it('rejects 100001 fully joined heads using valid binding rows', async () => {
    const root = await secureTempRoot(roots);
    const bindings = Array.from({ length: 100_001 }, (_, index) => {
      const ual = testUal(index + 1);
      return captureBinding(CONTEXT_GRAPH_ID, ual);
    });
    const store = scriptedCaptureStore({ type: 'bindings', bindings });

    await expect(
      initializeRfc64LegacySwmBoundaryV1({}, root, store),
    ).rejects.toThrow('exceeds head limit 100000');
  });

  it('rejects 16385 valid root metadata graphs', async () => {
    const root = await secureTempRoot(roots);
    const bindings = Array.from({ length: 16_385 }, (_, index) => {
      const contextGraphId =
        `0x1111111111111111111111111111111111111111/graph-limit-${index + 1}`;
      return captureBinding(contextGraphId, UAL_ONE);
    });
    const store = scriptedCaptureStore({ type: 'bindings', bindings });

    await expect(
      initializeRfc64LegacySwmBoundaryV1({}, root, store),
    ).rejects.toThrow('exceeds metadata graph limit 16384');
  });

  it('captures only fully joined legacy heads through the real Oxigraph query', async () => {
    const root = await secureTempRoot(roots);
    const store = new OxigraphStore();
    const quads: Quad[] = [
      ...legacySwmBoundaryFixtureQuadsV1({
        graph: META_GRAPH,
        contextGraphId: CONTEXT_GRAPH_ID,
        ual: UAL_ONE,
        operation: 'urn:dkg:workspace-operation:one',
        head: { shareOperationId: 'share-one' },
        operationShareOperationIds: ['share-one'],
      }),
      // This head looks plausible but its operation carries another share id,
      // so the production join must not classify it as a captured legacy row.
      ...legacySwmBoundaryFixtureQuadsV1({
        graph: META_GRAPH,
        contextGraphId: CONTEXT_GRAPH_ID,
        ual: UAL_TWO,
        operation: 'urn:dkg:workspace-operation:two',
        head: { shareOperationId: 'share-two' },
        operationShareOperationIds: ['different-share'],
      }),
    ];
    // Concrete repeated history exercises the real store's join and DISTINCT
    // semantics. None of these old share IDs matches the one current head.
    for (let index = 0; index < 512; index += 1) {
      quads.push(...legacySwmBoundaryFixtureQuadsV1({
        graph: META_GRAPH,
        contextGraphId: CONTEXT_GRAPH_ID,
        ual: UAL_ONE,
        operation: `urn:dkg:workspace-operation:one-old-${index}`,
        operationShareOperationIds: [`share-one-old-${index}`],
      }));
    }
    await store.insert(quads);

    const owner = {};
    await initializeRfc64LegacySwmBoundaryV1(owner, root, store);
    expect(readRfc64LegacySwmBoundaryCountV1(owner, CONTEXT_GRAPH_ID)).toBe(1);
    await markRfc64LegacySwmRepublishedV1(
      owner,
      CONTEXT_GRAPH_ID,
      [{ kaUal: UAL_TWO, assertionVersion: '1' }],
    );
    expect(readRfc64LegacySwmBoundaryCountV1(owner, CONTEXT_GRAPH_ID)).toBe(1);
    await markRfc64LegacySwmRepublishedV1(
      owner,
      CONTEXT_GRAPH_ID,
      [{ kaUal: UAL_ONE, assertionVersion: '1' }],
    );
    expect(readRfc64LegacySwmBoundaryCountV1(owner, CONTEXT_GRAPH_ID)).toBe(0);
  });

  it('captures two root metadata graphs in one query', async () => {
    const root = await secureTempRoot(roots);
    const secondContextGraphId =
      '0x1111111111111111111111111111111111111111/legacy-boundary-two';
    const secondMetaGraph = contextGraphWorkspaceMetaGraphUri(
      secondContextGraphId,
    );
    const store = new OxigraphStore();
    await store.insert([
      ...legacySwmBoundaryFixtureQuadsV1({
        graph: META_GRAPH,
        contextGraphId: CONTEXT_GRAPH_ID,
        ual: UAL_ONE,
        operation: 'urn:dkg:workspace-operation:root-one',
        head: { shareOperationId: 'share-root-one' },
        operationShareOperationIds: ['share-root-one'],
      }),
      ...legacySwmBoundaryFixtureQuadsV1({
        graph: secondMetaGraph,
        contextGraphId: secondContextGraphId,
        ual: UAL_TWO,
        operation: 'urn:dkg:workspace-operation:root-two',
        head: { shareOperationId: 'share-root-two' },
        operationShareOperationIds: ['share-root-two'],
      }),
    ]);
    const querySpy = vi.spyOn(store, 'query');

    const owner = {};
    await initializeRfc64LegacySwmBoundaryV1(owner, root, store);

    expect(readRfc64LegacySwmBoundaryCountV1(
      owner,
      CONTEXT_GRAPH_ID,
    )).toBe(1);
    expect(readRfc64LegacySwmBoundaryCountV1(
      owner,
      secondContextGraphId,
    )).toBe(1);
    const headQueries = querySpy.mock.calls.filter(([, options]) => (
      options?.source === 'agent.rfc64.legacySwmBoundary.readHeads'
    )).map(([sparql]) => sparql);
    expect(headQueries).toHaveLength(1);
    expect(headQueries[0]).toContain('GRAPH ?metaGraph');
  });

  describe('when the store is slow at start', () => {
    const HEADS = 'agent.rfc64.legacySwmBoundary.readHeads';
    const MARKERS = 'agent.rfc64.legacySwmBoundary.readLate';
    const READ_LIMIT_MS = 30_000;
    /** What the real store has not answered yet: the clock waits for it. */
    let open: () => number = () => 0;

    afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); });

    /** What a store over HTTP throws when its server gives this answer. */
    async function httpFailure(backend: string, answer: () => Response): Promise<Error> {
      vi.stubGlobal('fetch', vi.fn(async () => answer()));
      const url = 'http://store.invalid/sparql';
      const store = backend === 'blazegraph' ? new BlazegraphStore(url) : new SparqlHttpStore({ queryEndpoint: url });
      return store.query('SELECT ?s WHERE { ?s ?p ?o }').then(() => new Error('expected a failure'), (error: Error) => error);
    }

    /**
     * A store with one legacy head. Its reads named in `slow` run into the store's limit, that many times each, or
     * fail with `failure` at once.
     */
    async function slowStore(slow: Record<string, number>, failure?: () => Error) {
      const store = new OxigraphStore();
      open = openStoreCalls(store);
      await store.insert(legacySwmBoundaryFixtureQuadsV1({
        graph: META_GRAPH,
        contextGraphId: CONTEXT_GRAPH_ID,
        ual: UAL_ONE,
        operation: 'urn:dkg:workspace-operation:slow-start',
        head: { shareOperationId: 'slow-start' },
        operationShareOperationIds: ['slow-start'],
      }));
      const query = store.query.bind(store);
      const reads: string[] = [];
      vi.spyOn(store, 'query').mockImplementation(async (sparql, options) => {
        const source = options?.source ?? '';
        reads.push(source);
        if (reads.filter((read) => read === source).length > (slow[source] ?? 0)) return query(sparql, options);
        if (failure) throw failure();
        await new Promise((resolve) => { setTimeout(resolve, READ_LIMIT_MS); });
        throw new StoreOperationTimeoutError({ backend: 'blazegraph', operation: 'query', timeoutMs: READ_LIMIT_MS });
      });
      return { store, reads };
    }

    /** Runs the initialization on a clock that only the store's limit and the pauses move. Files are still real. */
    async function initialize(store: TripleStore, signal?: AbortSignal, backend = 'sparql-http') {
      const root = await secureTempRoot(roots);
      const owner = {};
      const warnings: string[] = [];
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      const startedAt = performance.now();
      let settled = false;
      const outcome = initializeRfc64LegacySwmBoundaryV1(owner, root, store, undefined,
        createStartStoreRead({ backend, signal, warn: (message) => { warnings.push(message); } }))
        .then(() => undefined, (error: unknown) => error as Error)
        .finally(() => { settled = true; });
      while (!settled) {
        if (open() === 0 && vi.getTimerCount() > 0) await vi.advanceTimersToNextTimerAsync();
        await new Promise((resolve) => { setImmediate(resolve); });
      }
      return { owner, root, warnings, error: await outcome, tookMs: performance.now() - startedAt };
    }

    it('asks for the heads and the markers again, and keeps one capture', async () => {
      const { store, reads } = await slowStore({ [HEADS]: 1, [MARKERS]: 1 });

      const { owner, root, warnings, error, tookMs } = await initialize(store);

      expect(error).toBeUndefined();
      expect(reads).toEqual([HEADS, HEADS, MARKERS, MARKERS]);
      expect(tookMs).toBe(2 * (READ_LIMIT_MS + 2_000));
      expect(readRfc64LegacySwmBoundaryCountV1(owner, CONTEXT_GRAPH_ID)).toBe(1);
      expect(warnings).toEqual([
        'Node start: the store (blazegraph) did not answer within 30 s when asked for the legacy shared-memory heads; asking again in 2 s (attempt 2)',
        'Node start: the store (blazegraph) did not answer within 30 s when asked for the legacy shared-memory markers; asking again in 2 s (attempt 2)',
      ]);

      // The next start uses the capture that this one wrote, and does not ask for the heads.
      vi.useRealTimers();
      const next = await slowStore({});
      const restarted = {};
      await initializeRfc64LegacySwmBoundaryV1(restarted, root, next.store);
      expect(next.reads).toEqual([MARKERS]);
      expect(readRfc64LegacySwmBoundaryCountV1(restarted, CONTEXT_GRAPH_ID)).toBe(1);
    });

    it('ends the start with what was tried when the store stays silent', async () => {
      const { store, reads } = await slowStore({ [HEADS]: Number.POSITIVE_INFINITY });

      const { owner, warnings, error, tookMs } = await initialize(store);

      expect(error?.message).toBe(
        'The node can\'t start: the store (blazegraph) did not answer within 30 s when asked for the legacy shared-memory heads, '
        + 'in 3 attempts over 96 s. Check that the store answers queries, then start the node again',
      );
      expect(error?.cause).toBeInstanceOf(StoreOperationTimeoutError);
      expect(reads).toEqual([HEADS, HEADS, HEADS]);
      expect(warnings).toHaveLength(2);
      expect(tookMs).toBeLessThanOrEqual(START_STORE_READ_RETRY_MS + READ_LIMIT_MS);
      expect(readRfc64LegacySwmBoundaryCountV1(owner, CONTEXT_GRAPH_ID)).toBe(0);
    });

    it('shares the time limit between the two reads', async () => {
      const { store, reads } = await slowStore({ [HEADS]: 2, [MARKERS]: Number.POSITIVE_INFINITY });

      const { error } = await initialize(store);

      expect(error?.message).toContain('the legacy shared-memory markers, in 1 attempt over 30 s');
      expect(reads).toEqual([HEADS, HEADS, HEADS, MARKERS]);
    });

    it('asks again when the node\'s own store queue refuses the read, and gives up on that too', async () => {
      const refusal = () => new StoreSchedulerBusyError('queue_full', 'background', MARKERS);
      const passing = await slowStore({ [MARKERS]: 3 }, refusal);
      const passed = await initialize(passing.store);
      expect(passed.error).toBeUndefined();
      expect(passed.warnings[2]).toBe(
        'Node start: the store (sparql-http) was too busy to answer when asked for the legacy shared-memory markers; asking again in 8 s (attempt 4)',
      );

      vi.useRealTimers();
      const lasting = await slowStore({ [MARKERS]: Number.POSITIVE_INFINITY }, refusal);
      const failed = await initialize(lasting.store);
      // Every announced attempt was made, and none was waited for in vain.
      expect(lasting.reads.filter((read) => read === MARKERS)).toHaveLength(failed.warnings.length + 1);
      expect(failed.warnings.at(-1)).toContain('asking again in 10 s (attempt 10)');
      expect(failed.tookMs).toBe(74_000);
      expect(failed.error?.message).toContain('The node can\'t start: the store (sparql-http) was too busy to answer');
      expect(failed.error?.cause).toBeInstanceOf(StoreSchedulerBusyError);
      expect(failed.tookMs).toBeLessThanOrEqual(START_STORE_READ_RETRY_MS);
    });

    it.each([
      ['blazegraph', 503], ['blazegraph', 429], ['sparql-http', 503], ['sparql-http', 504],
    ])('asks again when a %s server answers HTTP %i', async (backend, status) => {
      const failure = await httpFailure(backend, () => new Response('queue of store.invalid is full', { status }));
      const { store, reads } = await slowStore({ [MARKERS]: 1 }, () => failure);

      const { warnings, error } = await initialize(store, undefined, backend);

      expect(error).toBeUndefined();
      expect(reads).toEqual([HEADS, MARKERS, MARKERS]);
      expect(warnings).toEqual([
        `Node start: the store (${backend}) answered HTTP ${status} when asked for the legacy shared-memory markers; asking again in 2 s (attempt 2)`,
      ]);
    });

    it.each([
      ['refuses the connection', () => { throw new TypeError('fetch failed'); }],
      ['answers HTTP 500', () => new Response('broken', { status: 500 })],
      ['is gone behind its proxy', () => new Response('bad gateway', { status: 502 })],
    ])('fails at once when the server %s', async (_what, answer: () => Response) => {
      for (const backend of ['blazegraph', 'sparql-http']) {
        const failure = await httpFailure(backend, answer);
        const { store, reads } = await slowStore({ [HEADS]: 1 }, () => failure);

        const { warnings, error } = await initialize(store, undefined, backend);

        expect(error).toBe(failure);
        expect(reads).toEqual([HEADS]);
        expect(warnings).toEqual([]);
        vi.useRealTimers();
      }
    });

    it.each([HEADS, MARKERS])('fails at once on any other error of %s', async (source) => {
      const failure = new Error('connection refused');
      const { store, reads } = await slowStore({ [source]: 1 }, () => failure);

      const { warnings, error, tookMs } = await initialize(store);

      expect(error).toBe(failure);
      expect(reads.filter((read) => read === source)).toHaveLength(1);
      expect(warnings).toEqual([]);
      expect(tookMs).toBe(0);
    });

    it('ends the pause between two reads when the node is asked to stop', async () => {
      const { store, reads } = await slowStore({ [HEADS]: Number.POSITIVE_INFINITY });
      const stop = new AbortController();
      const initializing = initialize(store, stop.signal);
      // The store's limit has passed and the first pause has begun; half of it goes by.
      while (reads.length === 0) await new Promise((resolve) => { setImmediate(resolve); });
      setTimeout(() => stop.abort(new DOMException('asked to stop', 'AbortError')), READ_LIMIT_MS + 1_000);

      const { warnings, error, tookMs } = await initializing;

      expect(error).toMatchObject({ name: 'AbortError', message: 'asked to stop' });
      expect(tookMs).toBe(READ_LIMIT_MS + 1_000);
      expect(warnings).toHaveLength(1);
      expect(reads).toEqual([HEADS]);
    });
  });
});

/** The closed-set code a promote caller uses to tell the retirement fence from a hard refusal. */
const FENCE_CODE = 'RFC64_LEGACY_SWM_BOUNDARY_RETIREMENT_IN_PROGRESS';

function thrownBy(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error('expected the call to throw');
}

function expectFenceRejection(run: () => unknown): void {
  const refusal = thrownBy(run);
  expect(refusal).toBeInstanceOf(Error);
  expect((refusal as Error).message).toContain('retirement is in progress; retry promotion');
  expect(Reflect.get(refusal as object, 'code')).toBe(FENCE_CODE);
}

async function secureTempRoot(roots: string[]): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'dkg-rfc64-legacy-boundary-'));
  await chmod(root, 0o700);
  roots.push(root);
  return root;
}

function captureBinding(
  contextGraphId = CONTEXT_GRAPH_ID,
  ual = UAL_ONE,
): Record<string, string> {
  return {
    metaGraph: contextGraphWorkspaceMetaGraphUri(contextGraphId),
    head: `${ual}#dkg-swm-head`,
    ual,
    contextGraphId: JSON.stringify(contextGraphId),
  };
}

function scriptedCaptureStore(
  captureResult: QueryResult,
): TripleStore {
  const store = new OxigraphStore();
  const query = store.query.bind(store);
  vi.spyOn(store, 'query').mockImplementation(async (sparql, options) => {
    if (options?.source === 'agent.rfc64.legacySwmBoundary.readHeads') {
      return captureResult;
    }
    return query(sparql, options);
  });
  return store;
}

function testUal(kaNumber: number): string {
  return `did:dkg:otp:20430/0x1111111111111111111111111111111111111111/${kaNumber}`;
}
