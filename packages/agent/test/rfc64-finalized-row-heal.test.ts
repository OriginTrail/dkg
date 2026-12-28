/**
 * GH#3134 — the sweep of an author's SWM inventory removes only rows whose asset is finalized at
 * or above the row's version and whose shared-memory head is gone, or whose share has expired, and counts a head as swept only
 * once it examined every row of it.
 */
import {
  MemoryLayer,
  createGraphKnowledgeAssetScope,
  knowledgeAssetLayerGraphUri,
  type ContextGraphIdV1,
  type EvmAddressV1,
  type SwmAuthorInventoryRowV1,
  type SwmAuthorInventorySnapshotV1,
} from '@origintrail-official/dkg-core';
import {
  generateGraphKnowledgeAssetMetadata,
  storeKnowledgeAssetOperationPublicQuads,
  storeKnowledgeAssetWorkspaceHead,
} from '@origintrail-official/dkg-publisher';
import { BlazegraphStore, GraphManager, OxigraphStore, StorePriorityScheduler, type Quad, type TripleStore } from '@origintrail-official/dkg-storage';
import { describe, expect, it, vi } from 'vitest';
import { setImmediate } from 'node:timers/promises';
import { startOxigraphSparqlEndpoint } from '../../storage/test/helpers/oxigraph-sparql-endpoint.js';

import type { ExpiredInventoryRowsV1 } from '../src/internal/expired-inventory-row.js';
import {
  FINALIZED_ROW_RESWEEP_INTERVAL_MS_V1,
  type FinalizedRowRemovalOutcomeV1,
  finalizedRowHealCountsV1,
  healFinalizedSwmInventoryRowsV1,
} from '../src/internal/finalized-row-heal.js';

const AUTHOR = `0x${'1a'.repeat(20)}` as EvmAddressV1;
const CONTEXT_GRAPH_ID = `${AUTHOR}/finalized-row-heal` as ContextGraphIdV1;
const QUADS: readonly Quad[] = [{
  subject: 'https://example.org/asset',
  predicate: 'https://schema.org/name',
  object: '"Asset"',
  graph: '',
}];

