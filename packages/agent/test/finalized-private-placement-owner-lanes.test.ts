import { admittedPlacement } from './support/admitted-placement.js';
import { Rfc64CatalogRuntimeV1 } from '../src/rfc64/catalog-runtime-v1.js';
import { pinnedPrivatePlacementAuthorityV1 } from './support/finalized-placement-decision-fixture.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createOperationContext, type ContextGraphIdV1, type EvmAddressV1 } from '@origintrail-official/dkg-core';
import { Rfc64SwmCatalogProjectionOwnerV1 } from '../src/dkg-agent-rfc64-swm-catalog-projection-supervisor.js';
import { AuthorCatalogFullErrorV1 } from '../src/internal/author-catalog-capacity.js';
import { CatalogRepairConditionErrorV1 } from '../src/rfc64/catalog-repair-diagnostics-v1.js';
import type { Rfc64FinalizedPrivatePlacementRepairV1 } from '../src/rfc64/finalized-private-placement-repair-store-v1.js';
import type { PrivatePlacementFailureStateV1 } from '../src/rfc64/private-placement-failure-state-v1.js';

const graph = 'pending-lane-reset' as ContextGraphIdV1;
const author = `0x${'11'.repeat(20)}` as EvmAddressV1;
const ctx = createOperationContext('system');
const parked: PrivatePlacementFailureStateV1 = { kind: 'signer_mismatch', consecutiveFailures: 3,
  sameKindFailures: 3, firstFailedAtMs: 1000, lastFailedAtMs: 16000, nextAttemptAtMs: null, parked: true };
const owners: Rfc64SwmCatalogProjectionOwnerV1[] = [];
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(20000); });
afterEach(async () => { await Promise.all(owners.splice(0).map(owner => owner.close())); vi.useRealTimers(); });
const deferred = () => { let resolve!: () => void; const promise = new Promise<void>(done => { resolve = done; }); return { promise, resolve }; };
function repair(id: string, contextGraphId = graph): Rfc64FinalizedPrivatePlacementRepairV1 {
  return { version: 1, contextGraphId, authorAddress: author,
    inventoryScope: { networkId: 'testnet', contextGraphId, governanceChainId: null,
      governanceContractAddress: null, ownershipTransitionDigest: null, authorAddress: author, subGraphName: null, era: '1' },
    assertionCoordinate: id, assertionVersion: '1', kaUal: `did:dkg:otp:20430/${author}/1`, sealDigest: `0x${'22'.repeat(32)}` };
}
function fixture(rows: readonly Rfc64FinalizedPrivatePlacementRepairV1[], listing?: Promise<void>) {
  let pending = rows;
  const inactive = new Set<string>();
  let refuseWrites = false;
  const unavailable = new Set<string>();
  const records = new Map<string, PrivatePlacementFailureStateV1 | null>();
  const attempt = vi.fn(async (row: Rfc64FinalizedPrivatePlacementRepairV1) => {
    pending = pending.filter(item => item !== row);
  });
  const write = vi.fn((entries: readonly { repair: Rfc64FinalizedPrivatePlacementRepairV1; state: PrivatePlacementFailureStateV1 | null }[]) => {
    if (refuseWrites && entries.some(entry => entry.repair.contextGraphId === graph)) throw new Error('reset storage unavailable');
    for (const entry of entries) records.set(entry.repair.assertionCoordinate, entry.state);
  });
  const list = vi.fn(async (_signal: AbortSignal) => { await listing; return pending; });
  const syncList = vi.fn(() => pending);
  const reconcile = vi.fn(async () => null);
  const owner = new Rfc64SwmCatalogProjectionOwnerV1({
    resolvePartition: () => ({ retryIntervalMs: 0, track2Policies: [], track2Targets: [], recoveryProviderPeerIds: [] }),
    listDurableInventoryScopes: () => [], listLocalAuthorAddresses: () => [], acceptsPublicRootLane: id => !inactive.has(id),
    readFinalizedPlacementAuthority: contextGraphId => pinnedPrivatePlacementAuthorityV1(repair('authority', contextGraphId as ContextGraphIdV1), !inactive.has(contextGraphId), unavailable.has(contextGraphId) ? new CatalogRepairConditionErrorV1('policy_conflict', 'authority unavailable') : undefined),
    readRepairObservation: id => inactive.has(id) ? { kind: 'inactive' }
      : { kind: 'active', revision: { scopeIdentity: id, headRevision: 'same' } }, listFinalizedPrivateRepairs: syncList,
    listFinalizedPrivateRepairsAsync: list,
    readPrivateFailure: row => records.get(row.assertionCoordinate) ?? null, writePrivateFailures: write,
    repairFinalizedPrivatePlacement: admittedPlacement(attempt), reconcile, warn: vi.fn(),
  });
  owners.push(owner);
  return { owner, records, attempt, write, list, syncList, reconcile,
    setActive: (value: boolean, id = graph) => { if (value) inactive.delete(id); else inactive.add(id); },
    setRows: (value: readonly Rfc64FinalizedPrivatePlacementRepairV1[]) => { pending = value; },
    failWrites: (value: boolean) => { refuseWrites = value; },
    failAuthority: (value: boolean, id = graph) => { if (value) unavailable.add(id); else unavailable.delete(id); },
    pass: async () => { owner.start(ctx); await owner.whenIdle(); },
  };
}

