// SPDX-License-Identifier: Apache-2.0

import { createHash } from 'node:crypto';

import  {
  assertCanonicalDeterministicUalV1,
  assertAuthorCatalogScopeV1,
  assertContextGraphIdV1,
  assertSwmAuthorInventoryShareOperationIdV1,
  contextGraphSharedMemoryMetaUri,
  contextGraphWorkspaceMetaGraphUri,
  contextGraphWorkspaceGraphUri,
  createGraphKnowledgeAssetScope,
  knowledgeAssetLayerGraphUri,
  MemoryLayer,
  type AuthorCatalogScopeV1,
  type ContextGraphIdV1,
  type PositiveDecimalU64V1,
} from '@origintrail-official/dkg-core';
import type { Quad, TripleStore } from '@origintrail-official/dkg-storage';

import type { StartStoreRead } from '../start-store-read.js';
import { createRfc64DurableFileStoreV1 } from './durable-file-store-v1.js';
import {
  decodeRfc64BindingValueV1,
  encodeRfc64LegacySwmBoundaryCaptureV1,
  parseRfc64LegacySwmBoundaryCaptureV1,
  encodeRfc64LegacySwmRepublishedMarkerV1,
  encodeRfc64LateLegacySwmBoundaryEntryV1,
  parseRfc64LateLegacySwmBoundaryEntryV1,
  compareEntries,
  compareLateEntries,
  assertPositiveDecimalU64V1,
  RFC64_LEGACY_SWM_HEAD_LIMIT_V1,
  type Rfc64LegacySwmBoundaryEntryV1,
  type Rfc64LegacySwmBoundaryCaptureV1,
  type Rfc64LateLegacySwmBoundaryEntryV1,
} from './legacy-swm-boundary-codec-v1.js';
export {
  describeRfc64LegacySwmFenceEventV1,
  rfc64LegacySwmFenceEventLoggerV1,
} from './legacy-swm-boundary-fence-v1.js';
import {
  assertRfc64LegacySwmPreparationAdmittedV1,
  beginRfc64LegacySwmPreparationV1,
  createRfc64LegacySwmFenceCoordinatorV1,
  endRfc64LegacySwmAdmissionWaitsV1,
  runRfc64LegacySwmRetirementV1,
  waitForRfc64LegacySwmPreparationAdmissionV1,
  waitForRfc64LegacySwmPromoteAdmissionV1,
  RFC64_LEGACY_SWM_FENCE_WAIT_LIMIT_MS,
  type Rfc64LegacySwmAdmissionWaitEndV1,
  type Rfc64LegacySwmFenceCoordinatorV1,
  type Rfc64LegacySwmFenceOptionsV1,
} from './legacy-swm-boundary-fence-v1.js';


const RFC64_LEGACY_SWM_CAPTURE_PATH_V1 = 'legacy-swm-boundary-v1/capture.json';
const RFC64_LEGACY_SWM_REPUBLISHED_PREFIX_V1 =
  'legacy-swm-boundary-v1/republished';
const RFC64_LEGACY_SWM_LATE_MARKER_GRAPH_V1 =
  'urn:dkg:rfc64:legacy-swm-boundary:v1';
const RFC64_LEGACY_SWM_LATE_MARKER_PREDICATE_V1 =
  'urn:dkg:rfc64:legacy-swm-boundary:v1#late-entry';
const RFC64_LEGACY_SWM_LATE_MARKER_SUBJECT_PREFIX_V1 =
  'urn:dkg:rfc64:legacy-swm-boundary:v1:late:';
const RFC64_LEGACY_SWM_CAPTURE_MAX_BYTES_V1 = 64 * 1024 * 1024;
const RFC64_LEGACY_SWM_REPUBLISHED_MAX_BYTES_V1 = 2 * 1024;
const RFC64_LEGACY_SWM_META_GRAPH_LIMIT_V1 = 16_384;
const CONTEXT_GRAPH_PREFIX = 'did:dkg:context-graph:';
const SWM_META_SUFFIX = '/_shared_memory_meta';
const SWM_HEAD_SUFFIX = '#dkg-swm-head';
const KA_UAL = 'http://dkg.io/ontology/kaUal';
const SHARE_OPERATION_ID = 'http://dkg.io/ontology/shareOperationId';
const CONTEXT_GRAPH_ID = 'http://dkg.io/ontology/contextGraphId';
const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
const WORKSPACE_OPERATION = 'http://dkg.io/ontology/WorkspaceOperation';

interface Rfc64OutstandingLegacySwmBoundaryEntryV1 {
  readonly entry: Rfc64LegacySwmBoundaryEntryV1;
  /** Null identifies an entry owned by the immutable first-upgrade capture. */
  readonly lateMarker: Quad | null;
}

export interface Rfc64LateLegacySwmAtomicCompanionV1 {
  readonly graphUri: string;
  readonly subject: string;
  readonly quads: readonly Quad[];
  readonly settle: (committed: boolean | undefined) => void;
}

interface Rfc64LegacySwmBoundaryStateV1 {
  readonly durableFiles: ReturnType<typeof createRfc64DurableFileStoreV1>;
  readonly store: TripleStore;
  readonly entriesByContextGraph: Map<
    string,
    Map<string, Rfc64OutstandingLegacySwmBoundaryEntryV1[]>
  >;
  entryCount: number;
  readonly revisions: Map<string, number>;
  revisionSequence: number;
  /** The preparation fences and the chain that serializes retirements. */
  readonly fence: Rfc64LegacySwmFenceCoordinatorV1;
}

const rfc64LegacySwmBoundaryStatesV1 =
  new WeakMap<object, Rfc64LegacySwmBoundaryStateV1>();

/**
 * Establish the one-time 10.0.16 upgrade boundary before networking starts.
 * Existing graph-scoped SWM heads remain readable through the legacy store but
 * are never inferred into a signed catalog. Only a later normal share/update
 * may durably retire a captured entry.
 *
 * `readStore` runs the two store reads and may repeat them: each is one SELECT
 * and the check of its rows. The capture is written, and the state of the
 * boundary set, only after a read has succeeded.
 */