describe('the sweep of rows of finalized assets (GH#3134)', () => {
  it('removes a finalized row whose shared-memory head is gone, and keeps the rows its guards protect', async () => {
    const store = new OxigraphStore();
    const retired = row(1n, '1');
    await finalize(store, retired, '1');
    const live = row(2n, '1');
    await finalize(store, live, '1');
    await shareCopy(store, live);
    const newer = row(3n, '2');
    await finalize(store, newer, '1');
    const unfinalized = row(4n, '1');
    const inventory = fakeInventory([retired, live, newer, unfinalized]);

    await expect(healFinalizedSwmInventoryRowsV1(inventory, sweep(store, inventory))).resolves.toBe(1);
    expect(inventory.removed).toEqual([retired.kaUal]);
    expect(inventory.current.rows).toEqual([live, newer, unfinalized]);
    expect(finalizedRowHealCountsV1(inventory)).toEqual({ finalizedRowHealPasses: 1, finalizedRowsHealed: 1 });
  });

  it('lets the row of an earlier version go in a finalized private lane too, as the verified copy is of the newer one', async () => {
    const store = new OxigraphStore();
    // An update of a published asset brings no row of its own.
    const [placed, updated, updateStillShared, versionStillShared] = [row(1n, '1'), row(2n, '1'), row(3n, '1'), row(4n, '1')];
    await finalize(store, placed, '1');
    for (const asset of [updated, updateStillShared, versionStillShared]) await finalize(store, asset, '2');
    await shareCopy(store, row(3n, '2'));
    await shareCopy(store, versionStillShared);
    const inventory = fakeInventory([placed, updated, updateStillShared, versionStillShared]);

    await expect(healFinalizedSwmInventoryRowsV1(inventory, { ...sweep(store, inventory), keepsFinalizedRows: true })).resolves.toBe(2);
    expect(inventory.current.rows).toEqual([placed, versionStillShared]);
  });

  it('leaves a row that another commit adds while it waits on a removal to the next attempt, on the newer head', async () => {
    const store = new OxigraphStore();
    const first = row(1n, '1');
    const added = row(2n, '1');
    await finalize(store, first, '1');
    await finalize(store, added, '1');
    const inventory = fakeInventory([first]);
    let release!: () => void;
    inventory.holdRemoval(first.kaUal, new Promise<void>((resolve) => { release = resolve; }), () => {
      // Another observer commits a row while the sweep waits on the first removal.
      inventory.commit([...inventory.current.rows, added]);
      release();
    });

    // One pass over the snapshot it was given: the added row is on a head it never saw.
    await expect(healFinalizedSwmInventoryRowsV1(inventory, sweep(store, inventory))).resolves.toBe(1);
    expect(inventory.current.rows).toEqual([added]);
    // The caller's next attempt reads that newer head, which counts as not swept, and the row goes.
    await expect(healFinalizedSwmInventoryRowsV1(inventory, sweep(store, inventory))).resolves.toBe(1);
    expect(inventory.current.rows).toEqual([]);
    expect(finalizedRowHealCountsV1(inventory)).toEqual({ finalizedRowHealPasses: 2, finalizedRowsHealed: 2 });
  });

  it('sweeps an unchanged head again a minute later, once its asset has been finalized meanwhile', async () => {
    const store = new OxigraphStore();
    // The shared copy is gone, and the asset has no verified copy yet.
    const waiting = row(1n, '1');
    const inventory = fakeInventory([waiting]);
    let clock = 1_000_000;
    const at = { now: () => clock };

    await expect(healFinalizedSwmInventoryRowsV1(inventory, { ...sweep(store, inventory), ...at })).resolves.toBe(0);
    expect(inventory.current.rows).toEqual([waiting]);
    // Its verified copy arrives; the inventory does not change.
    await finalize(store, waiting, '1');
    clock += FINALIZED_ROW_RESWEEP_INTERVAL_MS_V1 - 1;
    await expect(healFinalizedSwmInventoryRowsV1(inventory, { ...sweep(store, inventory), ...at })).resolves.toBe(0);
    expect(inventory.current.rows).toEqual([waiting]);
    clock += 1;
    await expect(healFinalizedSwmInventoryRowsV1(inventory, { ...sweep(store, inventory), ...at })).resolves.toBe(1);
    expect(inventory.current.rows).toEqual([]);
    expect(finalizedRowHealCountsV1(inventory)).toEqual({ finalizedRowHealPasses: 2, finalizedRowsHealed: 1 });
  });

  it('doubles the pause up to an hour while an unchanged head has nothing to take out', async () => {
    const store = new OxigraphStore();
    const inventory = fakeInventory([row(1n, '1')]);
    let clock = 1_000_000;
    const passesAfter = async (minutes: number) => {
      clock += minutes * 60_000;
      await healFinalizedSwmInventoryRowsV1(inventory, { ...sweep(store, inventory), now: () => clock });
      return finalizedRowHealCountsV1(inventory)!.finalizedRowHealPasses;
    };
    const passes = [];
    for (const minutes of [0, 1, 1, 1, 3, 1, 8, 16, 32, 59, 1, 60]) passes.push(await passesAfter(minutes));
    expect(passes).toEqual([1, 2, 2, 3, 3, 4, 5, 6, 7, 7, 8, 9]);
    // Another head is swept at once, and starts with the short pause.
    inventory.commit([row(2n, '1')]);
    expect([await passesAfter(0), await passesAfter(1)]).toEqual([10, 11]);
  });

  it('tries a removal that failed again at the next sweep of the same head', async () => {
    const store = new OxigraphStore();
    const stale = row(1n, '1');
    await finalize(store, stale, '1');
    const inventory = fakeInventory([stale]);
    // The author's signer is briefly unavailable.
    inventory.failNextRemoval(stale.kaUal);

    await expect(healFinalizedSwmInventoryRowsV1(inventory, sweep(store, inventory))).resolves.toBe(0);
    expect(inventory.current.rows).toEqual([stale]);
    // It is back: the unchanged head is swept again, and the row goes.
    await expect(healFinalizedSwmInventoryRowsV1(inventory, sweep(store, inventory))).resolves.toBe(1);
    expect(inventory.current.rows).toEqual([]);
    expect(finalizedRowHealCountsV1(inventory)).toEqual({ finalizedRowHealPasses: 2, finalizedRowsHealed: 1 });
  });
  it('does not credit an already-removed row and memoizes the successfully examined head', async () => {
    const store = new OxigraphStore(), stale = row(1n, '1');
    await finalize(store, stale, '1');
    const inventory = fakeInventory([stale]);
    const input = { ...sweep(store, inventory), removeRow: vi.fn(async (target: Readonly<SwmAuthorInventoryRowV1>) => {
      await inventory.removeRow(target); // A competing exact removal wins first.
      return inventory.removeRow(target);
    }) };
    try {
      expect(await healFinalizedSwmInventoryRowsV1(inventory, input)).toBe(0);
      expect(inventory.current.rows).toEqual([]);
      expect(await healFinalizedSwmInventoryRowsV1(inventory, input)).toBe(0);
      expect(input.removeRow).toHaveBeenCalledOnce();
      expect(finalizedRowHealCountsV1(inventory)).toEqual({ finalizedRowHealPasses: 1, finalizedRowsHealed: 0 });
    } finally { await store.close(); }
  });

  it('rejects an invalid runtime removal result without memoizing the head as swept', async () => {
    const store = new OxigraphStore(), stale = row(1n, '1');
    await finalize(store, stale, '1');
    const inventory = fakeInventory([stale]);
    try {
      // A runtime callback can violate its TypeScript contract; it must not certify completion.
      await expect(healFinalizedSwmInventoryRowsV1(inventory, { ...sweep(store, inventory),
        removeRow: async () => 'invalid' as FinalizedRowRemovalOutcomeV1,
      })).rejects.toThrow('Unexpected finalized-row removal outcome');
      expect(inventory.current.rows).toEqual([stale]);
      expect(await healFinalizedSwmInventoryRowsV1(inventory, sweep(store, inventory))).toBe(1);
      expect(finalizedRowHealCountsV1(inventory)).toEqual({ finalizedRowHealPasses: 2, finalizedRowsHealed: 1 });
    } finally { await store.close(); }
  });

  it('bounds concurrent eligibility reads and serializes exact removals in snapshot order', async () => {
    const store = new OxigraphStore();
    const rows = Array.from({ length: 20 }, (_, i) => row(BigInt(i + 1), '1'));
    for (const asset of rows) await finalize(store, asset, '1');
    const inventory = fakeInventory(rows);
    let activeReads = 0, maxReads = 0, readCalls = 0;
    let releaseReads!: () => void, releaseRemoval!: () => void, enteredRemoval!: () => void;
    const reads = new Promise<void>(resolve => { releaseReads = resolve; });
    const removal = new Promise<void>(resolve => { releaseRemoval = resolve; });
    const entered = new Promise<void>(resolve => { enteredRemoval = resolve; });
    const query = store.query.bind(store);
    vi.spyOn(store, 'query').mockImplementation(async (sparql, options) => {
      if (!sparql.includes('SELECT ?predicate ?object')) return query(sparql, options);
      readCalls++; activeReads++; maxReads = Math.max(maxReads, activeReads);
      try { await reads; return await query(sparql, options); } finally { activeReads--; }
    });
    let activeRemovals = 0, maxRemovals = 0, removalCalls = 0;
    const result = healFinalizedSwmInventoryRowsV1(inventory, { ...sweep(store, inventory), removeRow: async target => {
      removalCalls++; activeRemovals++; maxRemovals = Math.max(maxRemovals, activeRemovals);
      try {
        if (removalCalls === 1) { enteredRemoval(); await removal; }
        return await inventory.removeRow(target);
      } finally { activeRemovals--; }
    } }).then(value => ({ value }), error => ({ error }));
    try {
      await expect.poll(() => activeReads).toBe(8);
      expect(readCalls).toBe(8); expect(inventory.removed).toEqual([]);
      releaseReads(); await entered;
      expect(removalCalls).toBe(1); expect(activeRemovals).toBe(1);
      releaseRemoval(); expect(await result).toEqual({ value: 20 });
      expect(maxReads).toBe(8); expect(maxRemovals).toBe(1);
      expect(inventory.removed).toEqual(rows.map(asset => asset.kaUal));
    } finally { releaseReads(); releaseRemoval(); await result; await store.close(); }
  });

  it('heals eight retired rows through an HTTP scheduler with a one-entry queue', async () => {
    const endpoint = await startOxigraphSparqlEndpoint();
    const scheduler = new StorePriorityScheduler({ maxConcurrent: 4, queueLimits: 1 });
    const store = new BlazegraphStore(endpoint.queryEndpoint, { isolatedScheduler: scheduler });
    const rows = Array.from({ length: 8 }, (_, i) => row(BigInt(i + 1), '1'));
    const inventory = fakeInventory(rows);
    const fetch = globalThis.fetch;
    let delayed = 0;
    try {
      for (const asset of rows) await finalize(store, asset, '1');
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (...args) => {
        if (String(args[0]) === endpoint.queryEndpoint) {
          delayed++;
          await new Promise(resolve => setTimeout(resolve, 15));
        }
        return fetch(...args);
      });
      expect(store.getPressureSnapshot().backgroundInflightLimit).toBeLessThan(8);
      await expect(healFinalizedSwmInventoryRowsV1(inventory, sweep(store, inventory))).resolves.toBe(8);
      expect(delayed).toBeGreaterThan(8);
      expect(inventory.removed).toEqual(rows.map(asset => asset.kaUal));
      expect(scheduler.snapshot).toMatchObject({ normalInflight: 0, backgroundInflight: 0, normalQueued: 0, backgroundQueued: 0 });
    } finally { vi.restoreAllMocks(); await store.close(); await endpoint.close(); }
  });

  it('drains a cancelled eligibility batch without starting more reads or deleting any row', async () => {
    const store = new OxigraphStore();
    const rows = Array.from({ length: 20 }, (_, i) => row(BigInt(i + 1), '1'));
    for (const asset of rows) await finalize(store, asset, '1');
    const inventory = fakeInventory(rows), abort = new AbortController(), reason = new Error('stop sweep');
    let reads = 0, active = 0, settled = false;
    const releases: Array<() => void> = [];
    const query = store.query.bind(store);
    vi.spyOn(store, 'query').mockImplementation(async (sparql, options) => {
      reads++; active++;
      try {
        await new Promise<void>(resolve => { releases.push(resolve); });
        return await query(sparql, options);
      } finally { active--; }
    });
    const result = healFinalizedSwmInventoryRowsV1(inventory, { ...sweep(store, inventory), signal: abort.signal })
      .then(value => ({ value }), error => ({ error })).finally(() => { settled = true; });
    try {
      await expect.poll(() => active).toBe(8);
      abort.abort(reason);
      releases[0]!();
      await expect.poll(() => active).toBe(7);
      await setImmediate(); // Let rejection handlers run while the other seven reads stay blocked.
      expect(settled).toBe(false);
      for (const release of releases) release();
      expect(await result).toEqual({ error: reason });
      expect(active).toBe(0); expect(reads).toBe(8); expect(inventory.removed).toEqual([]);
      expect(finalizedRowHealCountsV1(inventory)).toEqual({ finalizedRowHealPasses: 1, finalizedRowsHealed: 0 });
      vi.restoreAllMocks();
      // Cancellation must not memoize the unchanged head as swept.
      expect(await healFinalizedSwmInventoryRowsV1(inventory, sweep(store, inventory))).toBe(20);
    } finally { for (const release of releases) release(); await result; await store.close(); }
  });

  it('rechecks a batched candidate whose shared copy returns while an earlier removal waits', async () => {
    const store = new OxigraphStore();
    const first = row(1n, '1'), restored = row(2n, '1');
    await finalize(store, first, '1'); await finalize(store, restored, '1');
    const inventory = fakeInventory([first, restored]);
    try {
      const removed = await healFinalizedSwmInventoryRowsV1(inventory, { ...sweep(store, inventory), removeRow: async target => {
        if (target === first) await shareCopy(store, restored);
        return inventory.removeRow(target);
      } });
      expect(removed).toBe(1); expect(inventory.current.rows).toEqual([restored]);
      expect(inventory.removed).toEqual([first.kaUal]);
    } finally { await store.close(); }
  });

  describe('and rows of expired shares', () => {
    const expiredRows = (due: readonly SwmAuthorInventoryRowV1[], isGone: ExpiredInventoryRowsV1['isGone'] = async () => true) => {
      const asked: string[] = [];
      return { asked, isDue: (target: SwmAuthorInventoryRowV1) => due.includes(target),
        isGone: async (target: SwmAuthorInventoryRowV1) => { asked.push(target.kaUal); return isGone(target); } };
    };

    it('removes them together with the finalized ones, and reads nothing more for a share whose time is not up', async () => {
      const store = new OxigraphStore();
      const [finalized, expired, fresh] = [row(1n, '1'), row(2n, '1'), row(3n, '1')];
      await finalize(store, finalized, '1');
      const inventory = fakeInventory([finalized, expired, fresh]);
      const rule = expiredRows([expired]);
      expect(await healFinalizedSwmInventoryRowsV1(inventory, { ...sweep(store, inventory), expired: rule })).toBe(2);
      expect(inventory.current.rows).toEqual([fresh]);
      // Once for the batch and once right before the removal.
      expect(rule.asked).toEqual([expired.kaUal, expired.kaUal]);
    });

    it('removes the newer version of a published asset when only that version expired', async () => {
      const store = new OxigraphStore();
      const edited = row(1n, '2');
      await finalize(store, edited, '1');
      const inventory = fakeInventory([edited]);
      expect(await healFinalizedSwmInventoryRowsV1(inventory, { ...sweep(store, inventory), expired: expiredRows([edited]) })).toBe(1);
    });

    it('keeps the finalized rows of a finalized private lane, and removes only the expired ones there', async () => {
      const store = new OxigraphStore();
      const [finalized, old, expired] = [row(1n, '1'), row(2n, '1'), row(3n, '1')];
      await finalize(store, finalized, '1');
      await finalize(store, old, '1');
      const inventory = fakeInventory([finalized, old, expired]);
      expect(await healFinalizedSwmInventoryRowsV1(inventory, {
        ...sweep(store, inventory), keepsFinalizedRows: true, expired: expiredRows([]),
      })).toBe(0);
      expect(await healFinalizedSwmInventoryRowsV1({}, {
        ...sweep(store, inventory), keepsFinalizedRows: true, expired: expiredRows([old, expired]),
      })).toBe(1);
      expect(inventory.current.rows).toEqual([finalized, old]);
    });

    it('removes the expired rows of a part together, and does not count its head as swept', async () => {
      const store = new OxigraphStore();
      const [expired, inUse, another, stale] = [row(1n, '1'), row(2n, '1'), row(3n, '1'), row(4n, '1')];
      await finalize(store, stale, '1');
      const inventory = fakeInventory([expired, inUse, another, stale]);
      const input = { ...sweep(store, inventory), expired: expiredRows([expired, inUse, another], async target => target !== inUse) };
      const removePart = vi.fn(async (part: readonly unknown[]) => part.length);
      expect(await healFinalizedSwmInventoryRowsV1(inventory, {
        ...input, snapshot: { ...inventory.current, rows: [expired, inUse, another] }, removePart,
      })).toBe(2);
      expect(removePart.mock.calls).toEqual([[[expired, another]]]);
      expect(finalizedRowHealCountsV1(inventory)).toEqual({ finalizedRowHealPasses: 1, finalizedRowsHealed: 2 });
      // The same head, with all its rows: they are looked at.
      expect(await healFinalizedSwmInventoryRowsV1(inventory, input)).toBe(3);
      expect(inventory.current.rows).toEqual([inUse]);
    });

    it('keeps the rows of a part whose share is published or comes back while the others are looked at', async () => {
      const store = new OxigraphStore();
      const [published, back, going, last] = [row(1n, '1'), row(2n, '1'), row(9n, '1'), row(10n, '1')];
      // Six that stay in any case, so that the last two are looked at after the first two.
      const inUse = [3n, 4n, 5n, 6n, 7n, 8n].map((n) => row(n, '1'));
      // Its verified copy is there, so only a shared copy keeps the row.
      await finalize(store, back, '1');
      const all = [published, back, ...inUse, going, last];
      const inventory = fakeInventory(all);
      let publishing = false;
      const expired = expiredRows(all, async (target) => {
        if (target === last && !publishing) {
          publishing = true;
          await shareCopy(store, back);
        }
        return !inUse.includes(target as never) && (target !== published || !publishing);
      });
      const removePart = vi.fn(async (part: readonly unknown[]) => part.length);
      expect(await healFinalizedSwmInventoryRowsV1(inventory, { ...sweep(store, inventory), expired, removePart })).toBe(2);
      expect(removePart.mock.calls).toEqual([[[going, last]]]);
    });

    it('keeps a row whose share comes back while another removal waits', async () => {
      const store = new OxigraphStore();
      const [first, again] = [row(1n, '1'), row(2n, '1')];
      const inventory = fakeInventory([first, again]);
      let sharedAgain = false;
      const rule = expiredRows([first, again], async target => target === first || !sharedAgain);
      expect(await healFinalizedSwmInventoryRowsV1(inventory, { ...sweep(store, inventory), expired: rule, removeRow: async (target) => {
        sharedAgain = true;
        return inventory.removeRow(target);
      } })).toBe(1);
      expect(inventory.current.rows).toEqual([again]);
    });

    it('removes nothing while the store is busy, and tries the same head again', async () => {
      const store = new OxigraphStore();
      const expired = row(1n, '1');
      const inventory = fakeInventory([expired]);
      const busy = expiredRows([expired], async () => { throw new Error('the store is busy'); });
      await expect(healFinalizedSwmInventoryRowsV1(inventory, { ...sweep(store, inventory), expired: busy })).rejects.toThrow('the store is busy');
      expect(inventory.removed).toEqual([]);
      expect(await healFinalizedSwmInventoryRowsV1(inventory, { ...sweep(store, inventory), expired: expiredRows([expired]) })).toBe(1);
    });
  });
});