it('records an inactive lane as a measured failure and later resets it before admission', async () => {
  const row = repair('inactive'); const healthy = repair('healthy', 'healthy' as ContextGraphIdV1);
  const f = fixture([row, healthy]);
  const observer = { cooldownSkipped: vi.fn(), released: vi.fn() };
  const request = f.owner.requestFinalizedPrivate({ repair: row, ctx, observer });
  f.setActive(false);
  await f.pass(); await request.whenAttempted;
  expect(f.attempt.mock.calls.map(([item]) => item.assertionCoordinate)).toEqual(['healthy']);
  expect(f.records.get('inactive')).toMatchObject({ kind: 'lane_inactive', consecutiveFailures: 1,
    firstFailedAtMs: 20000, lastFailedAtMs: 20000, nextAttemptAtMs: 25000 });
  expect(observer.released).toHaveBeenCalledTimes(1);
  expect(observer.released.mock.calls[0][0]?.record?.failed).toBe(true);
  expect(f.owner.status()?.finalizedPrivatePlacement.waiters).toBe(0);
  f.setActive(true); await f.pass();
  expect(f.attempt.mock.calls.map(([item]) => item.assertionCoordinate)).toEqual(['healthy', 'inactive']);
  expect(f.records.get('inactive')).toMatchObject({ consecutiveFailures: 0, firstFailedAtMs: 20000,
    lastFailedAtMs: 20000, nextAttemptAtMs: null });
});

it('records the original authority failure without a pending reset and lets healthy graphs finish', async () => {
  const row = repair('unresolved'); const healthy = repair('healthy', 'healthy' as ContextGraphIdV1);
  const f = fixture([row, healthy]);
  const observer = { cooldownSkipped: vi.fn(), released: vi.fn() };
  const request = f.owner.requestFinalizedPrivate({ repair: row, ctx, observer });
  f.failAuthority(true);
  await f.pass(); await request.whenAttempted;
  expect(f.attempt.mock.calls.map(([item]) => item.assertionCoordinate)).toEqual(['healthy']);
  expect(f.records.get('unresolved')).toMatchObject({ kind: 'policy_conflict', consecutiveFailures: 1,
    firstFailedAtMs: 20000, lastFailedAtMs: 20000, nextAttemptAtMs: 25000 });
  expect(observer.released).toHaveBeenCalledTimes(1);
  expect(observer.released.mock.calls[0][0]?.record?.failed).toBe(true);
  expect(f.owner.status()?.finalizedPrivatePlacement.waiters).toBe(0);
  f.failAuthority(false); await f.pass();
  expect(f.attempt).toHaveBeenCalledTimes(1); // Authority recovery alone does not consume cooldown.
  await vi.advanceTimersByTimeAsync(5000); await f.pass();
  expect(f.attempt.mock.calls.map(([item]) => item.assertionCoordinate)).toEqual(['healthy', 'unresolved']);
});

it('observes an unannounced inactive edge after awaited failure before recording the current generation', async () => {
  const row = repair('changed-during-attempt'); const f = fixture([row]); const held = deferred();
  const previous = { ...parked, kind: 'unknown' as const, parked: false, nextAttemptAtMs: 20000 };
  f.records.set(row.assertionCoordinate, previous);
  f.attempt.mockImplementationOnce(async () => { await held.promise; throw new Error('obsolete attempt'); });
  const request = f.owner.requestFinalizedPrivate({ repair: row, ctx });
  f.owner.start(ctx); await vi.advanceTimersByTimeAsync(0);
  try {
    expect(f.attempt).toHaveBeenCalledTimes(1);
    f.setActive(false); // No explicit availability notification: the completion must re-observe.
    held.resolve(); await f.owner.whenIdle(); await request.whenAttempted;
    expect(f.write.mock.calls.map(([entries]) => entries[0].state)).toEqual([
      { ...previous, consecutiveFailures: 0, sameKindFailures: 0, nextAttemptAtMs: null },
      { ...previous, kind: 'lane_inactive', consecutiveFailures: 1, sameKindFailures: 1,
        lastFailedAtMs: 20000, nextAttemptAtMs: 25000 },
    ]);
    expect(f.attempt).toHaveBeenCalledTimes(1);
    expect(f.owner.status()?.finalizedPrivatePlacement.waiters).toBe(0);
    f.setActive(true); await f.pass();
    expect(f.attempt).toHaveBeenCalledTimes(2);
  } finally { held.resolve(); }
});