export async function initializeRfc64LegacySwmBoundaryV1(
  owner: object,
  persistenceRoot: string,
  store: TripleStore,
  fenceOptions?: Rfc64LegacySwmFenceOptionsV1,
  readStore: StartStoreRead = (_what, read) => read(),
): Promise<void> {
  const durableFiles = createRfc64DurableFileStoreV1<'capture' | 'republished'>(
    persistenceRoot,
  );
  const existing = await durableFiles.readOptionalBoundedBytes({
    relativePath: RFC64_LEGACY_SWM_CAPTURE_PATH_V1,
    maxBytes: RFC64_LEGACY_SWM_CAPTURE_MAX_BYTES_V1,
    label: 'RFC-64 legacy SWM boundary capture',
  });
  const capture = existing === null
    ? await readStore('the legacy shared-memory heads', (signal) => captureRfc64LegacySwmBoundaryV1(store, signal))
    : parseRfc64LegacySwmBoundaryCaptureV1(existing);
  if (
    existing !== null
    && !bytesEqual(existing, encodeRfc64LegacySwmBoundaryCaptureV1(capture))
  ) {
    throw new Error('RFC-64 legacy SWM boundary capture is not canonical');
  }
  if (existing === null) {
    await durableFiles.putExactBytes({
      relativePath: RFC64_LEGACY_SWM_CAPTURE_PATH_V1,
      bytes: encodeRfc64LegacySwmBoundaryCaptureV1(capture),
      maxBytes: RFC64_LEGACY_SWM_CAPTURE_MAX_BYTES_V1,
      label: 'RFC-64 legacy SWM boundary capture',
      kind: 'capture',
    });
  }

  const entriesByContextGraph = new Map<
    string,
    Map<string, Rfc64OutstandingLegacySwmBoundaryEntryV1[]>
  >();
  let entryCount = 0;
  for (const entry of capture.entries) {
    const marker = encodeRfc64LegacySwmRepublishedMarkerV1(entry);
    const retired = await durableFiles.readOptionalBoundedBytes({
      relativePath: rfc64LegacySwmRepublishedPathV1(entry),
      maxBytes: RFC64_LEGACY_SWM_REPUBLISHED_MAX_BYTES_V1,
      label: 'RFC-64 legacy SWM republished marker',
    });
    if (retired !== null) {
      if (!bytesEqual(retired, marker)) {
        throw new Error(
          `RFC-64 legacy SWM republished marker differs for ${entry.kaUal}`,
        );
      }
      continue;
    }
    addRfc64OutstandingLegacySwmBoundaryEntryV1(entriesByContextGraph, {
      entry,
      lateMarker: null,
    });
    entryCount += 1;
  }
  const lateEntries = await readStore(
    'the legacy shared-memory markers',
    (signal) => readRfc64LateLegacySwmBoundaryEntriesV1(store, signal),
  );
  if (entryCount + lateEntries.length > RFC64_LEGACY_SWM_HEAD_LIMIT_V1) {
    throw new Error(
      `RFC-64 legacy SWM boundary exceeds head limit ` +
      `${RFC64_LEGACY_SWM_HEAD_LIMIT_V1}`,
    );
  }
  for (const lateEntry of lateEntries) {
    addRfc64OutstandingLegacySwmBoundaryEntryV1(entriesByContextGraph, {
      entry: lateEntry,
      lateMarker: rfc64LateLegacySwmBoundaryMarkerQuadV1(lateEntry),
    });
    entryCount += 1;
  }
  rfc64LegacySwmBoundaryStatesV1.set(owner, {
    durableFiles,
    store,
    entriesByContextGraph,
    entryCount, revisions: new Map(), revisionSequence: 0,
    fence: createRfc64LegacySwmFenceCoordinatorV1(fenceOptions),
  });
}

/** Process-local marker generation; replacement at equal count is still new work. */
export function readRfc64LegacySwmBoundaryRevisionV1(owner: object, contextGraphId: string): number {
  return rfc64LegacySwmBoundaryStatesV1.get(owner)?.revisions.get(contextGraphId) ?? 0;
}

/** Privacy-safe status projection: expose a count, never historical UALs. */
export function readRfc64LegacySwmBoundaryCountV1(
  owner: object,
  contextGraphId: string,
): number {
  return rfc64LegacySwmBoundaryStatesV1.get(owner)
    ?.entriesByContextGraph.get(contextGraphId)?.size ?? 0;
}

/** Whether a marker of this asset is outstanding. Process-local, so it can be asked for every held asset. */
export function hasRfc64LegacySwmBoundaryMarkerV1(owner: object, contextGraphId: string, kaUal: string): boolean {
  return rfc64LegacySwmBoundaryStatesV1.get(owner)?.entriesByContextGraph.get(contextGraphId)?.has(kaUal) === true;
}

/**
 * Resolve the exact root SWM graphs that a cold catalog bootstrap may preserve
 * as legacy read-only state. Immutable upgrade-capture entries are rechecked
 * against their durable retirement marker. Post-capture entries are admitted
 * only when their canonical marker is presently stored, so a provisional
 * process-only preparation can never authorize an omission.
 */
export async function resolveRfc64LegacySwmColdBootstrapOmissionsV1(
  owner: object,
  scope: Readonly<AuthorCatalogScopeV1>,
): Promise<ReadonlySet<string>> {
  return (await resolveRfc64LegacySwmBoundaryEvidenceV1(owner, scope))
    .graphAllowlist;
}

export interface Rfc64LegacySwmBoundaryEvidenceV1 {
  readonly graphAllowlist: ReadonlySet<string>;
  /** Highest durable late-generation marker for each exactly scoped root UAL. */
  readonly lateAssertionVersionByKaUal: ReadonlyMap<string, PositiveDecimalU64V1>;
}

export interface Rfc64LegacySwmBoundaryReceiverLeaseV1 {
  readonly evidence: Readonly<Rfc64LegacySwmBoundaryEvidenceV1>;
  readonly retireAppliedAssets: (
    assets: readonly Readonly<Rfc64RepublishedLegacySwmAssetV1>[],
  ) => Promise<void>;
  readonly release: () => void;
}