function row(kaNumber: bigint, assertionVersion: string): SwmAuthorInventoryRowV1 {
  return Object.freeze({
    assertionCoordinate: `asset-${kaNumber}`,
    assertionVersion,
    kaUal: `did:dkg:otp:20430/${AUTHOR}/${kaNumber}`,
    shareOperationId: `share-${kaNumber}-${assertionVersion}`,
    sealDigest: `0x${kaNumber.toString(16).padStart(64, '0')}`,
  }) as unknown as SwmAuthorInventoryRowV1;
}

/** The asset's confirmed VM metadata at `version`, as a finalization stores it. */
async function finalize(store: TripleStore, asset: SwmAuthorInventoryRowV1, version: string): Promise<void> {
  const vmGraph = knowledgeAssetLayerGraphUri(
    CONTEXT_GRAPH_ID,
    MemoryLayer.VerifiableMemory,
    createGraphKnowledgeAssetScope(asset.kaUal, version),
  );
  await store.insert([
    ...QUADS.map((quad) => ({ ...quad, graph: vmGraph })),
    ...generateGraphKnowledgeAssetMetadata({
      contextGraphId: CONTEXT_GRAPH_ID,
      ual: asset.kaUal,
      merkleRoot: new Uint8Array(32).fill(7),
      publisherPeerId: 'curator-publisher',
      accessPolicy: 'public',
      allowedPeers: [],
      timestamp: new Date('2026-10-15T10:00:00.000Z'),
      assertionVersion: version,
      authorAddress: AUTHOR,
      publicTripleCount: QUADS.length,
      privateTripleCount: 0,
      assertionGraph: vmGraph,
    }, {
      status: 'confirmed',
      confirmation: {
        kind: 'finalized-materialization',
        provenance: { batchId: 1n, materializedVersion: { blockNumber: 124, txIndex: 0 } },
      },
    }),
  ]);
}