it('loads queued siblings before awaiting an attempt so a concurrent lane edge resets the parked sibling', async () => {
  const a = repair('a'); const b = repair('b'); const f = fixture([a, b]);
  f.records.set('b', parked);
  const held = deferred();
  f.attempt.mockImplementationOnce(async () => { await held.promise; f.setRows([b]); });
  f.owner.start(ctx); await vi.advanceTimersByTimeAsync(0);
  try {
    expect(f.attempt).toHaveBeenCalledTimes(1);
    f.setActive(false); f.owner.observeLaneAvailability(graph);
    expect(f.records.get('b')).toMatchObject({ parked: false, consecutiveFailures: 0, firstFailedAtMs: 1000, lastFailedAtMs: 16000 });
    f.setActive(true); held.resolve(); await f.owner.whenIdle();
    expect(f.attempt.mock.calls.map(([row]) => row.assertionCoordinate)).toEqual(['a', 'b']);
  } finally { held.resolve(); }
});

it.each(['unknown', 'catalog_full'] as const)('fences a first in-flight %s failure on a lane reset without manufacturing persisted evidence', async kind => {
  const row = repair('first-attempt'); const f = fixture([row]);
  const held = deferred();
  f.attempt.mockImplementationOnce(async () => {
    await held.promise;
    if (kind === 'catalog_full') throw new AuthorCatalogFullErrorV1(Array.from({ length: 1024 }, (_, i) => ({ seal: { kaUal: `held-${i}` } })), 1);
    throw new Error('obsolete first failure');
  });
  f.owner.start(ctx); await vi.advanceTimersByTimeAsync(0);
  try {
    expect(f.attempt).toHaveBeenCalledTimes(1);
    expect(f.records.size).toBe(0);
    f.setActive(false); f.owner.observeLaneAvailability(graph);
    f.setActive(true); held.resolve(); await f.owner.whenIdle();
    expect(f.attempt).toHaveBeenCalledTimes(2);
    expect(f.write).not.toHaveBeenCalled();
    expect(f.records.size).toBe(0);
    expect(f.owner.status()?.authorCatalogCapacity.parkedPlacements).toBe(0);
  } finally { held.resolve(); }
});

it.each([false, true])('keeps the pending graph reset when siblings change (replace all: %s)', async replaceAll => {
  const a = repair('a'); const b = repair('b'); const c = repair('c'); const f = fixture([a, b]);
  for (const row of [a, b, c]) f.records.set(row.assertionCoordinate, parked);
  await f.pass();
  f.failWrites(true); f.setActive(false); f.owner.observeLaneAvailability(graph);
  f.setRows(replaceAll ? [c] : [b, c]); f.setActive(true);
  await f.pass(); await f.pass();
  expect(f.attempt).not.toHaveBeenCalled();
  for (const row of [a, b, c]) expect(f.records.get(row.assertionCoordinate)).toEqual(parked);
  f.failWrites(false); await f.pass();
  expect(f.attempt.mock.calls.map(([row]) => row.assertionCoordinate)).toEqual(replaceAll ? ['c'] : ['b', 'c']);
  expect(f.records.get('a')).toEqual(parked);
  expect(f.records.get('c')).toMatchObject({ parked: false, consecutiveFailures: 0, firstFailedAtMs: 1000, lastFailedAtMs: 16000 });
});