/**
 * Resolve durable negative-completeness evidence for every receiver history
 * disposition. The version floor prevents a stale catalog replay from
 * replacing a newer same-UAL root that remains outside the applied catalog
 * closure; immutable upgrade-capture entries intentionally have no version
 * floor because their exact generation was not recorded by 10.0.16.
 */
export async function resolveRfc64LegacySwmBoundaryEvidenceV1(
  owner: object,
  scope: Readonly<AuthorCatalogScopeV1>,
): Promise<Readonly<Rfc64LegacySwmBoundaryEvidenceV1>> {
  assertAuthorCatalogScopeV1(scope);
  if (scope.subGraphName !== null) {
    return Object.freeze({
      graphAllowlist: new Set<string>(),
      lateAssertionVersionByKaUal: new Map<string, PositiveDecimalU64V1>(),
    });
  }
  const state = rfc64LegacySwmBoundaryStatesV1.get(owner);
  if (state === undefined) {
    throw new Error('RFC-64 legacy SWM boundary persistence is unavailable');
  }

  const allowed = new Set<string>();
  const lateAssertionVersionByKaUal = new Map<string, PositiveDecimalU64V1>();
  const captured = state.entriesByContextGraph.get(scope.contextGraphId);
  if (captured !== undefined) {
    for (const [kaUal, tracked] of captured) {
      if (!tracked.some((entry) => entry.lateMarker === null)) continue;
      const identity = assertCanonicalDeterministicUalV1(kaUal);
      if (
        identity.chainId !== scope.networkId
        || identity.agentAddress !== scope.authorAddress
      ) {
        continue;
      }
      const retiredMarker = encodeRfc64LegacySwmRepublishedMarkerV1({
        contextGraphId: scope.contextGraphId,
        kaUal: identity.ual,
      });
      const retired = await state.durableFiles.readOptionalBoundedBytes({
        relativePath: rfc64LegacySwmRepublishedPathV1({
          contextGraphId: scope.contextGraphId,
          kaUal: identity.ual,
        }),
        maxBytes: RFC64_LEGACY_SWM_REPUBLISHED_MAX_BYTES_V1,
        label: 'RFC-64 legacy SWM republished marker',
      });
      if (retired !== null) {
        if (!bytesEqual(retired, retiredMarker)) {
          throw new Error(
            `RFC-64 legacy SWM republished marker differs for ${identity.ual}`,
          );
        }
        continue;
      }
      allowed.add(rfc64LegacySwmGraphV1(scope.contextGraphId, identity));
    }
  }

  // Read the marker graph itself rather than trusting entries hydrated by
  // prepareRfc64LateLegacySwmBoundaryV1. This turns a clean non-commit race
  // into a conservative denial and survives process restart.
  for (const entry of await readRfc64LateLegacySwmBoundaryEntriesV1(state.store)) {
    if (entry.contextGraphId !== scope.contextGraphId) continue;
    const identity = assertCanonicalDeterministicUalV1(entry.kaUal);
    if (
      identity.chainId !== scope.networkId
      || identity.agentAddress !== scope.authorAddress
    ) {
      continue;
    }
    allowed.add(rfc64LegacySwmGraphV1(scope.contextGraphId, identity));
    const previousVersion = lateAssertionVersionByKaUal.get(identity.ual);
    if (
      previousVersion === undefined
      || BigInt(entry.assertionVersion) > BigInt(previousVersion)
    ) {
      lateAssertionVersionByKaUal.set(identity.ual, entry.assertionVersion);
    }
  }
  return Object.freeze({
    graphAllowlist: allowed,
    lateAssertionVersionByKaUal,
  });
}

/**
 * Fence new late-boundary preparations while the native receiver proves and
 * commits one exact catalog transition. Existing preparations drain before
 * evidence is read, and retirement runs inside the same serialized lease so
 * no newer root generation can appear between the version check and catalog
 * activation.
 *
 * `replay` names a lease for a head that is the durable applied head already:
 * it lets leases that apply a new head go first for the node-wide turn.
 */
export async function acquireRfc64LegacySwmBoundaryReceiverLeaseV1(
  owner: object,
  scope: Readonly<AuthorCatalogScopeV1>,
  request: Readonly<{ replay?: boolean }> = {},
): Promise<Readonly<Rfc64LegacySwmBoundaryReceiverLeaseV1>> {
  assertAuthorCatalogScopeV1(scope);
  if (scope.subGraphName !== null) {
    return Object.freeze({
      evidence: Object.freeze({
        graphAllowlist: new Set<string>(),
        lateAssertionVersionByKaUal: new Map<string, PositiveDecimalU64V1>(),
      }),
      retireAppliedAssets: async () => undefined,
      release: () => undefined,
    });
  }
  const state = rfc64LegacySwmBoundaryStatesV1.get(owner);
  if (state === undefined) {
    throw new Error('RFC-64 legacy SWM boundary persistence is unavailable');
  }
  let resolveReleased!: () => void;
  const released = new Promise<void>((resolve) => { resolveReleased = resolve; });
  let releaseCalled = false;
  let retirementCalled = false;
  return new Promise<Readonly<Rfc64LegacySwmBoundaryReceiverLeaseV1>>((resolveAcquired, rejectAcquired) => {
    runRfc64LegacySwmRetirementV1(
      state.fence,
      {
        source: 'receiver-lease',
        contextGraphId: scope.contextGraphId,
        yieldsNodeWideTurn: request.replay === true,
      },
      async (dropFence) => {
        const evidence = await resolveRfc64LegacySwmBoundaryEvidenceV1(owner, scope);
        resolveAcquired(Object.freeze({
          evidence,
          retireAppliedAssets: async (
            assets: readonly Readonly<Rfc64RepublishedLegacySwmAssetV1>[],
          ) => {
            if (retirementCalled) {
              throw new Error('RFC-64 legacy SWM boundary lease retirement is unbalanced');
            }
            retirementCalled = true;
            await retireRfc64LegacySwmAssetsV1(
              state,
              scope.contextGraphId,
              assets,
            );
          },
          release: () => {
            if (releaseCalled) return;
            releaseCalled = true;
            // The caller has left the exact receiver boundary. Drop this CG's
            // preparation fence synchronously so a root write begun immediately
            // after release is admitted without waiting for the mutation-tail
            // continuation to take another microtask turn.
            dropFence();
            resolveReleased();
          },
        }));
        await released;
      },
    ).then((outcome) => {
      // The lease did not get its turn within the fence's bound: the receiver
      // fails this exchange and takes the catalog head again later.
      if (!outcome.ran) {
        rejectAcquired(new Error('RFC-64 legacy SWM boundary lease was not acquired in time'));
      }
    }, rejectAcquired);
  });
}

