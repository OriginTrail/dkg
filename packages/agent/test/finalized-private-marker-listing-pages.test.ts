// SPDX-License-Identifier: Apache-2.0
/**
 * GH#3134 — the supervisor's listing of finalized-private placement markers reads one page at a
 * time and gives the event loop a turn between two pages. It lists what one statement over the
 * whole table listed. These tests write, delete, abort, close and reopen between two pages of a
 * real store, and check what the supervisor makes of it.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { Rfc64SwmCatalogProjectionOwnerV1 } from '../src/dkg-agent-rfc64-swm-catalog-projection-supervisor.js';
import {
  createRfc64FinalizedPrivatePlacementRepairStoreV1,
  encodeRfc64FinalizedPrivatePlacementRepairV1,
  rfc64FinalizedPrivatePlacementRepairKeyV1,
} from '../src/rfc64/finalized-private-placement-repair-store-v1.js';
import { INVENTORY_V1_DDL, INVENTORY_V1_STATEMENT_SQL, openInventoryV1 } from '../src/rfc64/inventory-v1/index.js';
import type { PrivatePlacementFailureStateV1 } from '../src/rfc64/private-placement-failure-state-v1.js';
import { admittedPlacement } from './support/admitted-placement.js';
import { pinnedPrivatePlacementAuthorityV1 } from './support/finalized-placement-decision-fixture.js';
import { BACKLOG_GRAPH, backlogV1, ctx, v1MarkerV1, type Marker } from './support/parked-private-backlog-fixture.js';

const PAGE_ROWS = 256;
/** Its graph and scope are those of every marker here. */
const PINNED = v1MarkerV1(1);
const PARKED: PrivatePlacementFailureStateV1 = Object.freeze({ kind: 'signer_mismatch', consecutiveFailures: 3,
  sameKindFailures: 3, firstFailedAtMs: 1_000, lastFailedAtMs: 16_000, nextAttemptAtMs: null, parked: true });

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

const digestOf = (marker: Marker): string => rfc64FinalizedPrivatePlacementRepairKeyV1(marker);
const jsonOf = (marker: Marker): string => new TextDecoder().decode(encodeRfc64FinalizedPrivatePlacementRepairV1(marker));
const signal = (): AbortSignal => new AbortController().signal;
/** `size` markers in digest order, which is the order of a listing. */
const markersV1 = (size: number): Marker[] => backlogV1(size)
  .sort((a, b) => (digestOf(a) < digestOf(b) ? -1 : 1));

/** A real store that holds `markers`, opened after they were written: nothing is decoded yet. */
async function openedWith(markers: readonly Marker[]) {
  const dataDir = await mkdtemp(join(tmpdir(), 'private-marker-pages-'));
  cleanups.push(() => rm(dataDir, { recursive: true }));
  (await openInventoryV1(dataDir)).close();
  const path = join(dataDir, 'rfc64-sync', 'inventory-v1.sqlite3');
  const raw = new DatabaseSync(path);
  const insert = raw.prepare('INSERT INTO rfc64_finalized_private_placement_repairs_v1 VALUES (?, ?)');
  raw.exec('BEGIN');
  for (const marker of markers) insert.run(Buffer.from(digestOf(marker), 'hex'), jsonOf(marker));
  raw.exec('COMMIT');
  raw.close();
  const inventory = await openInventoryV1(dataDir);
  cleanups.push(() => inventory.close());
  return { inventory, store: createRfc64FinalizedPrivatePlacementRepairStoreV1(inventory) };
}

/**
 * Records every listing statement with its row count and the turn of the event loop it ran in.
 * `afterRead(n, act)` runs `act` in the first turn after the n-th of them.
 */