it.each(['unknown', 'catalog_full'] as const)('does not record an in-flight %s completion over a pending reset when storage or authority is unavailable', async kind => {
  const row = repair('a'); const f = fixture([row]);
  const previous: PrivatePlacementFailureStateV1 = { ...parked, kind: 'unknown', parked: false,
    consecutiveFailures: 1, sameKindFailures: 1, nextAttemptAtMs: 20000 };
  f.records.set('a', previous);
  const held = deferred();
  f.attempt.mockImplementationOnce(async () => {
    await held.promise;
    if (kind === 'catalog_full') throw new AuthorCatalogFullErrorV1(Array.from({ length: 1024 }, (_, i) => ({ seal: { kaUal: `held-${i}` } })), 1);
    throw new Error('old attempt failed');
  });
  f.owner.start(ctx); await vi.advanceTimersByTimeAsync(0);
  try {
    expect(f.attempt).toHaveBeenCalledTimes(1);
    f.failWrites(true); f.setActive(false); f.owner.observeLaneAvailability(graph);
    f.setActive(true); f.failAuthority(true);
    held.resolve(); await f.owner.whenIdle();
    expect(f.records.get('a')).toEqual(previous);
    expect(f.owner.status()?.authorCatalogCapacity.parkedPlacements).toBe(0);
    f.failWrites(false); await f.pass();
    expect(f.attempt).toHaveBeenCalledTimes(1); // Uncertain authority cannot bypass the pending reset.
    f.failAuthority(false); await f.pass();
    expect(f.attempt).toHaveBeenCalledTimes(2);
    expect(f.records.get('a')).toEqual({ ...previous, consecutiveFailures: 0, sameKindFailures: 0, nextAttemptAtMs: null });
    expect(f.owner.status()?.authorCatalogCapacity.parkedPlacements).toBe(0);
  } finally { held.resolve(); }
});


it.each(['persistence', 'authority'])('contains a pending %s reset failure before admission to its graph and settles every sibling waiter', async failure => {
  const a = repair('a'); const sibling = repair('sibling'); const healthy = repair('healthy', 'healthy' as ContextGraphIdV1);
  const f = fixture([a, sibling]);
  f.records.set('a', parked); f.records.set('sibling', parked);
  await f.pass();
  f.failWrites(true); f.setActive(false); f.owner.observeLaneAvailability(graph);
  f.setRows([a, sibling, healthy]); f.setActive(true);
  const requests = [a, sibling].map(row => f.owner.requestFinalizedPrivate({ repair: row, ctx }));
  if (failure === 'authority') { f.failWrites(false); f.failAuthority(true); }
  await f.pass();
  expect(f.attempt.mock.calls.map(([row]) => row.assertionCoordinate)).toEqual(['healthy']);
  expect(f.records.get('a')).toEqual(parked); expect(f.records.get('sibling')).toEqual(parked);
  expect(f.owner.status()?.finalizedPrivatePlacement.waiters).toBe(0);
  await Promise.all(requests.map(request => request.whenAttempted));
  await vi.advanceTimersByTimeAsync(1); await f.owner.whenIdle();
  expect(vi.getTimerCount()).toBe(0);
  f.failWrites(false); f.failAuthority(false); await f.pass();
  expect(f.attempt.mock.calls.map(([row]) => row.assertionCoordinate)).toEqual(['healthy', 'a', 'sibling']);
});

it.each(['persistence', 'authority'])('contains a pending %s reset failure after an in-flight failure while healthy later work completes', async failure => {
  const before = repair('before'); const active = repair('active'); const after = repair('after');
  const healthy = repair('healthy', 'healthy' as ContextGraphIdV1);
  const f = fixture([before, active, after, healthy]);
  const previous: PrivatePlacementFailureStateV1 = { ...parked, kind: 'unknown', parked: false,
    consecutiveFailures: 1, sameKindFailures: 1, nextAttemptAtMs: 20000 };
  f.records.set('before', { ...previous, nextAttemptAtMs: 40000 });
  f.records.set('active', previous); f.records.set('after', parked);
  const originals = new Map(f.records);
  const held = deferred();
  f.attempt.mockImplementationOnce(async () => {
    await held.promise;
    throw new AuthorCatalogFullErrorV1(Array.from({ length: 1024 }, (_, i) => ({ seal: { kaUal: `held-${i}` } })), 1);
  });
  const observer = { cooldownSkipped: vi.fn(), released: vi.fn() };
  const requests = [before, active, after].map(row => f.owner.requestFinalizedPrivate({ repair: row, ctx,
    observer: row === active ? observer : undefined }));
  f.owner.start(ctx); await vi.advanceTimersByTimeAsync(0);
  try {
    expect(f.attempt.mock.calls.map(([row]) => row.assertionCoordinate)).toEqual(['active']);
    f.failWrites(true); f.setActive(false); f.owner.observeLaneAvailability(graph);
    f.setActive(true);
    if (failure === 'authority') { f.failWrites(false); f.failAuthority(true); }
    held.resolve(); await f.owner.whenIdle();
    expect(f.attempt.mock.calls.map(([row]) => row.assertionCoordinate)).toEqual(['active', 'healthy']);
    expect(f.records).toEqual(originals);
    expect(observer.released).toHaveBeenCalledTimes(1);
    expect(observer.released.mock.calls[0][0]?.record?.failed).toBe(true);
    expect(f.owner.status()?.authorCatalogCapacity.parkedPlacements).toBe(0);
    expect(f.owner.status()?.finalizedPrivatePlacement.waiters).toBe(0);
    await Promise.all(requests.map(request => request.whenAttempted));
    await vi.advanceTimersByTimeAsync(1); await f.owner.whenIdle();
    expect(vi.getTimerCount()).toBe(0);
    f.failWrites(false); f.failAuthority(false); await f.pass();
    expect(f.attempt.mock.calls.map(([row]) => row.assertionCoordinate)).toEqual(['active', 'healthy', 'before', 'active', 'after']);
  } finally { held.resolve(); }
});

