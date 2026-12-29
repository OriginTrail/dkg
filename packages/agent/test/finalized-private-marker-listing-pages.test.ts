// SPDX-License-Identifier: Apache-2.0
/**
 * GH#3134 — the supervisor's listing of finalized-private placement markers reads one page at a
 * time and gives the event loop a turn between two pages. It lists what one statement over the
 * whole table listed. These tests write, delete, abort, close and reopen between two pages of a
 * real store, and check what the supervisor makes of it.
 */
import { renameSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { DatabaseSync, StatementSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { Rfc64SwmCatalogProjectionOwnerV1 } from '../src/dkg-agent-rfc64-swm-catalog-projection-supervisor.js';
import { createMainThreadTimeSlice } from '../src/main-thread-time-slice.js';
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

// Every function stays real. One test takes the pauses between two rows away.
vi.mock('../src/main-thread-time-slice.js', { spy: true });

const PAGE_ROWS = 256;
const LISTING_SQL = INVENTORY_V1_STATEMENT_SQL.listFinalizedPrivatePlacementRepairs.trim();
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
  return { path, inventory, store: createRfc64FinalizedPrivatePlacementRepairStoreV1(inventory) };
}

/**
 * Records every listing statement with its row count and the turn of the event loop it ran in.
 * `atRead(n, act)` runs `act` as soon as the n-th of them has its rows, `afterRead(n, act)` in the
 * next turn. `acted()` waits for these actions, and fails at once if a read they wait for never came.
 */
function watchReads() {
  const reads: Array<{ rows: number; turn: number }> = [];
  const waiting = new Map<number, () => void>();
  const running: Promise<void>[] = [];
  let turn = 0;
  const all = StatementSync.prototype.all;
  vi.spyOn(StatementSync.prototype, 'all').mockImplementation(function (this: StatementSync, ...args: unknown[]) {
    const rows = Reflect.apply(all, this, args);
    if (this.sourceSQL.trim() === LISTING_SQL) {
      reads.push({ rows: rows.length, turn });
      setImmediate(() => { turn += 1; });
      waiting.get(reads.length)?.();
      waiting.delete(reads.length);
    }
    return rows;
  } as typeof all);
  const rowCounts = (): number[] => reads.map(({ rows }) => rows);
  return {
    reads,
    rowCounts,
    atRead: (count: number, act: () => void): void => { waiting.set(count, act); },
    afterRead: (count: number, act: () => void | Promise<void>): void => {
      waiting.set(count, () => {
        const run = new Promise<void>((resolve) => { setImmediate(resolve); }).then(act);
        run.catch(() => {}); // acted() reports it.
        running.push(run);
      });
    },
    acted: async (): Promise<void> => {
      expect([...waiting.keys()], `reads that never came, after reads of ${JSON.stringify(rowCounts())} rows`).toEqual([]);
      await Promise.all(running);
    },
    turns: async (count: number): Promise<void> => {
      for (let i = 0; i < count; i += 1) await new Promise((resolve) => setImmediate(resolve));
    },
  };
}

/** Runs `read`, whose first row outlasts the statement budget: the store then reopens itself. `meanwhile` runs before that. */
function slowly(read: () => unknown, meanwhile = (): void => {}): void {
  let late = 0;
  const now = performance.now.bind(performance);
  const clock = vi.spyOn(performance, 'now').mockImplementation(() => now() + late);
  const get = StatementSync.prototype.get;
  const slow = vi.spyOn(StatementSync.prototype, 'get').mockImplementationOnce(function (this: StatementSync, ...args: unknown[]) {
    late = 11_000;
    meanwhile();
    return Reflect.apply(get, this, args);
  } as typeof get);
  try { read(); } finally { slow.mockRestore(); clock.mockRestore(); }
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

  it('gives the event loop a turn between two pages, also when no row of a page gives one', async () => {
    const { store } = await openedWith(markersV1(300));
    const noPause = vi.fn(() => undefined);
    vi.mocked(createMainThreadTimeSlice).mockReturnValue(noPause);
    cleanups.push(() => vi.mocked(createMainThreadTimeSlice).mockReset());
    const watch = watchReads();
    watch.afterRead(1, () => { expect(watch.rowCounts()).toEqual([256]); });
    expect(await store.listAsync(signal())).toHaveLength(300);
    await watch.acted();
    expect(watch.rowCounts()).toEqual([256, 44]);
    expect(noPause).toHaveBeenCalledTimes(300);
  });

  it('lists one snapshot when it does not wait, whatever another connection commits between its pages', async () => {
    const markers = markersV1(300);
    const { path, store } = await openedWith(markers);
    const other = new DatabaseSync(path);
    cleanups.push(() => other.close());
    const deleted = markers[280]!;
    const watch = watchReads();
    watch.atRead(1, () => {
      const remove = other.prepare('DELETE FROM rfc64_finalized_private_placement_repairs_v1 WHERE repair_digest = ?');
      expect(remove.run(Buffer.from(digestOf(deleted), 'hex')).changes).toBe(1);
    });
    expect(store.list().map(digestOf)).toEqual(markers.map(digestOf));
    await watch.acted();
    expect(watch.rowCounts()).toEqual([256, 44]);
    expect(store.list().map(digestOf)).toEqual(markers.filter((marker) => marker !== deleted).map(digestOf));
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
    watch.afterRead(1, async () => {
      expect(watch.reads).toHaveLength(1);
      await store.put(writtenBehind);
      await store.put(writtenAhead);
      for (const marker of deletedBehind) await store.delete(marker);
      await store.delete(deletedAhead);
    });
    const listed = await store.listAsync(signal());
    await watch.acted();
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
    watch.afterRead(1, () => controller.abort(new Error('the owner closes')));
    await expect(store.listAsync(controller.signal)).rejects.toThrow('the owner closes');
    await watch.acted();
    await watch.turns(10);
    expect(watch.rowCounts()).toEqual([PAGE_ROWS]);
    const next = await store.listAsync(signal());
    expect(next).toHaveLength(700);
    expect(next.every((marker, index) => marker === whole[index])).toBe(true);
  });

  it('rejects when the store closes between two pages', async () => {
    const { inventory, store } = await openedWith(markersV1(700));
    const watch = watchReads();
    watch.afterRead(1, () => inventory.close());
    await expect(store.listAsync(signal())).rejects.toThrow(/closed/);
    await watch.acted();
    await watch.turns(10);
    expect(watch.rowCounts()).toEqual([PAGE_ROWS]);
  });

  it('lists every marker once when the store reopens between two pages', async () => {
    const markers = markersV1(700);
    const { store } = await openedWith(markers);
    const watch = watchReads();
    const close = vi.spyOn(DatabaseSync.prototype, 'close');
    watch.afterRead(1, () => {
      expect(() => slowly(() => store.readFailure(markers[0]!))).toThrow(/latency budget/);
      expect(watch.reads).toHaveLength(1);
      expect(close).toHaveBeenCalledOnce();
    });
    const listed = await store.listAsync(signal());
    await watch.acted();
    expect(watch.rowCounts()).toEqual([256, 256, 188]);
    expect(listed.map(digestOf)).toEqual(markers.map(digestOf));
  });

  it('rejects when the store cannot reopen between two pages', async () => {
    const markers = markersV1(700);
    const { path, store } = await openedWith(markers);
    const watch = watchReads();
    watch.afterRead(1, () => {
      const moveFile = () => renameSync(path, `${path}.away`);
      expect(() => slowly(() => store.readFailure(markers[0]!), moveFile)).toThrow(/reopen failed/);
      expect(watch.reads).toHaveLength(1);
    });
    await expect(store.listAsync(signal())).rejects.toThrow(/unavailable after failed verified reopen/);
    await watch.acted();
    expect(watch.rowCounts()).toEqual([256]);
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
    watch.afterRead(1, async () => {
      await f.store.put(late);
      const request = f.owner.requestFinalizedPrivate({ repair: late, ctx, observer: {
        cooldownSkipped: () => {}, released: () => { attemptsAtRelease ??= [...f.attempts]; },
      } });
      expect(request.accepted).toBe(true);
    });
    f.owner.start(ctx);
    await f.owner.whenIdle();
    await watch.acted();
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
    watch.afterRead(1, () => f.store.delete(again));
    watch.afterRead(2, async () => {
      await f.store.put(again);
      expect(f.owner.requestFinalizedPrivate({ repair: again, ctx }).accepted).toBe(true);
    });
    f.owner.start(ctx);
    await f.owner.whenIdle();
    await watch.acted();
    expect(watch.rowCounts().slice(0, 6)).toEqual([256, 256, 187, 256, 256, 188]);
    expect(f.attempts).toEqual([digestOf(again)]);
    expect(f.queue()).toMatchObject({ waiters: 0, failures: { parkedMarkers: 699 } });
  });

  it('neither attempts nor keeps a marker that is deleted ahead of the cursor', async () => {
    const all = markersV1(700);
    const [gone, owed] = [all[600]!, all[601]!];
    const f = await supervised(all, all.filter((marker) => marker !== gone && marker !== owed));
    const watch = watchReads();
    watch.afterRead(1, () => f.store.delete(gone));
    f.owner.start(ctx);
    await f.owner.whenIdle();
    await watch.acted();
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
    watch.afterRead(1, () => {
      for (const active of [false, true]) {
        f.state.active = active;
        f.owner.observeLaneAvailability(BACKLOG_GRAPH);
      }
      expect(f.resets).toEqual([]);
    });
    f.owner.start(ctx);
    await f.owner.whenIdle();
    await watch.acted();
    expect(f.resets).toEqual([700]);
    expect(new Set(f.attempts).size).toBe(700);
    expect(f.store.list()).toEqual([]);
  });

  it('ends the listing between two pages when the supervisor closes, without an attempt', async () => {
    const all = markersV1(700);
    const f = await supervised(all, []);
    const watch = watchReads();
    let closed: Promise<void> | undefined;
    watch.afterRead(1, () => { closed = f.owner.close(); });
    f.owner.start(ctx);
    await f.owner.whenIdle();
    await watch.acted();
    await closed;
    await watch.turns(10);
    expect(watch.rowCounts()).toEqual([PAGE_ROWS]);
    expect(f.attempts).toEqual([]);
    expect(f.store.list()).toHaveLength(700);
  });
});
