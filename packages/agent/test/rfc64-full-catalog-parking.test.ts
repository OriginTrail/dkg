import { admittedPlacement } from './support/admitted-placement.js';
import { pinnedPrivatePlacementAuthorityV1, pinnedPrivatePlacementDecisionV1 } from './support/finalized-placement-decision-fixture.js';
/**
 * GH#3134 — what the catalog supervisor does about an author catalog at its row cap, through the
 * real supervisor owner over a model of the catalogs.
 *
 * The at-cap state is built at the real cap without one placement: a modelled catalog is the set
 * of assets it holds, filled with 1,024 synthetic UALs, and its applied-head row reports that
 * count. A placement of an asset it holds commits a new head; a placement of any other asset is
 * refused with the typed error the real upsert raises, carrying what the catalog holds.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_AUTHOR_CATALOG_BUCKET_ROWS_V1,
  computeAuthorCatalogScopeDigestV1,
  createOperationContext,
  type AuthorCatalogScopeV1,
  type ContextGraphIdV1,
  type EvmAddressV1,
} from '@origintrail-official/dkg-core';

import { Rfc64SwmCatalogProjectionOwnerV1 } from '../src/dkg-agent-rfc64-swm-catalog-projection-supervisor.js';
import { AuthorCatalogFullErrorV1 } from '../src/internal/author-catalog-capacity.js';
import {
  FULL_CATALOG_HELP_V1,
  FULL_CATALOG_NAMED_SCOPES_SWEEP_V1,
  FULL_CATALOG_RECHECK_INTERVAL_MS_V1,
  FullCatalogParkingV1,
  MAX_FULL_CATALOG_DETAILED_SCOPES_V1,
} from '../src/internal/full-catalog-parking.js';
import type { CatalogRepairRevisionHintV1 } from '../src/rfc64/catalog-repair-retry-v1.js';
import { Rfc64SwmInventoryCatalogReconcilerErrorV1 } from '../src/rfc64/swm-inventory-catalog-reconciler-v1.js';
import type { Rfc64FinalizedPrivatePlacementRepairV1 } from '../src/rfc64/finalized-private-placement-repair-store-v1.js';

const CAP = MAX_AUTHOR_CATALOG_BUCKET_ROWS_V1;
const HOUR = FULL_CATALOG_RECHECK_INTERVAL_MS_V1;
const FULL_GRAPH = 'full-catalog' as ContextGraphIdV1;
const OTHER_GRAPH = 'other-catalog' as ContextGraphIdV1;
const AUTHOR = `0x${'11'.repeat(20)}` as EvmAddressV1;
const ctx = createOperationContext('system');
const owners: Rfc64SwmCatalogProjectionOwnerV1[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
});
afterEach(async () => {
  await Promise.all(owners.splice(0).map((owner) => owner.close()));
  vi.useRealTimers();
});

type Marker = Rfc64FinalizedPrivatePlacementRepairV1;

function marker(contextGraphId: ContextGraphIdV1, kaNumber: number, assertionVersion = '1'): Marker {
  return {
    version: 1, contextGraphId, authorAddress: AUTHOR,
    inventoryScope: {
      networkId: 'otp:20430', contextGraphId, governanceChainId: null,
      governanceContractAddress: null, ownershipTransitionDigest: null,
      authorAddress: AUTHOR, subGraphName: null, era: '1',
    },
    assertionCoordinate: `asset-${kaNumber}`, assertionVersion,
    kaUal: ual(kaNumber), sealDigest: `0x${kaNumber.toString(16).padStart(64, '0')}`,
  } as Marker;
}

function ual(kaNumber: number): string {
  return `did:dkg:otp:20430/${AUTHOR}/${kaNumber}`;
}

/** The rows of a catalog at its cap: assets 1..CAP. */
function fullRows(): { seal: { kaUal: string } }[] {
  return Array.from({ length: CAP }, (_value, index) => ({ seal: { kaUal: ual(index + 1) } }));
}

function scopeDigest(repair: Marker): string {
  return computeAuthorCatalogScopeDigestV1({ ...repair.inventoryScope, bucketCount: '1' } as AuthorCatalogScopeV1);
}

/** The catalogs and durable markers of one node. They outlive a supervisor, as a restart needs. */
function node() {
  const catalogs = new Map<string, { version: number; held: Set<string> }>();
  const state = { markers: [] as Marker[], failing: new Set<string>(), attempts: [] as string[] };
  const catalogOf = (repair: Marker) => {
    const digest = scopeDigest(repair);
    let catalog = catalogs.get(digest);
    if (catalog === undefined) {
      catalog = { version: 0, held: new Set() };
      catalogs.set(digest, catalog);
    }
    return catalog;
  };
  return {
    state,
    /** Fill `repair`'s catalog to the cap with assets 1..CAP. */
    fill(repair: Marker) {
      const catalog = catalogOf(repair);
      for (let kaNumber = 1; kaNumber <= CAP; kaNumber++) catalog.held.add(ual(kaNumber));
      catalog.version += 1;
    },
    /** Remove one row, as a removal by the exact-set path would, and commit the new head. */
    free(repair: Marker, kaNumber: number) {
      const catalog = catalogOf(repair);
      expect(catalog.held.delete(ual(kaNumber))).toBe(true);
      catalog.version += 1;
    },
    /** Swap rows at the same count, as an exact-set change does, and commit the new head. */
    swap(repair: Marker, removed: readonly number[], added: readonly string[]) {
      const catalog = catalogOf(repair);
      for (const kaNumber of removed) expect(catalog.held.delete(ual(kaNumber))).toBe(true);
      for (const kaUal of added) catalog.held.add(kaUal);
      catalog.version += 1;
    },
    rows: (repair: Marker) => catalogOf(repair).held.size,
    readAppliedCatalogHead: vi.fn((digest: string) => {
      const catalog = catalogs.get(digest);
      return catalog === undefined || catalog.version === 0 ? null : {
        currentCatalogHeadDigest: `head-${catalog.version}`,
        inventoryRowCount: String(catalog.held.size),
      };
    }),
    /** The repair body: the coverage check, then the upsert's rule for a new or a held asset. */
    place: vi.fn(async (repair: Readonly<Marker>): Promise<void> => {
      state.attempts.push(repair.kaUal);
      if (state.failing.has(repair.kaUal)) throw new Error('another failure');
      const catalog = catalogOf(repair);
      if (!catalog.held.has(repair.kaUal)) {
        if (catalog.held.size >= CAP) {
          throw new AuthorCatalogFullErrorV1([...catalog.held].map((kaUal) => ({ seal: { kaUal } })), 1);
        }
        catalog.held.add(repair.kaUal);
      }
      catalog.version += 1;
      state.markers = state.markers.filter((candidate) => candidate.kaUal !== repair.kaUal
        || candidate.contextGraphId !== repair.contextGraphId);
    }),
  };
}