it.each([false, true])('resets three sibling revisions once and retries an uncommitted edge (write failure=%s)', async fail => {
  const rows = ['a', 'b', 'c'].map(id => repair(id));
  const f = fixture(rows);
  rows.forEach(row => f.records.set(row.assertionCoordinate, parked));
  await f.pass();
  expect(f.attempt).not.toHaveBeenCalled();
  f.write.mockClear();
  f.setActive(false); f.failWrites(fail);
  f.owner.observeLaneAvailability(graph);
  expect(f.write).toHaveBeenCalledTimes(1);
  expect(f.write.mock.calls[0][0]).toHaveLength(3);
  if (fail) {
    rows.forEach(row => expect(f.records.get(row.assertionCoordinate)?.parked).toBe(true));
    f.failWrites(false); f.owner.observeLaneAvailability(graph);
    expect(f.write).toHaveBeenCalledTimes(2);
  }
  const writes = f.write.mock.calls.length;
  f.owner.observeLaneAvailability(graph);
  expect(f.write).toHaveBeenCalledTimes(writes);
  rows.forEach(row => expect(f.records.get(row.assertionCoordinate)?.consecutiveFailures).toBe(0));
});


it.each([false, true])('preserves a lane transition during initial listing (active notification: %s)', async notifyActive => {
  const row = repair('parked-before-start'); const held = deferred();
  const f = fixture([row], held.promise);
  f.records.set(row.assertionCoordinate, parked);
  f.owner.start(ctx); await vi.advanceTimersByTimeAsync(0);
  try {
    f.setActive(false); f.owner.observeLaneAvailability(graph);
    f.setActive(true);
    if (notifyActive) f.owner.observeLaneAvailability(graph);
    expect(f.write).not.toHaveBeenCalled();
    held.resolve(); await f.owner.whenIdle();
    expect(f.attempt).toHaveBeenCalledTimes(1);
    expect(f.records.get(row.assertionCoordinate)).toMatchObject({ parked: false, consecutiveFailures: 0 });
  } finally { held.resolve(); }
});


it('keeps private admission fenced through lazy public initialization and overlapping closes', async () => {
  const row = repair('late');
  const f = fixture([row]);
  f.owner.closeAdmission();
  expect(f.owner.request({ contextGraphId: graph, authorAddress: author, ctx })).toBe(true);
  const observer = { cooldownSkipped: vi.fn(), released: vi.fn() };
  const request = f.owner.requestFinalizedPrivate({ repair: row, ctx, observer });
  expect(request.accepted).toBe(false);
  await request.whenAttempted;
  expect(observer.released).toHaveBeenCalledOnce();
  const close = f.owner.close();
  expect(f.owner.close()).toBe(close);
  expect(() => f.owner.start(ctx)).toThrow(/projection is closing/);
  expect(f.owner.close()).toBe(close);
  await close;
  expect(f.list).not.toHaveBeenCalled();
  await f.pass();
  expect(f.attempt).toHaveBeenCalledOnce();
});

it.each([false, true])('flushes parked siblings across an aborted listing (store rejects: %s)', async rejects => {
  const rows = [repair('first'), repair('second')];
  const held = deferred();
  const other = repair('unrelated', 'other-graph' as ContextGraphIdV1);
  const f = fixture([...rows, other], held.promise);
  f.records.set(other.assertionCoordinate, parked);
  const cancelled = vi.fn();
  if (rejects) f.list.mockImplementationOnce(signal => new Promise((_, reject) => {
    signal.addEventListener('abort', () => {
      cancelled();
      reject(signal.reason);
    }, { once: true });
  }));
  for (const row of rows) f.records.set(row.assertionCoordinate, parked);
  f.owner.start(ctx);
  await vi.advanceTimersByTimeAsync(0);
  expect(f.list).toHaveBeenCalledOnce();
  f.owner.closeAdmission();
  f.setActive(false); f.owner.observeLaneAvailability(graph);
  f.setActive(true); f.owner.observeLaneAvailability(graph);
  const close = f.owner.close();
  expect(() => f.owner.start(ctx)).toThrow(/projection is closing/);
  expect(f.owner.close()).toBe(close);
  held.resolve();
  await close;
  expect(cancelled).toHaveBeenCalledTimes(rejects ? 1 : 0);
  expect(f.write).toHaveBeenCalledOnce();
  expect(f.attempt).not.toHaveBeenCalled();
  for (const row of rows) expect(f.records.get(row.assertionCoordinate)).toMatchObject({ parked: false });
  await f.pass();
  expect(f.write.mock.calls[0]![0].map(entry => entry.repair)).toEqual(rows);
  expect(f.attempt.mock.calls.map(([row]) => row)).toEqual(rows);
  expect(f.records.get(other.assertionCoordinate)).toEqual(parked);
});