/**
 * Prepare the exact negative-completeness marker that the publisher commits
 * atomically with a root SWM graph while explicit legacy authority or the
 * global kill switch owns delivery. Hydrating process-local state first is
 * conservative on a clean capability refusal and idempotent across retries;
 * only the caller's compound store mutation makes the marker durable.
 */
export function prepareRfc64LateLegacySwmBoundaryV1(
  owner: object,
  contextGraphId: string,
  kaUalInput: string,
  shareOperationId: string,
  assertionVersionInput: string,
): Readonly<Rfc64LateLegacySwmAtomicCompanionV1> {
  const state = rfc64LegacySwmBoundaryStatesV1.get(owner);
  if (state === undefined) {
    throw new Error('RFC-64 legacy SWM boundary persistence is unavailable');
  }
  assertContextGraphIdV1(
    contextGraphId,
    'RFC-64 late legacy SWM boundary contextGraphId',
  );
  const kaUal = assertCanonicalDeterministicUalV1(kaUalInput).ual;
  assertSwmAuthorInventoryShareOperationIdV1(shareOperationId);
  const assertionVersion = assertPositiveDecimalU64V1(assertionVersionInput);
  assertRfc64LegacySwmPreparationAdmittedV1(state.fence, contextGraphId, kaUal);
  const entry = Object.freeze({
    version: 1,
    contextGraphId,
    kaUal,
    shareOperationId,
    assertionVersion,
  } satisfies Rfc64LateLegacySwmBoundaryEntryV1);
  const lateMarker = rfc64LateLegacySwmBoundaryMarkerQuadV1(entry);
  const outstanding = state.entriesByContextGraph
    .get(contextGraphId)?.get(kaUal) ?? [];
  const alreadyTracked = outstanding.some((candidate) => (
    candidate.lateMarker?.subject === lateMarker.subject
  ));
  if (!alreadyTracked) {
    if (state.entryCount >= RFC64_LEGACY_SWM_HEAD_LIMIT_V1) {
      throw new Error(
        `RFC-64 legacy SWM boundary exceeds head limit ` +
        `${RFC64_LEGACY_SWM_HEAD_LIMIT_V1}`,
      );
    }
    addRfc64OutstandingLegacySwmBoundaryEntryV1(
      state.entriesByContextGraph,
      { entry, lateMarker },
    );
    state.entryCount += 1;
    state.revisions.set(contextGraphId, ++state.revisionSequence);
  }
  // Both scopes are registered only after every throwing statement above, so a refused or failed
  // prepare can never leave a preparation behind that a retirement would wait on forever.
  const releasePreparation = beginRfc64LegacySwmPreparationV1(state.fence, contextGraphId, kaUal);
  let settled = false;
  return Object.freeze({
    graphUri: RFC64_LEGACY_SWM_LATE_MARKER_GRAPH_V1,
    subject: lateMarker.subject,
    quads: Object.freeze([lateMarker]),
    settle: (committed: boolean | undefined) => {
      if (settled) return;
      settled = true;
      try {
        if (committed === false && !alreadyTracked) {
          removeRfc64OutstandingLegacySwmBoundaryEntryV1(
            state,
            contextGraphId,
            kaUal,
            lateMarker.subject,
          );
        }
      } finally {
        releasePreparation();
      }
    },
  });
}

/** How long a seam that can wait holds a root write back for a fence to drop. */
export const RFC64_LEGACY_SWM_PREPARATION_ADMISSION_WAIT_MS = 2_000;

/**
 * Wait, within a short bound, for the fences that would refuse this root write
 * to drop. The Core's StorageACK calls it right before it prepares the
 * companion: a fence is normally up for milliseconds, and without the wait
 * each of those costs a declined acknowledgement. The promote has its own,
 * longer wait ({@link awaitRfc64LegacySwmPromoteAdmissionV1}).
 */
export async function awaitRfc64LateLegacySwmBoundaryAdmissionV1(
  owner: object,
  contextGraphId: string,
  kaUalInput: string,
  limitMs: number = RFC64_LEGACY_SWM_PREPARATION_ADMISSION_WAIT_MS,
): Promise<Rfc64LegacySwmAdmissionWaitEndV1 | undefined> {
  const admission = resolveRfc64LegacySwmAdmissionV1(owner, kaUalInput);
  if (admission === undefined) return undefined;
  return waitForRfc64LegacySwmPreparationAdmissionV1(admission.fence, contextGraphId, admission.kaUal, limitMs);
}

/**
 * How long a promote waits for the fences in front of its root write to drop,
 * and how long a fence may have been up without a break before a promote no
 * longer waits for it (GH#3052).
 */
export const RFC64_LEGACY_SWM_PROMOTE_ADMISSION_WAIT_MS = 60_000;

/**
 * How many promotes may wait the full time for a fence at once on the node.
 * One more gets the two-second wait of the other seams, so a client that sends
 * many shares into a fenced graph at once cannot hold that many requests for a
 * minute.
 */
export const RFC64_LEGACY_SWM_PROMOTE_ADMISSION_WAITERS = 16;

/**
 * The promote's admission wait (GH#3052). It ends as soon as neither the graph
 * nor the asset is fenced, and the promote then prepares at once. A receiver
 * lease or a republish retirement holds a graph's fence for seconds to tens of
 * seconds, often several back to back; with a wait of two seconds such a share
 * was refused and retried by the promote queue about a minute later, then
 * after two, four and eight minutes, so one refusal made a share take a minute
 * or more and a share refused at each attempt failed after a quarter of an
 * hour although the fence dropped many times in between.
 *
 * The wait is bounded. It lasts at most
 * {@link RFC64_LEGACY_SWM_PROMOTE_ADMISSION_WAIT_MS}, about the first retry of
 * the promote queue that it replaces (48 to 72 s), because the promote holds
 * its assertion's lifecycle lock and a worker slot or an HTTP request while it
 * waits. It does not wait for a fence that has been up that long without a
 * break, held by one holder or handed on between several: such a fence is
 * stuck or saturated rather than busy, and promotes waiting behind it would
 * hold worker slots for nothing. At most
 * {@link RFC64_LEGACY_SWM_PROMOTE_ADMISSION_WAITERS} promotes wait the full
 * time at once.
 * The waits end when the node begins to stop
 * ({@link endRfc64LegacySwmBoundaryAdmissionWaitsV1}). A promote that stops
 * waiting is refused as before, and a queued share is retried by the queue.
 * The wait reserves nothing, so a fence raised between its end and the prepare
 * refuses the prepare the same way.
 */