function supervisor(model: ReturnType<typeof node>, options: { readHead?: boolean } = {}) {
  let revision: CatalogRepairRevisionHintV1 = { scopeIdentity: 'scope', headRevision: 'inventory-1' };
  let laneActive = true;
  let laneUnavailable: Error | undefined;
  const warn = vi.fn();
  const servesGraph = vi.fn(() => true);
  const reconcile = vi.fn(async (): Promise<null> => null);
  const resolvePlacement = vi.fn((contextGraphId: string) => pinnedPrivatePlacementAuthorityV1(model.state.markers.find(row => row.contextGraphId === contextGraphId)!, laneActive, laneUnavailable));
  const owner = new Rfc64SwmCatalogProjectionOwnerV1({
    resolvePartition: () => ({ retryIntervalMs: 5_000, track2Policies: [], track2Targets: [], recoveryProviderPeerIds: [] }) as never,
    listDurableInventoryScopes: () => [],
    listLocalAuthorAddresses: () => [AUTHOR],
    acceptsPublicRootLane: servesGraph,
    readFinalizedPlacementAuthority: resolvePlacement,
    readRepairObservation: () => ({ kind: 'active', revision }),
    readPrivateFailure: () => null,
    writePrivateFailures: () => {},
    listFinalizedPrivateRepairs: () => model.state.markers,
    listFinalizedPrivateRepairsAsync: async () => model.state.markers,
    repairFinalizedPrivatePlacement: admittedPlacement(model.place),
    reconcile,
    ...(options.readHead === false ? {} : { readAppliedCatalogHead: model.readAppliedCatalogHead as never }),
    warn,
  });
  owners.push(owner);
  const lines = (event: string) => warn.mock.calls
    .map(([, message]) => JSON.parse(String(message)) as Record<string, unknown>)
    .filter((line) => line.event === event);
  return {
    owner, warn, reconcile, resolvePlacement, servesGraph, lines,
    capacity: () => owner.status()?.authorCatalogCapacity,
    /** One supervisor pass now, as a start or a new marker asks for. */
    pass: async () => { owner.start(ctx); await owner.whenIdle(); },
    advance: async (ms: number) => { await vi.advanceTimersByTimeAsync(ms); await owner.whenIdle(); },
    shareTimeRequest: () => owner.request({ contextGraphId: FULL_GRAPH, authorAddress: AUTHOR, ctx }),
    setInventoryHead: (head: string) => { revision = { scopeIdentity: 'scope', headRevision: head }; },
    setLaneActive: (active: boolean) => { laneActive = active; },
    setLaneUnavailable: (error: Error | undefined) => { laneUnavailable = error; },
  };
}

const NEW_A = marker(FULL_GRAPH, CAP + 1);
const NEW_B = marker(FULL_GRAPH, CAP + 2);
const NEW_C = marker(FULL_GRAPH, CAP + 3);