it('commits readable resets at close and retries the other graph on restart', async () => {
  const other = 'other-reset' as ContextGraphIdV1;
  const rows = [repair('first'), repair('second', other)];
  const listing = deferred();
  const f = fixture(rows, listing.promise);
  for (const row of rows) f.records.set(row.assertionCoordinate, parked);
  f.owner.start(ctx);
  await vi.advanceTimersByTimeAsync(0);
  expect(f.list).toHaveBeenCalledOnce();
  f.owner.closeAdmission();
  for (const id of [graph, other]) {
    f.setActive(false, id); f.owner.observeLaneAvailability(id);
    f.setActive(true, id); f.owner.observeLaneAvailability(id);
  }
  f.failAuthority(true, other);
  const closing = f.owner.close();
  listing.resolve();
  await closing;
  expect(f.write.mock.calls.map(([batch]) => batch.map(item => item.repair.contextGraphId))).toEqual([[graph]]);
  expect(f.records.get('first')?.parked).toBe(false);
  expect(f.records.get('second')?.parked).toBe(true);
  f.failAuthority(false, other);
  await f.pass();
  expect(f.write.mock.calls.map(([batch]) => batch.map(item => item.repair.contextGraphId))).toEqual([[graph], [other]]);
  expect(f.records.get('second')?.parked).toBe(false);
  expect(f.attempt).toHaveBeenCalledTimes(2);
});

it.each(['detached', 'failed write'] as const)('retries an interrupted reset after full catalog restart (%s)', async mode => {
  const rows = [repair('first'), repair('second')];
  const listing = deferred();
  const publicDrain = deferred();
  const f = fixture(rows, listing.promise);
  for (const row of rows) f.records.set(row.assertionCoordinate, parked);
  const persistenceClosed = vi.fn(async () => {});
  const runtime = new Rfc64CatalogRuntimeV1({
    workloads: [f.owner],
    publicCatalog: {
      start() { f.failAuthority(false); }, whenIdle: async () => {}, closeReceiverAdmission: async () => {},
      close: async () => { f.failAuthority(mode === 'detached'); await publicDrain.promise; },
    },
    inventoryObservers: { open() {}, close: async () => {} },
    mutationPersistence: { open() {}, close: persistenceClosed },
  });
  runtime.start(ctx);
  await vi.advanceTimersByTimeAsync(0);
  expect(f.list).toHaveBeenCalledOnce();
  const stopping = runtime.close();
  f.setActive(false); f.owner.observeLaneAvailability(graph);
  f.setActive(true); f.owner.observeLaneAvailability(graph);
  f.failWrites(mode === 'failed write');
  listing.resolve();
  await vi.advanceTimersByTimeAsync(0);
  expect(f.syncList).toHaveBeenCalledTimes(mode === 'detached' ? 0 : 1);
  expect(persistenceClosed).not.toHaveBeenCalled();
  expect(f.write).toHaveBeenCalledTimes(mode === 'failed write' ? 1 : 0);
  publicDrain.resolve();
  if (mode === 'failed write') await expect(stopping).rejects.toThrow(/reset deferred/);
  else await stopping;
  expect(persistenceClosed).toHaveBeenCalledOnce();
  expect(f.attempt).not.toHaveBeenCalled();
  for (const row of rows) expect(f.records.get(row.assertionCoordinate)?.parked).toBe(true);
  const writesBeforeRestart = f.write.mock.calls.length;
  const place = f.attempt.getMockImplementation()!;
  const beforePlacement: unknown[] = [];
  f.attempt.mockImplementation(async row => {
    beforePlacement.push(rows.map(item => f.records.get(item.assertionCoordinate)));
    await place(row);
  });
  f.failWrites(false);
  runtime.start(ctx);
  await runtime.whenIdle();
  const retried = f.write.mock.calls.slice(writesBeforeRestart);
  expect(retried.map(([batch]) => batch.map(item => item.repair))).toEqual([rows]);
  const cleared = expect.objectContaining({ parked: false, consecutiveFailures: 0 });
  expect(beforePlacement).toEqual([[cleared, cleared], [cleared, cleared]]);
  expect(f.attempt).toHaveBeenCalledTimes(2);
  await runtime.close();
});