export async function awaitRfc64LegacySwmPromoteAdmissionV1(
  owner: object,
  contextGraphId: string,
  kaUalInput: string,
): Promise<void> {
  const admission = resolveRfc64LegacySwmAdmissionV1(owner, kaUalInput);
  if (admission === undefined) return;
  await waitForRfc64LegacySwmPromoteAdmissionV1(admission.fence, contextGraphId, admission.kaUal, {
    waitLimitMs: RFC64_LEGACY_SWM_PROMOTE_ADMISSION_WAIT_MS,
    maxFenceAgeMs: RFC64_LEGACY_SWM_PROMOTE_ADMISSION_WAIT_MS,
    maxWaiters: RFC64_LEGACY_SWM_PROMOTE_ADMISSION_WAITERS,
    overflowWaitLimitMs: RFC64_LEGACY_SWM_PREPARATION_ADMISSION_WAIT_MS,
  });
}

/**
 * How long the staging of a publish waits at most. A fence whose holder never
 * gets its turn drops after the same time ({@link RFC64_LEGACY_SWM_FENCE_WAIT_LIMIT_MS}),
 * and it is half of the promote's wait: a direct publish is a request somebody
 * is waiting for with the chain still ahead of it, and a queued one holds a
 * publisher wallet and is retried within seconds.
 */
export const RFC64_LEGACY_SWM_PUBLISH_ADMISSION_WAIT_MS = RFC64_LEGACY_SWM_FENCE_WAIT_LIMIT_MS;

/**
 * The admission wait of a publish's staging: the promote's wait with a shorter
 * bound, counted among the same waiters. `limitMs` is what is left of the
 * caller's own bound when it waits a second time.
 */
export async function awaitRfc64LegacySwmPublishAdmissionV1(
  owner: object,
  contextGraphId: string,
  kaUalInput: string,
  limitMs: number = RFC64_LEGACY_SWM_PUBLISH_ADMISSION_WAIT_MS,
): Promise<void> {
  const admission = resolveRfc64LegacySwmAdmissionV1(owner, kaUalInput);
  if (admission === undefined) return;
  const waitLimitMs = Math.min(limitMs, RFC64_LEGACY_SWM_PUBLISH_ADMISSION_WAIT_MS);
  await waitForRfc64LegacySwmPromoteAdmissionV1(admission.fence, contextGraphId, admission.kaUal, {
    waitLimitMs,
    maxFenceAgeMs: RFC64_LEGACY_SWM_PROMOTE_ADMISSION_WAIT_MS,
    maxWaiters: RFC64_LEGACY_SWM_PROMOTE_ADMISSION_WAITERS,
    overflowWaitLimitMs: Math.min(waitLimitMs, RFC64_LEGACY_SWM_PREPARATION_ADMISSION_WAIT_MS),
  }, 'publish');
}

/**
 * The node begins to stop: end every admission wait of this boundary now and
 * for the rest of the run, so a root write held back by a fence is refused at
 * once (and retried after the restart) instead of being cut off by the
 * shutdown deadline. A no-op for an owner without a boundary.
 */
export function endRfc64LegacySwmBoundaryAdmissionWaitsV1(owner: object): void {
  const state = rfc64LegacySwmBoundaryStatesV1.get(owner);
  if (state !== undefined) endRfc64LegacySwmAdmissionWaitsV1(state.fence);
}

/** The fences an admission wait watches, or nothing to wait for (no boundary, or a UAL the prepare refuses). */
function resolveRfc64LegacySwmAdmissionV1(
  owner: object,
  kaUalInput: string,
): { fence: Rfc64LegacySwmFenceCoordinatorV1; kaUal: string } | undefined {
  const state = rfc64LegacySwmBoundaryStatesV1.get(owner);
  if (state === undefined) return undefined;
  try {
    return { fence: state.fence, kaUal: assertCanonicalDeterministicUalV1(kaUalInput).ual };
  } catch {
    return undefined; // The prepare reports an invalid UAL.
  }
}

/**
 * The root companion resolver the publisher's seams take: the synchronous
 * prepare, with its admission wait attached for the seams that can wait.
 */
export function rfc64LateLegacySwmCompanionResolverV1(owner: object) {
  return Object.assign(
    (input: Readonly<{
      contextGraphId: string;
      kaUal: string;
      shareOperationId: string;
      assertionVersion: string;
    }>) => prepareRfc64LateLegacySwmBoundaryV1(
      owner,
      input.contextGraphId,
      input.kaUal,
      input.shareOperationId,
      input.assertionVersion,
    ),
    {
      awaitAdmission: async (input: Readonly<{ contextGraphId: string; kaUal: string }>) => {
        await awaitRfc64LateLegacySwmBoundaryAdmissionV1(owner, input.contextGraphId, input.kaUal);
      },
    },
  );
}

export interface Rfc64RepublishedLegacySwmAssetV1 {
  readonly kaUal: string;
  readonly assertionVersion: string;
}

/**
 * Retire only captured historical entries that reached an exact, verified
 * catalog successor through the normal 10.0.16 authoring path.
 */