describe('finalized-private placements of a full author catalog', () => {
  it('shares the reconciled placement decision with capacity parking', async () => {
    const model = node(); model.fill(NEW_A); model.state.markers = [NEW_A, NEW_B];
    const s = supervisor(model);
    await s.pass();
    expect(model.state.attempts).toEqual([NEW_A.kaUal]);
    // GH#3134: one authority read a graph between two awaits of the pass. The first repair's,
    // the one after its placement refuses capacity, and the second repair's after that attempt.
    expect(s.resolvePlacement).toHaveBeenCalledTimes(3);
    s.resolvePlacement.mockClear();
    await s.pass();
    // A pass that attempts nothing reads the authority of the graph once for both repairs.
    expect(s.resolvePlacement).toHaveBeenCalledTimes(1);
    expect(model.state.attempts).toEqual([NEW_A.kaUal]);
    expect(s.capacity()).toEqual({ parkedPlacements: 2, scopesAtCap: 1 });
  });

  it('parks a refused placement: no further attempt for hours, but one a scope at the safety-net interval', async () => {
    const model = node();
    model.fill(NEW_A);
    const failingElsewhere = marker(OTHER_GRAPH, 7);
    const placedElsewhere = marker(OTHER_GRAPH, 8);
    model.state.failing.add(failingElsewhere.kaUal);
    model.state.markers = [NEW_A, failingElsewhere, NEW_B, placedElsewhere];
    const s = supervisor(model);

    await s.pass();

    // One real attempt for the full scope; its second marker is parked on what that attempt
    // found. The other scope's markers are attempted in turn within the same pass.
    expect(model.state.attempts).toEqual([NEW_A.kaUal, failingElsewhere.kaUal, placedElsewhere.kaUal]);
    expect(model.state.markers).toEqual([NEW_A, failingElsewhere, NEW_B]);
    expect(s.capacity()).toEqual({ parkedPlacements: 2, scopesAtCap: 1 });

    const fullScopeAttempts = () => model.state.attempts
      .filter((kaUal) => kaUal === NEW_A.kaUal || kaUal === NEW_B.kaUal);
    const headReadsBefore = model.readAppliedCatalogHead.mock.calls.length;
    await s.advance(HOUR - 5_000);
    // The unrelated unknown failure stays retryable under the bounded private backoff.
    // Hundreds of supervisor passes must not produce hundreds of failed placements.
    const unrelatedAttempts = model.state.attempts.filter((kaUal) => kaUal === failingElsewhere.kaUal).length;
    expect(unrelatedAttempts).toBeGreaterThan(1);
    expect(unrelatedAttempts).toBeLessThanOrEqual(12);
    // ... and the two parked markers cost each of the 719 passes one applied-head row read for
    // their scope, and nothing else.
    expect(fullScopeAttempts()).toEqual([NEW_A.kaUal]);
    expect(model.readAppliedCatalogHead.mock.calls.length).toBe(headReadsBefore + 719);

    await s.advance(5_000);
    // The safety net: one attempt for the scope, by one marker; the other stays parked.
    expect(fullScopeAttempts()).toEqual([NEW_A.kaUal, NEW_A.kaUal]);
    await s.advance(HOUR - 5_000);
    expect(fullScopeAttempts()).toHaveLength(2);
    await s.advance(5_000);
    expect(fullScopeAttempts()).toEqual([NEW_A.kaUal, NEW_A.kaUal, NEW_B.kaUal]);
    expect(model.state.markers).toContain(NEW_A);
    expect(model.state.markers).toContain(NEW_B);
    expect(s.capacity()).toEqual({ parkedPlacements: 2, scopesAtCap: 1 });
  });

  it('gives the safety-net attempt to the next parked placement each interval, in turn', async () => {
    const model = node();
    model.fill(NEW_A);
    model.state.markers = [NEW_A, NEW_B, NEW_C];
    const s = supervisor(model);
    await s.pass();
    expect(model.state.attempts).toEqual([NEW_A.kaUal]);

    // The marker parked longest gets it, and goes to the back when it is parked again.
    for (const expected of [NEW_A, NEW_B, NEW_C, NEW_A, NEW_B]) {
      model.state.attempts.length = 0;
      await s.advance(HOUR);
      expect(model.state.attempts).toEqual([expected.kaUal]);
    }
    expect(s.capacity()).toEqual({ parkedPlacements: 3, scopesAtCap: 1 });
  });

  it('keeps every full scope parked when there are more of them than lists of held assets are kept', async () => {
    const model = node();
    // More than either bound: the lists of held assets kept, and the sweep of log times.
    const scopes = FULL_CATALOG_NAMED_SCOPES_SWEEP_V1 + 14;
    expect(scopes).toBeGreaterThan(MAX_FULL_CATALOG_DETAILED_SCOPES_V1);
    const graph = (index: number) => `full-catalog-${index}` as ContextGraphIdV1;
    const first = Array.from({ length: scopes }, (_value, index) => marker(graph(index), CAP + 1));
    for (const refused of first) model.fill(refused);
    model.state.markers = [...first];
    const s = supervisor(model);

    await s.pass();
    expect(model.state.attempts).toHaveLength(scopes);
    expect(s.capacity()).toEqual({ parkedPlacements: scopes, scopesAtCap: scopes });
    expect(s.lines('catalog_full')).toHaveLength(scopes);

    // Pass after pass, nothing is attempted and no scope is named again: none lost what keeps
    // its marker parked, or the time it was last named.
    model.state.attempts.length = 0;
    await s.advance(10 * 60_000);
    expect(model.state.attempts).toEqual([]);
    expect(s.capacity()).toEqual({ parkedPlacements: scopes, scopesAtCap: scopes });
    expect(s.lines('catalog_full')).toHaveLength(scopes);

    // The earliest scopes no longer have the list of what their catalog holds: a new marker of
    // one gets an attempt of its own. The latest still has it: its new marker is parked on it.
    const inEarliest = marker(graph(0), CAP + 2);
    const inLatest = marker(graph(scopes - 1), CAP + 2);
    model.state.markers = [...model.state.markers, inEarliest, inLatest];
    await s.pass();
    expect(model.state.attempts).toEqual([inEarliest.kaUal]);
    expect(s.capacity()).toEqual({ parkedPlacements: scopes + 2, scopesAtCap: scopes });
    // A newer version of a held asset is still placed in a scope whose list was dropped: it is
    // not parked, and the upsert decides.
    const newerVersion = marker(graph(1), 5, '2');
    model.state.attempts.length = 0;
    model.state.markers = [...model.state.markers, newerVersion];
    await s.pass();
    expect(model.state.attempts).toEqual([newerVersion.kaUal]);
    expect(model.state.markers).not.toContain(newerVersion);
  });

  it('does not let a later refusal of a scope postpone its hourly attempt', async () => {
    const model = node();
    // One more full scope than lists of held assets are kept: the first scope's list is the one
    // that goes, so a new marker of that scope gets an attempt of its own.
    const scopes = MAX_FULL_CATALOG_DETAILED_SCOPES_V1 + 1;
    const graph = (index: number) => `full-catalog-${index}` as ContextGraphIdV1;
    const parked = Array.from({ length: scopes }, (_value, index) => marker(graph(index), CAP + 1, '2'));
    for (const refused of parked) model.fill(refused);
    model.state.markers = [...parked];
    const s = supervisor(model);
    await s.pass();
    expect(model.state.attempts).toHaveLength(scopes);

    // The first scope's parked asset gets a row at the same count. Half an hour later a new asset
    // arrives in every scope. Each is refused on an attempt of its own, and the last of those
    // refusals drops the first scope's fresh list again before its parked marker is next decided.
    model.swap(parked[0]!, [1], [parked[0]!.kaUal]);
    await s.advance(30 * 60_000);
    model.state.attempts.length = 0;
    model.state.markers = [...model.state.markers, ...parked.map((_marker, index) => marker(graph(index), CAP + 2))];
    await s.pass();
    expect(model.state.attempts).toHaveLength(scopes);
    expect(model.state.markers).toContain(parked[0]);

    // Those refusals moved no scope's hour. The first scope's attempt comes when it was due,
    // goes to the marker parked longest, and places it.
    model.state.attempts.length = 0;
    await s.advance(30 * 60_000 - 5_000);
    expect(model.state.attempts).toEqual([]);
    await s.advance(5_000);
    expect(model.state.attempts).toContain(parked[0]!.kaUal);
    expect(model.state.markers).not.toContain(parked[0]);
  });

  it('attempts what was parked first when a row frees, whatever was refused after it', async () => {
    const model = node();
    const scopes = MAX_FULL_CATALOG_DETAILED_SCOPES_V1 + 1;
    const graph = (index: number) => `full-catalog-${index}` as ContextGraphIdV1;
    const parked = Array.from({ length: scopes }, (_value, index) => marker(graph(index), CAP + 1));
    for (const refused of parked) model.fill(refused);
    model.state.markers = [...parked];
    const s = supervisor(model);
    await s.pass();
    // Later arrivals in every scope, each refused on an attempt of its own where the list was
    // dropped, the first scope's among them.
    await s.advance(30 * 60_000);
    const later = parked.map((_marker, index) => marker(graph(index), CAP + 2));
    model.state.markers = [...model.state.markers, ...later];
    await s.pass();
    expect(s.capacity()).toEqual({ parkedPlacements: 2 * scopes, scopesAtCap: scopes });

    // A row frees in the first scope. The next pass attempts that scope's placements in the
    // order the queue lists them: the one parked first takes the row, the later one is refused
    // again and parked, and no other scope is touched.
    model.free(parked[0]!, 9);
    model.state.attempts.length = 0;
    await s.advance(5_000);
    expect(model.state.attempts).toEqual([parked[0]!.kaUal, later[0]!.kaUal]);
    expect(model.state.markers).not.toContain(parked[0]);
    expect(model.state.markers).toContain(later[0]);
    expect(s.capacity()).toEqual({ parkedPlacements: 2 * scopes - 1, scopesAtCap: scopes });
  });

  it('does not let a placement that keeps failing for another reason hold the safety net', async () => {
    const model = node();
    model.fill(NEW_A);
    model.state.markers = [NEW_A, NEW_B];
    const s = supervisor(model);
    await s.pass();
    expect(model.state.attempts).toEqual([NEW_A.kaUal]);

    // From now on the first marker fails before the catalog is asked, as an unresolvable asset does.
    model.state.failing.add(NEW_A.kaUal);
    model.state.attempts.length = 0;
    await s.advance(HOUR);
    expect(model.state.attempts).toEqual([NEW_A.kaUal]);
    expect(s.lines('catalog_private_repair_failed')).toHaveLength(1);
    // It is parked again on what the catalog was last found to hold, not retried on the timer ...
    await s.advance(HOUR - 5_000);
    expect(model.state.attempts).toEqual([NEW_A.kaUal]);
    // ... and the next interval's attempt goes to the other marker, whose refusal is a fresh read.
    await s.advance(5_000);
    expect(model.state.attempts).toEqual([NEW_A.kaUal, NEW_B.kaUal]);
    expect(s.capacity()).toEqual({ parkedPlacements: 2, scopesAtCap: 1 });
  });

  it('names the graph and author once when the scope first refuses, then at most once an hour', async () => {
    const model = node();
    model.fill(NEW_A);
    model.state.markers = [NEW_A, NEW_B];
    const s = supervisor(model);

    await s.pass();
    expect(s.lines('catalog_full')).toEqual([{
      event: 'catalog_full',
      contextGraphId: FULL_GRAPH,
      authorAddress: AUTHOR,
      refused: 'placement',
      rows: CAP,
      rowCap: CAP,
      parkedPlacements: 2,
      help: FULL_CATALOG_HELP_V1,
    }]);
    // The refusal is not also written as an ordinary repair failure.
    expect(s.lines('catalog_private_repair_failed')).toEqual([]);

    await s.advance(HOUR - 5_000);
    expect(s.lines('catalog_full')).toHaveLength(1);
    model.state.markers = [...model.state.markers, NEW_C];
    await s.advance(5_000);
    expect(s.lines('catalog_full')).toHaveLength(2);
    expect(s.lines('catalog_full')[1]).toMatchObject({ parkedPlacements: 3 });
    await s.advance(HOUR - 5_000);
    expect(s.lines('catalog_full')).toHaveLength(2);
  });

  it('still places a newer version of an asset the full catalog holds', async () => {
    const model = node();
    model.fill(NEW_A);
    model.state.markers = [NEW_A, NEW_B];
    const s = supervisor(model);
    await s.pass();
    expect(model.state.attempts).toEqual([NEW_A.kaUal]);

    const newerVersion = marker(FULL_GRAPH, 5, '2');
    model.state.markers = [...model.state.markers, newerVersion];
    await s.pass();

    expect(model.state.attempts).toEqual([NEW_A.kaUal, newerVersion.kaUal]);
    expect(model.state.markers).toEqual([NEW_A, NEW_B]);
    expect(model.rows(NEW_A)).toBe(CAP);

    // The replacement committed a new head with the same rows. That frees nothing, so nothing
    // parked is attempted on account of it: every update of a held asset would otherwise cost
    // its catalog one refused attempt.
    await s.advance(10 * 60_000);
    expect(model.state.attempts).toHaveLength(2);
    expect(s.capacity()).toEqual({ parkedPlacements: 2, scopesAtCap: 1 });

    // Nor are new markers that arrive after it: a replacement leaves what the catalog holds as
    // the refusal found it, so they are parked on that without an attempt.
    model.state.markers = [...model.state.markers, marker(FULL_GRAPH, CAP + 4), marker(FULL_GRAPH, CAP + 5)];
    await s.pass();
    expect(model.state.attempts).toHaveLength(2);
    expect(s.capacity()).toEqual({ parkedPlacements: 4, scopesAtCap: 1 });
  });

  it('places parked placements whose assets got rows at the same count from the safety-net attempt on, a pass apart', async () => {
    const model = node();
    model.fill(NEW_A);
    // Three markers for assets the catalog does not hold. The first two are later versions of
    // assets whose earlier version is about to get a row.
    const laterVersionA = marker(FULL_GRAPH, CAP + 1, '2');
    const laterVersionB = marker(FULL_GRAPH, CAP + 2, '2');
    model.state.markers = [laterVersionA, laterVersionB, NEW_C];
    const s = supervisor(model);
    await s.pass();
    expect(model.state.attempts).toEqual([laterVersionA.kaUal]);
    expect(s.capacity()).toEqual({ parkedPlacements: 3, scopesAtCap: 1 });

    // An exact-set change removes two rows and adds those two assets: the same count, another head.
    model.swap(NEW_A, [1, 2], [laterVersionA.kaUal, laterVersionB.kaUal]);
    expect(model.rows(NEW_A)).toBe(CAP);
    model.state.attempts.length = 0;
    // The applied-head row shows no free row, and that row is all that is read for what is parked.
    expect(s.capacity()).toEqual({ parkedPlacements: 3, scopesAtCap: 1 });

    // No row is free, so the scope waits for its hour.
    await s.advance(HOUR - 5_000);
    expect(model.state.attempts).toEqual([]);
    // The safety-net attempt places its marker: the catalog held a row the refusal did not
    // name. The next parked marker does not wait an hour of its own. It follows in the next
    // pass, and so on for as long as an attempt places its marker.
    await s.advance(5_000);
    expect(model.state.attempts).toEqual([laterVersionA.kaUal]);
    expect(model.state.markers).toEqual([laterVersionB, NEW_C]);
    await s.advance(5_000);
    expect(model.state.attempts).toEqual([laterVersionA.kaUal, laterVersionB.kaUal]);
    expect(model.state.markers).toEqual([NEW_C]);
    // The third asset still has no row: it is refused at the new head, and parked on that.
    await s.advance(5_000);
    expect(model.state.attempts).toEqual([laterVersionA.kaUal, laterVersionB.kaUal, NEW_C.kaUal]);
    await s.advance(HOUR - 5_000);
    expect(model.state.attempts).toHaveLength(3);
    expect(model.state.markers).toEqual([NEW_C]);
    expect(s.capacity()).toEqual({ parkedPlacements: 1, scopesAtCap: 1 });
  });

  it('attempts a marker for an asset that lost its row once, and parks it on that refusal', async () => {
    const model = node();
    model.fill(NEW_A);
    model.state.markers = [NEW_A];
    const s = supervisor(model);
    await s.pass();
    // Asset 5 leaves the catalog and another asset takes its row: the same count.
    model.swap(NEW_A, [5], [ual(CAP + 9)]);
    const newerVersionOfRemoved = marker(FULL_GRAPH, 5, '2');
    model.state.markers = [...model.state.markers, newerVersionOfRemoved];
    model.state.attempts.length = 0;

    // The list of the last refusal still names it, so it is attempted as a replacement. The
    // catalog has no row for it now: that refusal brings the list as it is, and it is parked.
    await s.pass();
    expect(model.state.attempts).toEqual([newerVersionOfRemoved.kaUal]);
    expect(s.capacity()).toEqual({ parkedPlacements: 2, scopesAtCap: 1 });
    await s.advance(10 * 60_000);
    expect(model.state.attempts).toHaveLength(1);
  });

  it('attempts parked placements again once the applied head shows a free row', async () => {
    const model = node();
    model.fill(NEW_A);
    model.state.markers = [NEW_A, NEW_B, NEW_C];
    const s = supervisor(model);
    await s.pass();
    expect(model.state.attempts).toEqual([NEW_A.kaUal]);

    model.free(NEW_A, 9);
    expect(s.capacity()).toEqual({ parkedPlacements: 0, scopesAtCap: 0 });
    await s.advance(5_000);

    // The first parked placement takes the free row; the second is refused afresh, and the third
    // is parked on that refusal without an attempt.
    expect(model.state.attempts).toEqual([NEW_A.kaUal, NEW_A.kaUal, NEW_B.kaUal]);
    expect(model.state.markers).toEqual([NEW_B, NEW_C]);
    expect(model.rows(NEW_A)).toBe(CAP);
    expect(s.capacity()).toEqual({ parkedPlacements: 2, scopesAtCap: 1 });
    await s.advance(60_000);
    expect(model.state.attempts).toHaveLength(3);
  });

  it('keeps placements parked across a restart: one attempt a full catalog, not one a marker', async () => {
    const model = node();
    model.fill(NEW_A);
    model.state.markers = [NEW_A, NEW_B, NEW_C];
    const before = supervisor(model);
    await before.pass();
    expect(before.capacity()).toEqual({ parkedPlacements: 3, scopesAtCap: 1 });
    await before.owner.close();
    model.state.attempts.length = 0;

    const after = supervisor(model);
    await after.pass();

    expect(model.state.attempts).toEqual([NEW_A.kaUal]);
    expect(model.state.markers).toEqual([NEW_A, NEW_B, NEW_C]);
    expect(after.capacity()).toEqual({ parkedPlacements: 3, scopesAtCap: 1 });
    expect(after.lines('catalog_full')).toEqual([expect.objectContaining({ parkedPlacements: 3 })]);
    await after.advance(HOUR - 5_000);
    expect(model.state.attempts).toEqual([NEW_A.kaUal]);
  });

  it('does not follow a safety-net attempt that failed for another reason with a second one', async () => {
    const model = node();
    model.fill(NEW_A);
    model.state.markers = [NEW_A, NEW_B, NEW_C];
    const s = supervisor(model);
    await s.pass();
    // Rows are swapped at the same count, and the marker parked longest then fails before the
    // catalog is asked: nothing says what the catalog holds now.
    model.swap(NEW_A, [1], [NEW_B.kaUal]);
    model.state.failing.add(NEW_A.kaUal);
    model.state.attempts.length = 0;

    await s.advance(HOUR);
    expect(model.state.attempts).toEqual([NEW_A.kaUal]);
    expect(s.lines('catalog_private_repair_failed')).toHaveLength(1);
    // That marker stays parked instead of going to the failure timer, and the scope keeps its
    // hour: only an attempt that places its marker is followed at once.
    await s.advance(HOUR - 5_000);
    expect(model.state.attempts).toEqual([NEW_A.kaUal]);
    expect(s.capacity()).toEqual({ parkedPlacements: 3, scopesAtCap: 1 });
    // The next hour's attempt goes to the next marker. It is placed, and the one after it
    // follows in the next pass: refused, with a fresh read of what the catalog holds.
    await s.advance(5_000);
    expect(model.state.attempts).toEqual([NEW_A.kaUal, NEW_B.kaUal]);
    expect(model.state.markers).toEqual([NEW_A, NEW_C]);
    await s.advance(5_000);
    expect(model.state.attempts).toEqual([NEW_A.kaUal, NEW_B.kaUal, NEW_C.kaUal]);
    expect(s.capacity()).toEqual({ parkedPlacements: 2, scopesAtCap: 1 });
  });

  it.each(['inactive', 'unavailable'] as const)('does no catalog work for the V1 safety-net attempt while the lane is %s', async (state) => {
    const model = node();
    model.fill(NEW_A);
    model.state.markers = [NEW_A, NEW_B];
    const s = supervisor(model);
    await s.pass();
    expect(model.place).toHaveBeenCalledTimes(1);

    // The lane goes inactive, as it does under the kill switch or a policy change. What is
    // parked stays parked, and the hourly attempt stops at the lane check every attempt makes.
    if (state === 'inactive') s.setLaneActive(false);
    else s.setLaneUnavailable(new Error('authority temporarily unavailable'));
    await s.advance(HOUR);
    expect(model.place).toHaveBeenCalledTimes(1);
    expect(s.lines('catalog_private_repair_failed')).toHaveLength(1);
    if (state === 'inactive') expect(s.lines('catalog_private_repair_failed')[0]).toMatchObject({ diagnostic: { kind: 'lane_inactive' } });
    // That marker is parked again, not retried on the failure timer: no further attempt at all.
    await s.advance(HOUR - 5_000);
    expect(model.place).toHaveBeenCalledTimes(1);
    expect(s.lines('catalog_private_repair_failed')).toHaveLength(1);
    expect(model.state.markers).toEqual([NEW_A, NEW_B]);

    s.setLaneActive(true);
    s.setLaneUnavailable(undefined);
    await s.advance(5_000);
    expect(model.state.attempts).toEqual([NEW_A.kaUal, NEW_B.kaUal]);
    expect(s.capacity()).toEqual({ parkedPlacements: 2, scopesAtCap: 1 });
  });

  it('releases a request for a parked placement without an attempt', async () => {
    const model = node();
    model.fill(NEW_A);
    model.state.markers = [NEW_A, NEW_B];
    const s = supervisor(model);
    await s.pass();

    const request = s.owner.requestFinalizedPrivate({ repair: NEW_B, ctx });
    expect(request.accepted).toBe(true);
    await request.whenAttempted;
    await s.owner.whenIdle();

    expect(model.state.attempts).toEqual([NEW_A.kaUal]);
    expect(s.owner.status()?.finalizedPrivatePlacement).toMatchObject({ waiters: 0 });
  });

  it('without an applied-head reader parks only on a refusal of its own and frees by the interval', async () => {
    const model = node();
    model.fill(NEW_A);
    model.state.markers = [NEW_A, NEW_B];
    const s = supervisor(model, { readHead: false });
    await s.pass();

    // No head to hold the first refusal's word against: the second marker gets its own attempt.
    expect(model.state.attempts).toEqual([NEW_A.kaUal, NEW_B.kaUal]);
    expect(s.capacity()).toEqual({ parkedPlacements: 2, scopesAtCap: 1 });
    model.free(NEW_A, 9);
    await s.advance(HOUR - 5_000);
    expect(model.state.attempts).toHaveLength(2);
    await s.advance(5_000);
    expect(model.state.attempts).toEqual([NEW_A.kaUal, NEW_B.kaUal, NEW_A.kaUal]);
    expect(model.state.markers).toEqual([NEW_B]);
  });
});