it('retains the observed transition across a failed listing and failed durable reset', async () => {
  const row = repair('unread-at-start'); const held = deferred();
  const f = fixture([row]); f.records.set(row.assertionCoordinate, parked);
  f.list.mockImplementationOnce(async () => { await held.promise; throw new Error('queue unavailable'); });
  f.owner.start(ctx); await vi.advanceTimersByTimeAsync(0);
  f.setActive(false); f.owner.observeLaneAvailability(graph);
  f.setActive(true); f.owner.observeLaneAvailability(graph);
  held.resolve(); await f.owner.whenIdle();
  expect(f.records.get(row.assertionCoordinate)).toEqual(parked);
  f.failWrites(true); await f.pass();
  expect(f.attempt).not.toHaveBeenCalled();
  expect(f.records.get(row.assertionCoordinate)).toEqual(parked);
  f.failWrites(false); await f.pass();
  expect(f.attempt).toHaveBeenCalledTimes(1);
  expect(f.records.get(row.assertionCoordinate)).toMatchObject({ parked: false, consecutiveFailures: 0 });
});

it('discovers an empty queue asynchronously and retains a request arriving after its snapshot', async () => {
  const f = fixture([]); const held = deferred(); const row = repair('arrived-after-empty-snapshot');
  f.list.mockImplementationOnce(async () => { await held.promise; return []; });
  try {
    f.owner.start(ctx);
    expect(f.list).not.toHaveBeenCalled();
    expect(f.syncList).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.list).toHaveBeenCalledTimes(1);
    f.setRows([row]); const request = f.owner.requestFinalizedPrivate({ repair: row, ctx });
    let settled = false; void request.whenAttempted.then(() => { settled = true; });
    expect(request.accepted).toBe(true);
    await Promise.resolve(); expect(settled).toBe(false);
    held.resolve(); await f.owner.whenIdle(); await request.whenAttempted;
    expect(f.syncList).not.toHaveBeenCalled();
    expect(f.list).toHaveBeenCalledTimes(2);
    expect(f.attempt).toHaveBeenCalledTimes(1);
  } finally { held.resolve(); }

});


it('retires discovery-only observations after a successful empty snapshot', async () => {
  const f = fixture([]); await f.pass();
  f.setActive(false); f.owner.observeLaneAvailability(graph);
  await f.pass(); // No durable repair needs this observation.
  const row = repair('later-independent-obligation');
  f.setActive(true); f.setRows([row]); f.records.set(row.assertionCoordinate, parked);
  await f.pass();
  expect(f.attempt).not.toHaveBeenCalled();
  expect(f.records.get(row.assertionCoordinate)).toEqual(parked);
});


it.each([false, true])('retains observations for a late arrival omitted by the snapshot (previous sibling: %s)', async previousSibling => {
  const previous = repair('previous-obligation');
  const f = fixture(previousSibling ? [previous] : []);
  f.records.set(previous.assertionCoordinate, parked); await f.pass(); f.list.mockClear();
  const held = deferred(); const row = repair('late-parked-obligation');
  f.list.mockImplementationOnce(async () => { await held.promise; return []; });
  try {
    f.owner.start(ctx); await vi.advanceTimersByTimeAsync(0);
    f.setRows([row]); f.records.set(row.assertionCoordinate, parked);
    const request = f.owner.requestFinalizedPrivate({ repair: row, ctx });
    f.setActive(false); f.owner.observeLaneAvailability(graph);
    f.setActive(true); f.owner.observeLaneAvailability(graph);
    held.resolve(); await f.owner.whenIdle(); await request.whenAttempted;
    expect(f.list).toHaveBeenCalledTimes(2);
    expect(f.attempt).toHaveBeenCalledTimes(1);
    expect(f.records.get(row.assertionCoordinate)).toMatchObject({ parked: false, consecutiveFailures: 0 });
  } finally { held.resolve(); }
});