export async function markRfc64LegacySwmRepublishedV1(
  owner: object,
  contextGraphId: string,
  assets: readonly Readonly<Rfc64RepublishedLegacySwmAssetV1>[],
): Promise<void> {
  const state = rfc64LegacySwmBoundaryStatesV1.get(owner);
  if (state === undefined) return;
  assertContextGraphIdV1(
    contextGraphId,
    'RFC-64 legacy SWM boundary contextGraphId',
  );
  const canonicalContextGraphId = contextGraphId;
  const canonicalAssets = new Map<string, PositiveDecimalU64V1>();
  for (const asset of assets) {
    const kaUal = assertCanonicalDeterministicUalV1(asset.kaUal).ual;
    const assertionVersion = assertPositiveDecimalU64V1(asset.assertionVersion);
    const previous = canonicalAssets.get(kaUal);
    if (previous === undefined || BigInt(assertionVersion) > BigInt(previous)) {
      canonicalAssets.set(kaUal, assertionVersion);
    }
  }
  const outcome = await runRfc64LegacySwmRetirementV1(
    state.fence,
    { source: 'republish-retirement', contextGraphId: canonicalContextGraphId },
    () => retireCanonicalRfc64LegacySwmAssetsV1(
      state,
      canonicalContextGraphId,
      canonicalAssets,
    ),
  );
  // Nothing was retired within the fence's bound. The projection pass must
  // fail like it does on a store error here: its supervisor repeats a failed
  // pass on its timer and never repeats one that reported success.
  if (!outcome.ran) {
    throw new Error('RFC-64 legacy SWM republish retirement did not get its turn in time');
  }
}

/**
 * What became of one retirement after a finalized VM twin:
 * - `retired`: the asset's markers up to the given version are gone;
 * - `kept`: nothing was retired, and nothing is left to do for this request.
 *   No marker of the asset is outstanding, or its shared copy is there again
 *   and owns the marker;
 * - `not-run`: the retirement did not get its turn within the fence's bound.
 *   The marker stays, and only a later retirement removes it.
 */
export type Rfc64LegacySwmFinalizedVmRetirementV1 = 'retired' | 'kept' | 'not-run';

/**
 * A verified, finalized VM twin can supersede an exact legacy SWM root even
 * when that root never entered the author catalog. The caller must first
 * prove byte-identical VM/SWM content and finish SWM cleanup. Recheck the
 * physical graph and head under the legacy preparation fence before retiring
 * its marker: a concurrent new share must either finish first and remain
 * visible here, or retry after this retirement with a new marker. The fence
 * and the drain are the ASSET's: this reads and deletes only that asset's
 * graph, head and markers, so shares of other assets of the graph are
 * neither refused nor waited for.
 *
 * The answer says what became of it, so that a caller can come back for a
 * retirement that did not get its turn. The call runs up to the raised fence
 * before it first waits. `signal` is the caller's lifetime: an abort ends a
 * retirement that is still waiting for its turn, with `not-run`.
 */
export async function retireRfc64LegacySwmAfterFinalizedVmV1(
  owner: object,
  contextGraphId: string,
  kaUalInput: string,
  assertionVersionInput: string,
  subGraphName?: string,
  signal?: AbortSignal,
): Promise<Rfc64LegacySwmFinalizedVmRetirementV1> {
  if (subGraphName !== undefined) return 'kept';
  const state = rfc64LegacySwmBoundaryStatesV1.get(owner);
  if (state === undefined) return 'kept';
  assertContextGraphIdV1(contextGraphId, 'RFC-64 finalized VM legacy boundary contextGraphId');
  const kaUal = assertCanonicalDeterministicUalV1(kaUalInput).ual;
  const assertionVersion = assertPositiveDecimalU64V1(assertionVersionInput);
  // No marker of this asset is outstanding, so there is nothing to retire and
  // nothing to fence. A share that starts later brings a marker of its own,
  // which is not this request's to retire. Markers are tracked from the
  // moment a share prepares one, so one that is in flight is seen here.
  if (state.entriesByContextGraph.get(contextGraphId)?.has(kaUal) !== true) return 'kept';
  // Not retired within the fence's bound: the marker stays, which is the
  // conservative state, until a later retirement removes it.
  const outcome = await runRfc64LegacySwmRetirementV1(
    state.fence,
    { source: 'finalized-vm-retirement', contextGraphId, kaUal, ...(signal === undefined ? {} : { signal }) },
    async () => {
      if (state.entriesByContextGraph.get(contextGraphId)?.has(kaUal) !== true) return false;
      const scope = createGraphKnowledgeAssetScope(kaUal, assertionVersion);
      const swmGraph = knowledgeAssetLayerGraphUri(
        contextGraphId,
        MemoryLayer.SharedWorkingMemory,
        scope,
      );
      const metaGraph = contextGraphSharedMemoryMetaUri(contextGraphId);
      const graph = await state.store.query(
        `SELECT ?s WHERE { GRAPH <${swmGraph}> { ?s ?p ?o } } LIMIT 1`,
        { source: 'agent.rfc64.legacySwmBoundary.finalizedVmGraph', priority: 'background' },
      );
      const head = await state.store.query(
        `SELECT ?p WHERE { GRAPH <${metaGraph}> { <${kaUal}#dkg-swm-head> ?p ?o } } LIMIT 1`,
        { source: 'agent.rfc64.legacySwmBoundary.finalizedVmHead', priority: 'background' },
      );
      if (graph.type !== 'bindings' || head.type !== 'bindings') {
        throw new Error('RFC-64 finalized VM legacy boundary absence query was not bindings');
      }
      if (graph.bindings.length > 0 || head.bindings.length > 0) return false;
      await retireCanonicalRfc64LegacySwmAssetsV1(
        state,
        contextGraphId,
        new Map([[kaUal, assertionVersion]]),
      );
      return true;
    },
  );
  if (!outcome.ran) return 'not-run';
  return outcome.value ? 'retired' : 'kept';
}

async function retireRfc64LegacySwmAssetsV1(
  state: Rfc64LegacySwmBoundaryStateV1,
  contextGraphId: string,
  assets: readonly Readonly<Rfc64RepublishedLegacySwmAssetV1>[],
): Promise<void> {
  assertContextGraphIdV1(
    contextGraphId,
    'RFC-64 legacy SWM boundary contextGraphId',
  );
  const canonicalAssets = new Map<string, PositiveDecimalU64V1>();
  for (const asset of assets) {
    const kaUal = assertCanonicalDeterministicUalV1(asset.kaUal).ual;
    const assertionVersion = assertPositiveDecimalU64V1(asset.assertionVersion);
    const previous = canonicalAssets.get(kaUal);
    if (previous === undefined || BigInt(assertionVersion) > BigInt(previous)) {
      canonicalAssets.set(kaUal, assertionVersion);
    }
  }
  await retireCanonicalRfc64LegacySwmAssetsV1(
    state,
    contextGraphId,
    canonicalAssets,
  );
}