describe('share-time projection of a full author catalog', () => {
  const refusals = [
    ['the catalog has no row for a new asset', () => new AuthorCatalogFullErrorV1(fullRows(), 1), CAP],
    ['the inventory to project is larger than a catalog', () => new Rfc64SwmInventoryCatalogReconcilerErrorV1(
      'swm-catalog-reconcile-capacity', 'bounded catalog target exceeds its rows',
    ), null],
  ] as const;

  it.each(refusals)('is not retried on the failure timer when %s', async (_label, refusal, rows) => {
    const model = node();
    const s = supervisor(model);
    s.reconcile.mockImplementation(async () => { throw refusal(); });

    s.shareTimeRequest();
    await s.owner.whenIdle();
    expect(s.reconcile).toHaveBeenCalledTimes(1);
    expect(s.owner.status()?.repairs).toEqual([expect.objectContaining({
      outcome: 'failed',
      diagnostic: expect.objectContaining({ kind: 'catalog_full' }),
      nextAttemptAtMs: HOUR,
    })]);
    expect(s.capacity()).toEqual({ parkedPlacements: 0, scopesAtCap: 1 });
    expect(s.lines('catalog_full')).toEqual([{
      event: 'catalog_full', contextGraphId: FULL_GRAPH, authorAddress: AUTHOR,
      refused: 'projection', rows, rowCap: CAP, parkedPlacements: 0, help: FULL_CATALOG_HELP_V1,
    }]);
    expect(s.lines('catalog_repair_failed')).toEqual([]);

    await s.advance(HOUR - 5_000);
    expect(s.reconcile).toHaveBeenCalledTimes(1);

    // A change of the author's inventory may be a removal or a newer version: one attempt each.
    s.setInventoryHead('inventory-2');
    s.shareTimeRequest();
    await s.owner.whenIdle();
    expect(s.reconcile).toHaveBeenCalledTimes(2);
    expect(s.lines('catalog_full')).toHaveLength(1);

    await s.advance(HOUR - 5_000);
    expect(s.reconcile).toHaveBeenCalledTimes(2);
    await s.advance(5_000);
    expect(s.reconcile).toHaveBeenCalledTimes(3);
    expect(s.lines('catalog_full')).toHaveLength(2);
  });

  it('names a full catalog that leaves shares waiting, and counts it until none wait', async () => {
    const s = supervisor(node());
    const projected = (waitingShares?: number) => ({
      status: 'existing', appliedHead: null, successorsApplied: 0, targetAssetCount: CAP, inventoryHeadObjectDigest: 'inventory-1',
      ...(waitingShares === undefined ? {} : { waitingShares }),
    }) as never;
    s.reconcile.mockResolvedValueOnce(projected(3)).mockResolvedValueOnce(projected());
    s.shareTimeRequest();
    await s.owner.whenIdle();
    expect(s.owner.status()?.repairs).toEqual([expect.objectContaining({ outcome: 'reconciled', inventoryRowCount: String(CAP) })]);
    expect(s.capacity()).toEqual({ parkedPlacements: 0, scopesAtCap: 1 });
    // Nothing was refused: the catalog was written, and three shares wait.
    expect(s.lines('catalog_full')).toEqual([{
      event: 'catalog_full', contextGraphId: FULL_GRAPH, authorAddress: AUTHOR,
      waitingShares: 3, rows: CAP + 3, rowCap: CAP, parkedPlacements: 0, help: FULL_CATALOG_HELP_V1,
    }]);
    // It counts only while the node keeps a catalog for the graph.
    s.servesGraph.mockReturnValue(false);
    expect(s.capacity()).toEqual({ parkedPlacements: 0, scopesAtCap: 0 });
    s.servesGraph.mockImplementation(() => { throw new Error('not known yet'); });
    expect(s.capacity()).toEqual({ parkedPlacements: 0, scopesAtCap: 1 });
    s.servesGraph.mockReturnValue(true);
    expect(s.capacity()).toEqual({ parkedPlacements: 0, scopesAtCap: 1 });

    s.setInventoryHead('inventory-2');
    s.shareTimeRequest();
    await s.owner.whenIdle();
    expect(s.capacity()).toEqual({ parkedPlacements: 0, scopesAtCap: 0 });
    expect(s.lines('catalog_full')).toHaveLength(1);
  });

  it('names the size when the shares that wait have too many bytes together, and tries again by itself', async () => {
    const s = supervisor(node());
    s.reconcile.mockResolvedValue({
      status: 'existing', appliedHead: null, successorsApplied: 0, targetAssetCount: 3, inventoryHeadObjectDigest: 'inventory-1',
      waitingShares: 2, waitingForBytes: true,
    } as never);
    s.shareTimeRequest();
    await s.owner.whenIdle();
    expect(s.lines('catalog_full')).toEqual([expect.objectContaining({
      waitingShares: 2, rows: 5, byteCap: 64 * 1024 * 1024, help: expect.stringContaining('64 MiB together'),
    })]);
    expect(s.reconcile).toHaveBeenCalledTimes(1);
    await s.advance(65_000);
    expect(s.reconcile).toHaveBeenCalledTimes(2);
  });

  it('tries a list that left shares out again by itself, less and less often, and only while the node serves the graph', async () => {
    const s = supervisor(node());
    const projected = (unlistableShares?: number) => ({
      status: 'existing', appliedHead: null, successorsApplied: 0, targetAssetCount: 3, inventoryHeadObjectDigest: 'inventory-1',
      ...(unlistableShares === undefined ? {} : { unlistableShares }),
    }) as never;
    const MINUTE = 60_000;
    s.reconcile.mockResolvedValue(projected(1));
    s.shareTimeRequest();
    await s.owner.whenIdle();
    const [repair] = s.owner.status()!.repairs;
    expect(repair).toMatchObject({ outcome: 'reconciled', nextAttemptAtMs: null });
    expect(repair).not.toHaveProperty('unlistableRecheck');
    await s.advance(MINUTE - 5_000);
    expect(s.reconcile).toHaveBeenCalledTimes(1);
    await s.advance(10_000);
    expect(s.reconcile).toHaveBeenCalledTimes(2);
    await s.advance(MINUTE + 30_000);
    expect(s.reconcile).toHaveBeenCalledTimes(2);

    s.servesGraph.mockReturnValue(false);
    await s.advance(5 * MINUTE);
    s.servesGraph.mockImplementation(() => { throw new Error('not known yet'); });
    await s.advance(5 * MINUTE);
    expect(s.reconcile).toHaveBeenCalledTimes(2);

    s.servesGraph.mockImplementation(() => true);
    s.reconcile.mockResolvedValue(projected());
    await s.advance(5_000);
    expect(s.reconcile).toHaveBeenCalledTimes(3);
    await s.advance(3 * HOUR);
    expect(s.reconcile).toHaveBeenCalledTimes(3);
  });

  it('writes the line for the first parked placement although the projection was named before it', async () => {
    const model = node();
    model.fill(NEW_A);
    const s = supervisor(model);
    // The order a node sees: the share is refused first, by the projection target's own bound,
    // which is raised before the catalog is read and counts the rows of the author's inventory.
    s.reconcile.mockImplementation(async () => {
      throw new Rfc64SwmInventoryCatalogReconcilerErrorV1(
        'swm-catalog-reconcile-capacity', 'bounded catalog target exceeds its rows', {}, 1_500,
      );
    });
    s.shareTimeRequest();
    await s.owner.whenIdle();
    expect(s.lines('catalog_full')).toEqual([{
      event: 'catalog_full', contextGraphId: FULL_GRAPH, authorAddress: AUTHOR,
      refused: 'projection', rows: 1_500, rowCap: CAP, parkedPlacements: 0, help: FULL_CATALOG_HELP_V1,
    }]);

    // Minutes later the publications are confirmed and their placements parked. That is a line
    // of its own, with the rows the refusal read and what is parked when the pass ends.
    await s.advance(5 * 60_000);
    model.state.markers = [NEW_A, NEW_B, NEW_C];
    await s.pass();
    expect(s.lines('catalog_full')).toHaveLength(2);
    expect(s.lines('catalog_full')[1]).toEqual({
      event: 'catalog_full', contextGraphId: FULL_GRAPH, authorAddress: AUTHOR,
      refused: 'placement', rows: CAP, rowCap: CAP, parkedPlacements: 3, help: FULL_CATALOG_HELP_V1,
    });
    expect(s.capacity()).toEqual({ parkedPlacements: 3, scopesAtCap: 1 });

    // Neither path is named again within its hour.
    await s.advance(50 * 60_000);
    expect(s.lines('catalog_full')).toHaveLength(2);
  });

  it('counts a scope once when both of its paths are refused, and drops it when the projection succeeds', async () => {
    const model = node();
    model.fill(NEW_A);
    model.state.markers = [NEW_A];
    const s = supervisor(model);
    s.reconcile.mockImplementation(async () => { throw new AuthorCatalogFullErrorV1(fullRows(), 1); });
    await s.pass();
    s.shareTimeRequest();
    await s.owner.whenIdle();

    expect(s.capacity()).toEqual({ parkedPlacements: 1, scopesAtCap: 1 });
    // One scope in the count, and one line for each of its two refused paths.
    expect(s.lines('catalog_full')).toEqual([
      expect.objectContaining({ refused: 'placement', rows: CAP, parkedPlacements: 1 }),
      expect.objectContaining({ refused: 'projection', rows: CAP, parkedPlacements: 1 }),
    ]);

    model.state.markers = [];
    model.free(NEW_A, 9);
    s.reconcile.mockImplementation(async () => null);
    s.setInventoryHead('inventory-2');
    s.shareTimeRequest();
    await s.advance(5_000);
    expect(s.capacity()).toEqual({ parkedPlacements: 0, scopesAtCap: 0 });
  });
});