it.each(['standalone', 'observer'])('discards a superseded failure during %s shutdown', async mode => {
  const row = repair('admitted');
  const f = fixture([row]);
  const attempt = deferred(), observers = deferred();
  f.records.set(row.assertionCoordinate, { ...parked, consecutiveFailures: 2, sameKindFailures: 2,
    parked: false, nextAttemptAtMs: Date.now() });
  f.attempt.mockImplementationOnce(async () => {
    await attempt.promise;
    throw new CatalogRepairConditionErrorV1('signer_mismatch', 'obsolete signer');
  });
  const noop = async () => {};
  const runtime = new Rfc64CatalogRuntimeV1({
    workloads: [f.owner], publicCatalog: { start() {}, close: noop, whenIdle: noop, closeReceiverAdmission: noop },
    inventoryObservers: { open() {}, close: () => observers.promise },
    mutationPersistence: { open() {}, close: noop },
  });
  const owner = mode === 'standalone' ? f.owner : runtime;
  owner.start(ctx);
  await vi.advanceTimersByTimeAsync(0);
  const stopping = owner.close();
  try {
    expect(f.attempt).toHaveBeenCalledOnce();
    f.setActive(false); f.owner.observeLaneAvailability(graph);
    f.setActive(true); f.owner.observeLaneAvailability(graph);
    expect(f.owner.requestFinalizedPrivate({ ctx, repair: row }).accepted).toBe(false);
    const reset = f.records.get(row.assertionCoordinate);
    expect(reset).toMatchObject({ consecutiveFailures: 0, sameKindFailures: 0, parked: false, nextAttemptAtMs: null });
    attempt.resolve();
    await f.owner.whenIdle();
    expect(f.records.get(row.assertionCoordinate)).toEqual(reset);
  } finally {
    attempt.resolve(); observers.resolve(); await stopping;
  }
  await f.pass();
  expect(f.attempt).toHaveBeenCalledTimes(2);
});

it('refreshes a failed public repair during observer drain without reopening private admission', async () => {
  const f = fixture([]);
  const drain = deferred();
  const noop = async () => {};
  const runtime = new Rfc64CatalogRuntimeV1({
    workloads: [f.owner], publicCatalog: { start() {}, close: noop, whenIdle: noop, closeReceiverAdmission: noop },
    inventoryObservers: { open() {}, close: () => drain.promise },
    mutationPersistence: { open() {}, close: noop },
  });
  runtime.start(ctx);
  f.reconcile.mockRejectedValueOnce(new Error('transient'));
  f.owner.request({ contextGraphId: graph, authorAddress: author, ctx });
  await f.owner.whenIdle();
  expect(f.reconcile).toHaveBeenCalledOnce();
  const stopping = runtime.close();
  try {
    const listings = f.list.mock.calls.length;
    f.setActive(false); f.owner.observeLaneAvailability(graph);
    f.setActive(true); f.owner.refresh(ctx);
    await f.owner.whenIdle();
    expect(f.reconcile).toHaveBeenCalledTimes(2);
    expect(f.list).toHaveBeenCalledTimes(listings);
    expect(f.owner.requestFinalizedPrivate({ ctx, repair: repair('late') }).accepted).toBe(false);
  } finally { drain.resolve(); await stopping; }
});

it('bounds a restored listing retry and leaves the overdue marker eligible on refresh', async () => {
  const f = fixture([repair('due')]);
  f.records.set('due', { ...parked, kind: 'unknown', parked: false, nextAttemptAtMs: Date.now() + 500 });
  await f.pass();
  const unavailable = new Error('queue unavailable');
  f.list.mockRejectedValueOnce(unavailable).mockRejectedValueOnce(unavailable);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(f.list).toHaveBeenCalledTimes(3);
  expect(f.attempt).not.toHaveBeenCalled();
  expect(vi.getTimerCount()).toBe(0);
  f.owner.refresh(ctx); await f.owner.whenIdle();
  expect(f.attempt).toHaveBeenCalledOnce();
});

it('keeps a second graph’s restored wake when the earlier graph cannot reset', async () => {
  const later = repair('later', 'separate' as ContextGraphIdV1);
  const f = fixture([repair('blocked'), later]);
  f.records.set('blocked', { ...parked, kind: 'unknown', parked: false, nextAttemptAtMs: Date.now() + 500 });
  f.records.set('later', { ...parked, kind: 'unknown', parked: false, nextAttemptAtMs: Date.now() + 900 });
  await f.pass();
  f.failWrites(true);
  f.setActive(false); f.owner.observeLaneAvailability(graph);
  f.setActive(true); f.owner.observeLaneAvailability(graph);
  f.list.mockRejectedValueOnce(new Error('temporary queue failure'));
  await vi.advanceTimersByTimeAsync(899);
  expect(f.list).toHaveBeenCalledTimes(2);
  expect(f.attempt).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await f.owner.whenIdle();
  expect(f.attempt.mock.calls.map(([row]) => row)).toEqual([later]);
  f.failWrites(false);
});