async function retireCanonicalRfc64LegacySwmAssetsV1(
  state: Rfc64LegacySwmBoundaryStateV1,
  contextGraphId: string,
  canonicalAssets: ReadonlyMap<string, PositiveDecimalU64V1>,
): Promise<void> {
  const outstanding = state.entriesByContextGraph.get(contextGraphId);
  if (outstanding === undefined || outstanding.size === 0) return;
  for (const [kaUal, catalogVersion] of [...canonicalAssets.entries()].sort()) {
    const entries = outstanding.get(kaUal);
    if (entries === undefined) continue;
    const retired: Rfc64OutstandingLegacySwmBoundaryEntryV1[] = [];
    const retained: Rfc64OutstandingLegacySwmBoundaryEntryV1[] = [];
    for (const tracked of entries) {
      if (
        tracked.lateMarker !== null
        && BigInt((tracked.entry as Rfc64LateLegacySwmBoundaryEntryV1).assertionVersion)
          > BigInt(catalogVersion)
      ) {
        retained.push(tracked);
        continue;
      }
      retired.push(tracked);
    }
    for (const tracked of retired) {
      if (tracked.lateMarker === null) {
        await state.durableFiles.putExactBytes({
          relativePath: rfc64LegacySwmRepublishedPathV1(tracked.entry),
          bytes: encodeRfc64LegacySwmRepublishedMarkerV1(tracked.entry),
          maxBytes: RFC64_LEGACY_SWM_REPUBLISHED_MAX_BYTES_V1,
          label: 'RFC-64 legacy SWM republished marker',
          kind: 'republished',
        });
      } else {
        await state.store.delete([tracked.lateMarker], {
          source: 'agent.rfc64.legacySwmBoundary.retireLate',
          priority: 'normal',
        });
      }
    }
    state.entryCount -= retired.length;
    if (retired.length > 0) state.revisions.set(contextGraphId, ++state.revisionSequence);
    if (retained.length === 0) outstanding.delete(kaUal);
    else outstanding.set(kaUal, retained);
  }
  if (outstanding.size === 0) {
    state.entriesByContextGraph.delete(contextGraphId);
    state.revisions.delete(contextGraphId);
  }
}

async function readRfc64LateLegacySwmBoundaryEntriesV1(
  store: TripleStore,
  signal?: AbortSignal,
): Promise<readonly Rfc64LateLegacySwmBoundaryEntryV1[]> {
  const result = await store.query(
    `SELECT ?marker ?entry WHERE { ` +
    `GRAPH <${RFC64_LEGACY_SWM_LATE_MARKER_GRAPH_V1}> { ` +
    `?marker <${RFC64_LEGACY_SWM_LATE_MARKER_PREDICATE_V1}> ?entry ` +
    `} } LIMIT ${RFC64_LEGACY_SWM_HEAD_LIMIT_V1 + 1}`,
    {
      source: 'agent.rfc64.legacySwmBoundary.readLate',
      priority: 'background',
      ...(signal === undefined ? {} : { signal }),
    },
  );
  if (result.type !== 'bindings') {
    throw new Error('RFC-64 late legacy SWM boundary query did not return bindings');
  }
  if (result.bindings.length > RFC64_LEGACY_SWM_HEAD_LIMIT_V1) {
    throw new Error(
      `RFC-64 legacy SWM boundary exceeds head limit ` +
      `${RFC64_LEGACY_SWM_HEAD_LIMIT_V1}`,
    );
  }
  const entries = result.bindings.map((row) => {
    const marker = row['marker'];
    const rawEntry = row['entry'];
    if (marker === undefined || rawEntry === undefined || marker.startsWith('"')) {
      throw new Error('RFC-64 late legacy SWM boundary marker is malformed');
    }
    const encoded = decodeRfc64BindingValueV1(rawEntry);
    const entry = parseRfc64LateLegacySwmBoundaryEntryV1(encoded);
    const expected = rfc64LateLegacySwmBoundaryMarkerQuadV1(entry);
    if (marker !== expected.subject || rawEntry !== expected.object) {
      throw new Error('RFC-64 late legacy SWM boundary marker is not canonical');
    }
    return entry;
  }).sort(compareLateEntries);
  if (entries.some((entry, index) => (
    index > 0 && compareLateEntries(entry, entries[index - 1]!) === 0
  ))) {
    throw new Error('RFC-64 late legacy SWM boundary entries are duplicate');
  }
  return Object.freeze(entries);
}