describe('full catalog parking', () => {
  function parking(readAppliedCatalogHead?: () => { inventoryRowCount: string } | null) {
    const clock = { now: 0 };
    const warn = vi.fn();
    const parkingV1 = new FullCatalogParkingV1(
      { warn, ...(readAppliedCatalogHead === undefined ? {} : { readAppliedCatalogHead }) },
      () => clock.now,
    );
    return { parking: parkingV1, clock, warn };
  }
  const refusal = () => new AuthorCatalogFullErrorV1(fullRows(), 1);
  const atCap = () => ({ inventoryRowCount: String(CAP) });

  it('leaves any other failure to the ordinary handling', () => {
    const { parking: p } = parking(atCap);
    expect(p.placementRefused('a', NEW_A, new Error('store timeout'), pinnedPrivatePlacementDecisionV1(NEW_A).capacityScope)).toBe(false);
    expect(p.projectionRefused(NEW_A, new Error('store timeout'))).toBe(false);
    expect(p.park('a', NEW_A, pinnedPrivatePlacementDecisionV1(NEW_A).capacityScope)).toBe(false);
    expect(p.status([])).toEqual({ parkedPlacements: 0, scopesAtCap: 0 });
  });

  it('does not look at a marker at all while no catalog is known to be full', () => {
    const { parking: p } = parking(atCap);
    let looked = 0;
    const watched = new Proxy(NEW_A, { get(target, property) { looked += 1; return Reflect.get(target, property); } });
    expect(p.park('a', watched, pinnedPrivatePlacementDecisionV1(NEW_A).capacityScope)).toBe(false);
    expect(looked).toBe(0);
    p.placementRefused('b', NEW_B, refusal(), pinnedPrivatePlacementDecisionV1(NEW_B).capacityScope);
    expect(p.park('a', watched, pinnedPrivatePlacementDecisionV1(NEW_A).capacityScope)).toBe(true);
    expect(looked).toBeGreaterThan(0);
  });

  it('finds the refusal behind a wrapping error', () => {
    const { parking: p } = parking(atCap);
    const wrapped = new Error('repair failed', { cause: new Error('mutation failed', { cause: refusal() }) });
    expect(p.placementRefused('a', NEW_A, wrapped, pinnedPrivatePlacementDecisionV1(NEW_A).capacityScope)).toBe(true);
    expect(p.park('b', NEW_B, pinnedPrivatePlacementDecisionV1(NEW_B).capacityScope)).toBe(true);
  });

  it.each([
    ['throws', () => { throw new Error('inventory database is closed'); }],
    ['has no store to read', () => undefined],
  ])('keeps what is parked when the applied-head reader %s', (_label, unreadable) => {
    const read = vi.fn<() => ReturnType<typeof atCap> | undefined>(atCap);
    const { parking: p } = parking(read as never);
    expect(p.placementRefused('a', NEW_A, refusal(), pinnedPrivatePlacementDecisionV1(NEW_A).capacityScope)).toBe(true);
    read.mockImplementation(unreadable);
    expect(p.park('a', NEW_A, pinnedPrivatePlacementDecisionV1(NEW_A).capacityScope)).toBe(true);
    // A marker it never parked is not taken on a head it cannot read.
    expect(p.park('b', NEW_B, pinnedPrivatePlacementDecisionV1(NEW_B).capacityScope)).toBe(false);
    expect(p.status([])).toEqual({ parkedPlacements: 1, scopesAtCap: 1 });
  });

  it('attempts every marker of a scope whose catalog is gone, from the next pass on', () => {
    const read = vi.fn<() => ReturnType<typeof atCap> | null>(atCap);
    const { parking: p } = parking(read);
    p.placementRefused('a', NEW_A, refusal(), pinnedPrivatePlacementDecisionV1(NEW_A).capacityScope);
    expect(p.park('b', NEW_B, pinnedPrivatePlacementDecisionV1(NEW_B).capacityScope)).toBe(true);
    read.mockReturnValue(null);
    // Status reads the head now; a pass keeps the one it read for the scope until it ends.
    expect(p.status([])).toEqual({ parkedPlacements: 0, scopesAtCap: 0 });
    expect(p.park('a', NEW_A, pinnedPrivatePlacementDecisionV1(NEW_A).capacityScope)).toBe(true);
    p.passStarted(new Set(['a', 'b']));
    expect(p.park('a', NEW_A, pinnedPrivatePlacementDecisionV1(NEW_A).capacityScope)).toBe(false);
    expect(p.park('b', NEW_B, pinnedPrivatePlacementDecisionV1(NEW_B).capacityScope)).toBe(false);
  });

  it('reads one applied-head row a scope a pass for what is parked, however many markers', () => {
    const read = vi.fn(atCap);
    const { parking: p } = parking(read);
    p.placementRefused('a', NEW_A, refusal(), pinnedPrivatePlacementDecisionV1(NEW_A).capacityScope);
    const markers = Array.from({ length: 50 }, (_value, index) => marker(FULL_GRAPH, CAP + 10 + index));
    const keys = new Set(['a', ...markers.map((_marker, index) => `m${index}`)]);

    // The pass that first sees them and every later one read the scope's row once.
    for (let pass = 0; pass < 4; pass++) {
      read.mockClear();
      p.passStarted(keys);
      expect(p.park('a', NEW_A, pinnedPrivatePlacementDecisionV1(NEW_A).capacityScope)).toBe(true);
      for (const [index, parked] of markers.entries()) expect(p.park(`m${index}`, parked, pinnedPrivatePlacementDecisionV1(parked).capacityScope)).toBe(true);
      expect(read).toHaveBeenCalledTimes(1);
    }
    expect(p.status([])).toEqual({ parkedPlacements: 51, scopesAtCap: 1 });
  });

  it('does not park a marker whose scope it cannot name', () => {
    const { parking: p } = parking(atCap);
    const unnamed = { ...NEW_A, inventoryScope: { ...NEW_A.inventoryScope, era: 'not-an-era' } } as never;
    expect(p.placementRefused('a', unnamed, refusal(), pinnedPrivatePlacementDecisionV1(unnamed).capacityScope)).toBe(false);
    expect(p.status([])).toEqual({ parkedPlacements: 0, scopesAtCap: 0 });
    // Nor on another scope's refusal.
    expect(p.placementRefused('b', NEW_B, refusal(), pinnedPrivatePlacementDecisionV1(NEW_B).capacityScope)).toBe(true);
    expect(p.park('a', unnamed, pinnedPrivatePlacementDecisionV1(unnamed).capacityScope)).toBe(false);
    expect(p.status([])).toEqual({ parkedPlacements: 1, scopesAtCap: 1 });
  });

  it('keeps scopes apart by their canonical catalog scope: graph, author and era', () => {
    const { parking: p } = parking(atCap);
    p.placementRefused('a', NEW_A, refusal(), pinnedPrivatePlacementDecisionV1(NEW_A).capacityScope);
    const otherGraph = marker(OTHER_GRAPH, CAP + 1);
    const otherEra = { ...NEW_B, inventoryScope: { ...NEW_B.inventoryScope, era: '2' } } as Marker;
    const otherAuthor = `0x${'22'.repeat(20)}` as EvmAddressV1;
    const otherAuthorMarker = {
      ...NEW_B, authorAddress: otherAuthor, inventoryScope: { ...NEW_B.inventoryScope, authorAddress: otherAuthor },
    } as Marker;
    expect(p.park('b', NEW_B, pinnedPrivatePlacementDecisionV1(NEW_B).capacityScope)).toBe(true);
    expect(p.park('g', otherGraph, pinnedPrivatePlacementDecisionV1(otherGraph).capacityScope)).toBe(false);
    expect(p.park('e', otherEra, pinnedPrivatePlacementDecisionV1(otherEra).capacityScope)).toBe(false);
    expect(p.park('u', otherAuthorMarker, pinnedPrivatePlacementDecisionV1(otherAuthorMarker).capacityScope)).toBe(false);
    expect(p.status([])).toEqual({ parkedPlacements: 2, scopesAtCap: 1 });
  });

  it('gives the safety net to another marker when the one it chose left the queue', () => {
    const { parking: p, clock } = parking(atCap);
    p.placementRefused('a', NEW_A, refusal(), pinnedPrivatePlacementDecisionV1(NEW_A).capacityScope);
    expect(p.park('b', NEW_B, pinnedPrivatePlacementDecisionV1(NEW_B).capacityScope)).toBe(true);
    clock.now = HOUR;
    // This pass chooses the marker parked longest, and ends before reaching it.
    p.passStarted(new Set(['a', 'b']));
    // The next pass no longer lists it.
    p.passStarted(new Set(['b']));
    expect(p.park('b', NEW_B, pinnedPrivatePlacementDecisionV1(NEW_B).capacityScope)).toBe(false);
    // One attempt a scope an interval: asked again in the same pass, it is parked.
    expect(p.park('b', NEW_B, pinnedPrivatePlacementDecisionV1(NEW_B).capacityScope)).toBe(true);
  });

  it('forgets a marker that left the queue, and a scope with nothing parked after its interval', () => {
    const { parking: p, clock } = parking(atCap);
    p.placementRefused('a', NEW_A, refusal(), pinnedPrivatePlacementDecisionV1(NEW_A).capacityScope);
    p.passStarted(new Set(['a']));
    expect(p.status([])).toEqual({ parkedPlacements: 1, scopesAtCap: 1 });

    p.passStarted(new Set());
    expect(p.status([])).toEqual({ parkedPlacements: 0, scopesAtCap: 1 });
    // Within the interval a new marker of the scope is still parked on what the refusal found.
    expect(p.park('b', NEW_B, pinnedPrivatePlacementDecisionV1(NEW_B).capacityScope)).toBe(true);
    p.passStarted(new Set());
    clock.now = HOUR;
    p.passStarted(new Set());
    expect(p.status([])).toEqual({ parkedPlacements: 0, scopesAtCap: 0 });
    expect(p.park('b', NEW_B, pinnedPrivatePlacementDecisionV1(NEW_B).capacityScope)).toBe(false);

    // The same when the marker a pass chose for the safety net is the last one to leave.
    p.placementRefused('c', NEW_C, refusal(), pinnedPrivatePlacementDecisionV1(NEW_C).capacityScope);
    clock.now = 2 * HOUR;
    p.passStarted(new Set(['c']));
    p.passStarted(new Set());
    expect(p.status([])).toEqual({ parkedPlacements: 0, scopesAtCap: 0 });
  });

  it('keeps the safety-net marker parked whatever its attempt failed on, with nothing else to park it', () => {
    // No applied-head reader: a marker that is not parked gets an attempt of its own.
    const { parking: p, clock } = parking();
    p.placementRefused('a', NEW_A, refusal(), pinnedPrivatePlacementDecisionV1(NEW_A).capacityScope);
    clock.now = HOUR;
    p.passStarted(new Set(['a']));
    expect(p.park('a', NEW_A, pinnedPrivatePlacementDecisionV1(NEW_A).capacityScope)).toBe(false);
    // That attempt failed before the catalog was asked, so no refusal came back. The marker is
    // not left to the failure timer.
    p.passStarted(new Set(['a']));
    expect(p.park('a', NEW_A, pinnedPrivatePlacementDecisionV1(NEW_A).capacityScope)).toBe(true);
    expect(p.status([])).toEqual({ parkedPlacements: 1, scopesAtCap: 1 });
  });

  it('takes a marker out of what is parked once a refusal finds its asset in the catalog', () => {
    const { parking: p } = parking(atCap);
    p.placementRefused('a', NEW_A, refusal(), pinnedPrivatePlacementDecisionV1(NEW_A).capacityScope);
    expect(p.park('b', NEW_B, pinnedPrivatePlacementDecisionV1(NEW_B).capacityScope)).toBe(true);
    expect(p.status([])).toEqual({ parkedPlacements: 2, scopesAtCap: 1 });
    // A later refusal of the scope finds the second marker's asset among the rows.
    const rows = [...fullRows().slice(1), { seal: { kaUal: NEW_B.kaUal } }];
    p.placementRefused('a', NEW_A, new AuthorCatalogFullErrorV1(rows, 1), pinnedPrivatePlacementDecisionV1(NEW_A).capacityScope);
    expect(p.park('b', NEW_B, pinnedPrivatePlacementDecisionV1(NEW_B).capacityScope)).toBe(false);
    expect(p.status([])).toEqual({ parkedPlacements: 1, scopesAtCap: 1 });
  });

  it('keeps the list of a scope that stays full while other scopes fill up and get a free row', () => {
    const freed = new Set<string>();
    const read = (digest: string) => ({ inventoryRowCount: String(freed.has(digest) ? CAP - 1 : CAP) });
    const { parking: p } = parking(read as never);
    p.placementRefused('old', NEW_A, refusal(), pinnedPrivatePlacementDecisionV1(NEW_A).capacityScope);
    // More scopes than lists are kept come and go, one at a time.
    for (let index = 0; index <= MAX_FULL_CATALOG_DETAILED_SCOPES_V1; index++) {
      const other = marker(`passing-${index}` as ContextGraphIdV1, CAP + 1);
      p.placementRefused(`o${index}`, other, refusal(), pinnedPrivatePlacementDecisionV1(other).capacityScope);
      freed.add(scopeDigest(other));
      p.passStarted(new Set(['old', `o${index}`]));
      expect(p.park(`o${index}`, other, pinnedPrivatePlacementDecisionV1(other).capacityScope)).toBe(false);
    }
    // The list of the scope that stayed full was never the one to go: its new marker is parked on it.
    p.passStarted(new Set(['old']));
    expect(p.park('new', NEW_B, pinnedPrivatePlacementDecisionV1(NEW_B).capacityScope)).toBe(true);
  });

  it('survives a log sink that throws', () => {
    const { parking: p, warn } = parking(atCap);
    warn.mockImplementation(() => { throw new Error('log sink closed'); });
    p.placementRefused('a', NEW_A, refusal(), pinnedPrivatePlacementDecisionV1(NEW_A).capacityScope);
    expect(() => p.passEnded()).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(p.park('a', NEW_A, pinnedPrivatePlacementDecisionV1(NEW_A).capacityScope)).toBe(true);
  });
});