function watchReads() {
  const reads: Array<{ rows: number; turn: number }> = [];
  const due: Array<{ count: number; act: () => void }> = [];
  let turn = 0;
  let watching = true;
  const tick = (): void => {
    if (!watching) return;
    turn += 1;
    while (due.length > 0 && reads.length >= due[0]!.count) due.shift()!.act();
    setImmediate(tick);
  };
  setImmediate(tick);
  cleanups.push(() => { watching = false; });
  const all = StatementSync.prototype.all;
  vi.spyOn(StatementSync.prototype, 'all').mockImplementation(function (this: StatementSync, ...args: unknown[]) {
    const rows = Reflect.apply(all, this, args);
    if (this.sourceSQL.includes('ORDER BY repair_digest')) reads.push({ rows: rows.length, turn });
    return rows;
  } as typeof all);
  return {
    reads,
    rowCounts: () => reads.map(({ rows }) => rows),
    afterRead: (count: number, act: () => void | Promise<void>): Promise<void> => new Promise((resolve, reject) => {
      due.push({ count, act: () => { Promise.resolve().then(act).then(resolve, reject); } });
    }),
    turns: async (count: number): Promise<void> => {
      for (let i = 0; i < count; i += 1) await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

describe('a listing of the durable markers in pages', () => {
  it.each([
    [0, [0]], [1, [1]], [255, [255]], [256, [256, 0]], [257, [256, 1]], [512, [256, 256, 0]], [700, [256, 256, 188]],
  ])('lists %i markers as one statement over the table did, in statements of %j rows', async (size, statements) => {
    const markers = markersV1(size);
    const { store } = await openedWith(markers);
    const watch = watchReads();
    const listed = await store.listAsync(signal());
    expect(watch.rowCounts()).toEqual(statements);
    expect(listed.map(jsonOf)).toEqual(markers.map(jsonOf));
    expect(Object.isFrozen(listed)).toBe(true);
    // The synchronous listing reads the same pages, and both reuse what the last listing decoded.
    const again = store.list();
    expect(watch.rowCounts()).toEqual([...statements, ...statements]);
    expect(again).toHaveLength(size);
    expect(again.every((marker, index) => marker === listed[index])).toBe(true);
  });

  it.each([600, 1_800])('reads at most one page between two turns of the event loop, for a table of %i markers', async (size) => {
    const { store } = await openedWith(markersV1(size));
    const watch = watchReads();
    expect(await store.listAsync(signal())).toHaveLength(size);
    expect(watch.reads.length).toBe(Math.floor(size / PAGE_ROWS) + 1);
    expect(Math.max(...watch.rowCounts())).toBe(PAGE_ROWS);
    expect(new Set(watch.reads.map(({ turn }) => turn)).size).toBe(watch.reads.length);
  });

  it('starts before every possible digest, an all-zero one included', () => {
    const db = new DatabaseSync(':memory:');
    cleanups.push(() => db.close());
    db.exec(INVENTORY_V1_DDL);
    const insert = db.prepare('INSERT INTO rfc64_finalized_private_placement_repairs_v1 VALUES (?, ?)');
    for (const byte of [0xff, 0x00, 0x7f]) insert.run(Buffer.alloc(32, byte), '{}');
    const page = db.prepare(INVENTORY_V1_STATEMENT_SQL.listFinalizedPrivatePlacementRepairs);
    const first = (after: Uint8Array | null) => page.all({ after, limit: 2 })
      .map((row) => (row.repair_digest as Uint8Array)[0]);
    expect(first(null)).toEqual([0x00, 0x7f]);
    expect(first(Buffer.alloc(32, 0x7f))).toEqual([0xff]);
  });

  it('keeps every marker that stays, takes in one written ahead of the cursor and leaves out one deleted ahead of it', async () => {
    const all = markersV1(804);
    const writtenBehind = all[3]!;
    // Two of them, so that the number of rows behind the cursor changes too.
    const deletedBehind = [all[5]!, all[7]!];
    const [deletedAhead, writtenAhead] = [all[500]!, all[600]!];
    const before = all.filter((marker) => marker !== writtenBehind && marker !== writtenAhead);
    const { store } = await openedWith(before);
    const watch = watchReads();
    const acted = watch.afterRead(1, async () => {
      expect(watch.reads).toHaveLength(1);
      await store.put(writtenBehind);
      await store.put(writtenAhead);
      for (const marker of deletedBehind) await store.delete(marker);
      await store.delete(deletedAhead);
    });
    const listed = await store.listAsync(signal());
    await acted;
    expect(listed.map(digestOf)).toEqual(all
      .filter((marker) => marker !== writtenBehind && marker !== deletedAhead).map(digestOf));
    const next = await store.listAsync(signal());
    expect(next.map(digestOf)).toEqual(all
      .filter((marker) => !deletedBehind.includes(marker) && marker !== deletedAhead).map(digestOf));
  });

  it('stops at an abort between two pages, and the next listing still knows what the last whole one decoded', async () => {
    const { store } = await openedWith(markersV1(700));
    const whole = await store.listAsync(signal());
    const watch = watchReads();
    const controller = new AbortController();
    const acted = watch.afterRead(1, () => controller.abort(new Error('the owner closes')));
    await expect(store.listAsync(controller.signal)).rejects.toThrow('the owner closes');
    await acted;
    await watch.turns(10);
    expect(watch.rowCounts()).toEqual([PAGE_ROWS]);
    const next = await store.listAsync(signal());
    expect(next).toHaveLength(700);
    expect(next.every((marker, index) => marker === whole[index])).toBe(true);
  });

  it('rejects when the store closes between two pages', async () => {
    const { inventory, store } = await openedWith(markersV1(700));
    const watch = watchReads();
    const acted = watch.afterRead(1, () => inventory.close());
    await expect(store.listAsync(signal())).rejects.toThrow(/closed/);
    await acted;
    await watch.turns(10);
    expect(watch.rowCounts()).toEqual([PAGE_ROWS]);
  });

  it('rejects when the store reopens between two pages, and lists everything afterwards', async () => {
    const markers = markersV1(700);
    const { store } = await openedWith(markers);
    const watch = watchReads();
    const acted = watch.afterRead(1, () => {
      // One read of another caller outlasts the statement budget: the store reopens itself.
      let late = 0;
      const now = performance.now.bind(performance);
      const clock = vi.spyOn(performance, 'now').mockImplementation(() => now() + late);
      const get = StatementSync.prototype.get;
      const slow = vi.spyOn(StatementSync.prototype, 'get').mockImplementationOnce(function (this: StatementSync, ...args: unknown[]) {
        late = 11_000;
        return Reflect.apply(get, this, args);
      } as typeof get);
      try {
        expect(() => store.readFailure(markers[0]!)).toThrow(/latency budget/);
      } finally { slow.mockRestore(); clock.mockRestore(); }
    });
    await expect(store.listAsync(signal())).rejects.toMatchObject({
      code: 'candidate-database-error', message: expect.stringContaining('interrupted by a store reopen'),
    });
    await acted;
    expect(watch.rowCounts()).toEqual([PAGE_ROWS]);
    expect((await store.listAsync(signal())).map(digestOf)).toEqual(markers.map(digestOf));
  });
});

describe('a supervisor pass over a listing in pages', () => {
  /** A supervisor over a real store whose markers in `parked` wait for an operator. */
  async function supervised(markers: readonly Marker[], parked: readonly Marker[]) {
    const { store } = await openedWith(markers);
    store.writeFailures(parked.map((repair) => ({ repair, state: PARKED })));
    const state = { active: true };
    const attempts: string[] = [];
    const resets: number[] = [];
    const owner = new Rfc64SwmCatalogProjectionOwnerV1({
      resolvePartition: () => ({ retryIntervalMs: 0, track2Policies: [], track2Targets: [], recoveryProviderPeerIds: [] }) as never,
      listDurableInventoryScopes: () => [], listLocalAuthorAddresses: () => [], acceptsPublicRootLane: () => true,
      readFinalizedPlacementAuthority: () => pinnedPrivatePlacementAuthorityV1(PINNED, state.active),
      readRepairObservation: () => ({ kind: 'inactive' }),
      listFinalizedPrivateRepairs: () => store.list(),
      listFinalizedPrivateRepairsAsync: (abort) => store.listAsync(abort),
      readPrivateFailure: (repair) => store.readFailure(repair),
      writePrivateFailures: (entries) => { resets.push(entries.length); store.writeFailures(entries); },
      repairFinalizedPrivatePlacement: admittedPlacement(async (repair) => {
        attempts.push(digestOf(repair));
        await store.delete(repair);
      }),
      reconcile: async () => null, warn: () => {},
    });
    cleanups.push(() => owner.close());
    return { store, owner, state, attempts, resets,
      queue: () => owner.status()!.finalizedPrivatePlacement };
  }

  it('attempts a marker that is written and requested behind the cursor, and releases its waiter only then', async () => {
    const all = markersV1(701);
    const late = all[2]!;
    const parked = all.filter((marker) => marker !== late);
    const f = await supervised(parked, parked);
    const watch = watchReads();
    let attemptsAtRelease: string[] | undefined;
    const acted = watch.afterRead(1, async () => {
      await f.store.put(late);
      const request = f.owner.requestFinalizedPrivate({ repair: late, ctx, observer: {
        cooldownSkipped: () => {}, released: () => { attemptsAtRelease ??= [...f.attempts]; },
      } });
      expect(request.accepted).toBe(true);
    });
    f.owner.start(ctx);
    await acted;
    await f.owner.whenIdle();
    // The first pass did not list it: its request got it a second one.
    expect(watch.rowCounts().slice(0, 6)).toEqual([256, 256, 188, 256, 256, 189]);
    expect(f.attempts).toEqual([digestOf(late)]);
    expect(attemptsAtRelease).toEqual([digestOf(late)]);
    expect(f.queue()).toMatchObject({ waiters: 0, failures: { parkedMarkers: 700 } });
    expect(f.store.list().map(digestOf)).toEqual(parked.map(digestOf));
  });

  it('attempts a known marker that is deleted ahead of the cursor and stored again behind it, without its old failure', async () => {
    const all = markersV1(700);
    const again = all[300]!;
    const f = await supervised(all, all);
    f.owner.start(ctx);
    await f.owner.whenIdle();
    expect(f.attempts).toEqual([]);
    const watch = watchReads();
    const deleted = watch.afterRead(1, () => f.store.delete(again));
    const acted = watch.afterRead(2, async () => {
      await f.store.put(again);
      expect(f.owner.requestFinalizedPrivate({ repair: again, ctx }).accepted).toBe(true);
    });
    f.owner.start(ctx);
    await Promise.all([deleted, acted]);
    await f.owner.whenIdle();
    expect(watch.rowCounts().slice(0, 6)).toEqual([256, 256, 187, 256, 256, 188]);
    expect(f.attempts).toEqual([digestOf(again)]);
    expect(f.queue()).toMatchObject({ waiters: 0, failures: { parkedMarkers: 699 } });
  });

  it('neither attempts nor keeps a marker that is deleted ahead of the cursor', async () => {
    const all = markersV1(700);
    const [gone, owed] = [all[600]!, all[601]!];
    const f = await supervised(all, all.filter((marker) => marker !== gone && marker !== owed));
    const watch = watchReads();
    const acted = watch.afterRead(1, () => f.store.delete(gone));
    f.owner.start(ctx);
    await acted;
    await f.owner.whenIdle();
    expect(f.attempts).toEqual([digestOf(owed)]);
    expect(f.queue()).toMatchObject({ depth: 699, pending: 698, failures: { failedMarkers: 698 } });
    expect(f.store.list().map(digestOf)).toEqual(all
      .filter((marker) => marker !== gone && marker !== owed).map(digestOf));
    expect(f.store.readFailure(gone)).toBeNull();
  });

  it.each(['first', 'second'])('resets the parked markers of every page in one batch when their lane goes and comes back during the %s listing', async (which) => {
    const all = markersV1(700);
    const f = await supervised(all, all);
    if (which === 'second') {
      f.owner.start(ctx);
      await f.owner.whenIdle();
    }
    const watch = watchReads();
    const acted = watch.afterRead(1, () => {
      for (const active of [false, true]) {
        f.state.active = active;
        f.owner.observeLaneAvailability(BACKLOG_GRAPH);
      }
      expect(f.resets).toEqual([]);
    });
    f.owner.start(ctx);
    await acted;
    await f.owner.whenIdle();
    expect(f.resets).toEqual([700]);
    expect(new Set(f.attempts).size).toBe(700);
    expect(f.store.list()).toEqual([]);
  });

  it('ends the listing between two pages when the supervisor closes, without an attempt', async () => {
    const all = markersV1(700);
    const f = await supervised(all, []);
    const watch = watchReads();
    let closed: Promise<void> | undefined;
    const acted = watch.afterRead(1, () => { closed = f.owner.close(); });
    f.owner.start(ctx);
    await acted;
    await closed;
    await watch.turns(10);
    expect(watch.rowCounts()).toEqual([PAGE_ROWS]);
    expect(f.attempts).toEqual([]);
    expect(f.store.list()).toHaveLength(700);
  });
});