/** The asset's live shared-memory copy at its row's version. */
async function shareCopy(store: OxigraphStore, asset: SwmAuthorInventoryRowV1): Promise<void> {
  const graphManager = new GraphManager(store);
  await storeKnowledgeAssetOperationPublicQuads({
    store,
    graphManager,
    contextGraphId: CONTEXT_GRAPH_ID,
    shareOperationId: asset.shareOperationId,
    kaUal: asset.kaUal,
    assertionVersion: asset.assertionVersion,
    quads: QUADS,
    privateTripleCount: 0,
    publisherPeerId: 'member-peer',
    accessPolicy: 'public',
    agentAddress: AUTHOR,
    timestamp: new Date('2026-10-15T09:00:00.000Z'),
  });
  await storeKnowledgeAssetWorkspaceHead({
    store,
    graphManager,
    contextGraphId: CONTEXT_GRAPH_ID,
    kaUal: asset.kaUal,
    assertionVersion: asset.assertionVersion,
    shareOperationId: asset.shareOperationId,
  });
}

/** An author's inventory whose head moves with every commit, and whose removals can be held. */
function fakeInventory(rows: readonly SwmAuthorInventoryRowV1[]) {
  let heads = 0;
  const held = new Map<string, Readonly<{ until: Promise<void>; meanwhile: () => void }>>();
  const failing = new Set<string>();
  const inventory = {
    current: snapshotOf(rows, heads),
    removed: [] as string[],
    commit(next: readonly SwmAuthorInventoryRowV1[]) {
      heads += 1;
      inventory.current = snapshotOf(next, heads);
    },
    holdRemoval(kaUal: string, until: Promise<void>, meanwhile: () => void) {
      held.set(kaUal, { until, meanwhile });
    },
    failNextRemoval(kaUal: string) {
      failing.add(kaUal);
    },
    async removeRow(target: Readonly<SwmAuthorInventoryRowV1>): Promise<'removed' | 'missing' | 'failed'> {
      if (failing.delete(target.kaUal)) return 'failed';
      const hold = held.get(target.kaUal);
      if (hold !== undefined) {
        held.delete(target.kaUal);
        hold.meanwhile();
        await hold.until;
      }
      if (!inventory.current.rows.includes(target as SwmAuthorInventoryRowV1)) return 'missing' as const;
      inventory.removed.push(target.kaUal);
      inventory.commit(inventory.current.rows.filter((candidate) => candidate !== target));
      return 'removed' as const;
    },
  };
  return inventory;
}

function snapshotOf(rows: readonly SwmAuthorInventoryRowV1[], head: number): SwmAuthorInventorySnapshotV1 {
  return Object.freeze({
    head: Object.freeze({ objectDigest: `0x${head.toString(16).padStart(64, '0')}` }),
    rows: Object.freeze([...rows]),
  }) as unknown as SwmAuthorInventorySnapshotV1;
}

function sweep(store: TripleStore, inventory: ReturnType<typeof fakeInventory>) {
  return {
    store,
    contextGraphId: CONTEXT_GRAPH_ID,
    authorAddress: AUTHOR,
    snapshot: inventory.current,
    removeRow: (target: Readonly<SwmAuthorInventoryRowV1>) => inventory.removeRow(target),
  };
}