async function captureRfc64LegacySwmBoundaryV1(
  store: TripleStore,
  signal?: AbortSignal,
): Promise<Readonly<Rfc64LegacySwmBoundaryCaptureV1>> {
  // Derive the head-side UAL from the selective operation binding before
  // reading suffix-bearing heads. BIND is an explicit SPARQL algebra boundary,
  // unlike textual ordering inside one basic graph pattern, so the store never
  // needs to begin with the broad legacy-head scan that blocked startup. Keep
  // the head subject variable so corrupt subject/UAL identities remain visible
  // to the fail-closed validation below.
  // DISTINCT runs after the exact head/operation share-ID correlation: repeated
  // history collapses and the limits count only fully qualified legacy heads.
  // Reject named-subgraph metadata inside the store: URI-only parsing is
  // ambiguous because a valid Context Graph ID may itself contain slashes.
  const result = await store.query(
    `SELECT DISTINCT ?metaGraph ?head ?ual ?contextGraphId WHERE { ` +
    `GRAPH ?metaGraph { ` +
    `?operation <${RDF_TYPE}> <${WORKSPACE_OPERATION}> ; ` +
    `<${KA_UAL}> ?operationUal ; <${SHARE_OPERATION_ID}> ?shareId ; ` +
    `<${CONTEXT_GRAPH_ID}> ?contextGraphId . ` +
    `} FILTER(STR(?metaGraph) = CONCAT(` +
    `${JSON.stringify(CONTEXT_GRAPH_PREFIX)}, STR(?contextGraphId), ` +
    `${JSON.stringify(SWM_META_SUFFIX)})) ` +
    `BIND(?operationUal AS ?ual) ` +
    `GRAPH ?metaGraph { ` +
    `?head <${KA_UAL}> ?ual ; <${SHARE_OPERATION_ID}> ?shareId . ` +
    `} FILTER(STRENDS(STR(?head), ${JSON.stringify(SWM_HEAD_SUFFIX)})) ` +
    `} LIMIT ${RFC64_LEGACY_SWM_HEAD_LIMIT_V1 + 1}`,
    {
      source: 'agent.rfc64.legacySwmBoundary.readHeads',
      priority: 'background',
      ...(signal === undefined ? {} : { signal }),
    },
  );
  if (result.type !== 'bindings') {
    throw new Error('RFC-64 legacy SWM boundary query did not return bindings');
  }
  if (result.bindings.length > RFC64_LEGACY_SWM_HEAD_LIMIT_V1) {
    throw new Error(
      `RFC-64 legacy SWM boundary exceeds head limit ` +
      `${RFC64_LEGACY_SWM_HEAD_LIMIT_V1}`,
    );
  }

  const rootMetaGraphs = new Set<string>();
  const entries = new Map<string, Rfc64LegacySwmBoundaryEntryV1>();
  for (const row of result.bindings) {
    const metaGraph = row['metaGraph'];
    const head = row['head'];
    const rawUal = row['ual'];
    const rawContextGraphId = row['contextGraphId'];
    if (
      metaGraph === undefined
      || head === undefined
      || rawUal === undefined
      || rawContextGraphId === undefined
    ) {
      throw new Error(
        'RFC-64 legacy SWM boundary returned an incomplete head',
      );
    }
    const contextGraphId = decodeRfc64BindingValueV1(rawContextGraphId);
    assertContextGraphIdV1(
      contextGraphId,
      'RFC-64 legacy SWM boundary contextGraphId',
    );
    if (metaGraph !== contextGraphWorkspaceMetaGraphUri(contextGraphId)) {
      continue;
    }
    rootMetaGraphs.add(metaGraph);
    if (rootMetaGraphs.size > RFC64_LEGACY_SWM_META_GRAPH_LIMIT_V1) {
      throw new Error(
        `RFC-64 legacy SWM boundary exceeds metadata graph limit ` +
        `${RFC64_LEGACY_SWM_META_GRAPH_LIMIT_V1}`,
      );
    }
    const kaUal = assertCanonicalDeterministicUalV1(rawUal).ual;
    if (head !== `${kaUal}${SWM_HEAD_SUFFIX}`) {
      throw new Error(`RFC-64 legacy SWM head identity differs for ${kaUal}`);
    }
    entries.set(`${contextGraphId}\u0000${kaUal}`, Object.freeze({
      contextGraphId,
      kaUal,
    }));
  }
  return Object.freeze({
    version: 1,
    entries: Object.freeze([...entries.values()].sort(compareEntries)),
  });
}

function rfc64LateLegacySwmBoundaryMarkerQuadV1(
  entry: Readonly<Rfc64LateLegacySwmBoundaryEntryV1>,
): Quad {
  const encoded = encodeRfc64LateLegacySwmBoundaryEntryV1(entry);
  const digest = createHash('sha256').update(encoded).digest('hex');
  return Object.freeze({
    graph: RFC64_LEGACY_SWM_LATE_MARKER_GRAPH_V1,
    subject: `${RFC64_LEGACY_SWM_LATE_MARKER_SUBJECT_PREFIX_V1}${digest}`,
    predicate: RFC64_LEGACY_SWM_LATE_MARKER_PREDICATE_V1,
    object: JSON.stringify(encoded),
  });
}

function rfc64LegacySwmRepublishedPathV1(
  entry: Readonly<Rfc64LegacySwmBoundaryEntryV1>,
): string {
  const digest = createHash('sha256')
    .update(entry.contextGraphId)
    .update('\u0000')
    .update(entry.kaUal)
    .digest('hex');
  return `${RFC64_LEGACY_SWM_REPUBLISHED_PREFIX_V1}/${digest}.json`;
}

function rfc64LegacySwmGraphV1(
  contextGraphId: ContextGraphIdV1,
  identity: ReturnType<typeof assertCanonicalDeterministicUalV1>,
): string {
  return `${contextGraphWorkspaceGraphUri(contextGraphId)}`
    + `/${identity.agentAddress}/${identity.kaNumber}`;
}

function addRfc64OutstandingLegacySwmBoundaryEntryV1(
  byContextGraph: Rfc64LegacySwmBoundaryStateV1['entriesByContextGraph'],
  tracked: Rfc64OutstandingLegacySwmBoundaryEntryV1,
): void {
  const byUal = byContextGraph.get(tracked.entry.contextGraphId) ?? new Map();
  const entries = byUal.get(tracked.entry.kaUal) ?? [];
  entries.push(tracked);
  byUal.set(tracked.entry.kaUal, entries);
  byContextGraph.set(tracked.entry.contextGraphId, byUal);
}

function removeRfc64OutstandingLegacySwmBoundaryEntryV1(
  state: Rfc64LegacySwmBoundaryStateV1,
  contextGraphId: string,
  kaUal: string,
  markerSubject: string,
): void {
  const byUal = state.entriesByContextGraph.get(contextGraphId);
  const entries = byUal?.get(kaUal);
  if (byUal === undefined || entries === undefined) return;
  const retained = entries.filter(
    (candidate) => candidate.lateMarker?.subject !== markerSubject,
  );
  if (retained.length === entries.length) return;
  state.entryCount -= entries.length - retained.length;
  if (retained.length < entries.length) state.revisions.set(contextGraphId, ++state.revisionSequence);
  if (retained.length === 0) byUal.delete(kaUal);
  else byUal.set(kaUal, retained);
  if (byUal.size === 0) { state.entriesByContextGraph.delete(contextGraphId); state.revisions.delete(contextGraphId); }
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length
    && left.every((value, index) => value === right[index]);
}
