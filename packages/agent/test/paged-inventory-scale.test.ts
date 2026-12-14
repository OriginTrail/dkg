import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, StatementSync } from 'node:sqlite';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';

import { paddedInventoryRows } from '../../../scripts/testing/swm-inventory-capacity.js';
import {
  MAX_SWM_AUTHOR_INVENTORY_ROWS_BYTES_V1,
  MAX_SWM_AUTHOR_INVENTORY_ROWS_V1,
  assertLocalSwmInventoryBinding,
  canonicalizeSwmAuthorInventoryRowsBytesV1,
  computeSwmAuthorInventoryScopeDigestV1,
  type Digest32V1,
  type EvmAddressV1,
  type SwmAuthorInventoryRowV1,
  type SwmAuthorInventoryScopeV1,
  type TimestampMsV1,
} from '@origintrail-official/dkg-core';

import { openInventoryV1, type Rfc64InventoryV1Foundation } from '../src/rfc64/inventory-v1/index.js';
import { PagedInventoryIndex } from '../src/rfc64/inventory-v1/paged-inventory.js';
import type { PagedSwmInventoryPlanV1 } from '../src/rfc64/inventory-v1/swm-author-inventory-contracts.js';
import { resolveRfc64InventoryDatabasePathV1 } from '../src/rfc64/persistence-layout-v1.js';
import { mergeRfc64SwmAuthorInventoryRowsV1 } from '../src/rfc64/swm-author-inventory-producer-v1.js';
import { maintainLaneSwmInventoryV1 } from '../src/rfc64/swm-inventory-lane-writer-v1.js';

/**
 * What one share costs on a registered private graph whose inventory outgrew
 * the flat head. Small by default; scale it up locally, for example:
 *
 *   DKG_TEST_PAGED_INVENTORY_ROWS=100000 DKG_TEST_PAGED_SHARES=200 \
 *     pnpm --filter @origintrail-official/dkg-agent exec vitest run test/paged-inventory-scale.test.ts
 */
const ROWS = positive(process.env.DKG_TEST_PAGED_INVENTORY_ROWS, 2_000);
const SHARES = positive(process.env.DKG_TEST_PAGED_SHARES, 25);
/**
 * The longest the event loop may wait on one inventory step, at least. The
 * bound each case checks also grows with what one read of the flat inventory
 * costs on this machine (see `stallBound`).
 */
const MAX_STALL_MS = positive(process.env.DKG_TEST_PAGED_MAX_STALL_MS, 2_000);
/** A share rewrites its leaf and the pages on its path, never the inventory. */
const MAX_PAGES_PER_SHARE = 66;
/** A smaller paged inventory, to compare what one share reads at two sizes. */
const SMALL_ROWS = 64;

const wallet = new ethers.Wallet(`0x${'31'.repeat(32)}`);
const AUTHOR = wallet.address.toLowerCase() as EvmAddressV1;
const SCOPE = Object.freeze({
  networkId: 'otp:20430',
  contextGraphId: 'registered-private-scale-fixture',
  governanceChainId: '20430',
  governanceContractAddress: '0x2222222222222222222222222222222222222222',
  ownershipTransitionDigest: null,
  subGraphName: null,
  authorAddress: AUTHOR,
  era: '0',
}) as SwmAuthorInventoryScopeV1;
const SCOPE_DIGEST = computeSwmAuthorInventoryScopeDigestV1(SCOPE);
const PRIVATE_LANE = Object.freeze({ kind: 'private', policySourceKind: 'finalized-chain' } as const);
const ISSUED_AT = '1700000000200' as TimestampMsV1;

const directories: string[] = [];
const foundations: Rfc64InventoryV1Foundation[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const foundation of foundations.splice(0)) foundation.close();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('share cost on a large registered private inventory', () => {
  it('crosses the 8 MiB flat limit with one conversion and no long stall', async () => {
    const { store } = await createInventory();
    const rows = paddedInventoryRows(row(0), MAX_SWM_AUTHOR_INVENTORY_ROWS_BYTES_V1 - 1, 10_000);
    const seeded = await mergeRfc64SwmAuthorInventoryRowsV1(store, mergeInput(rows));
    expect(canonicalizeSwmAuthorInventoryRowsBytesV1(seeded.snapshot.rows).byteLength).toBe(MAX_SWM_AUTHOR_INVENTORY_ROWS_BYTES_V1 - 1);
    const bound = stallBound(store);

    const crossing = await measured(() => maintainLaneSwmInventoryV1(store, PRIVATE_LANE, upsert(row(50_000))));
    report('crossing 8 MiB (10,000 rows)', crossing, `stall bound ${bound.toFixed(0)} ms`);
    expect(crossing.value.status).toBe('applied');
    expect(store.pagedInventory!.state(SCOPE_DIGEST, AUTHOR)).toBe('active');
    expect(crossing.maxGapMs).toBeLessThan(bound);

    const pages = pagesPerApply();
    const shares = await measured(async () => {
      for (let n = 1; n <= 10; n += 1) {
        await maintainLaneSwmInventoryV1(store, PRIVATE_LANE, upsert(row(50_000 + n)));
        await nextTask();
      }
    });
    report('10 shares after crossing', shares);
    expect(pages()).toHaveLength(10);
    expect(Math.max(...pages())).toBeLessThanOrEqual(MAX_PAGES_PER_SHARE);
    expect(shares.maxGapMs).toBeLessThan(bound);
    for (const probe of [rows[0]!, rows[9_999]!, row(50_010)]) {
      expect(store.readSwmAuthorInventoryRowV1(SCOPE_DIGEST, AUTHOR, probe.kaUal)).toEqual(probe);
    }
  }, 300_000);

  it(`keeps each share's reads and writes on its own path with ${ROWS} rows`, async () => {
    const { store, home } = await createInventory();
    await mergeRfc64SwmAuthorInventoryRowsV1(store, mergeInput(Array.from({ length: ROWS }, (_, n) => row(n))));
    const bound = stallBound(store);
    // Any further share moves this inventory to pages.
    vi.stubEnv('DKG_RFC64_PAGED_INVENTORY_FROM_BYTES', '1');
    const conversion = await measured(() => maintainLaneSwmInventoryV1(store, PRIVATE_LANE, upsert(row(ROWS))));
    report(`conversion of ${ROWS} rows`, conversion, `stall bound ${bound.toFixed(0)} ms`);
    expect(store.pagedInventory!.state(SCOPE_DIGEST, AUTHOR)).toBe('active');
    expect(conversion.maxGapMs).toBeLessThan(bound);

    const pages = pagesPerApply();
    const reads = sqlReads();
    const latencies: number[] = [];
    const readRows: number[] = [];
    const shares = await measured(async () => {
      for (let n = 1; n <= SHARES; n += 1) {
        const started = performance.now();
        reads.reset();
        expect((await maintainLaneSwmInventoryV1(store, PRIVATE_LANE, upsert(row(ROWS + n)))).status).toBe('applied');
        readRows.push(reads.rows());
        latencies.push(performance.now() - started);
        await nextTask();
      }
    });
    latencies.sort((a, b) => a - b);
    report(`${SHARES} shares at ${ROWS} rows`, shares,
      `p50 ${latencies[Math.floor(latencies.length / 2)]!.toFixed(1)} ms, max ${latencies.at(-1)!.toFixed(1)} ms,`
      + ` pages per share max ${Math.max(...pages())}, rows read per share max ${Math.max(...readRows)}`);
    expect(pages()).toHaveLength(SHARES);
    // A sixteen-way trie: the path grows with the logarithm of the row count.
    expect(Math.max(...pages())).toBeLessThanOrEqual(Math.min(MAX_PAGES_PER_SHARE, Math.ceil(Math.log(ROWS) / Math.log(16)) + 5));
    // Reads too, planning and commit together, through whatever path a share takes.
    expect(Math.max(...readRows)).toBeLessThanOrEqual(readBound(ROWS + SHARES));
    expect(shares.maxGapMs).toBeLessThan(bound);

    // A smaller inventory reads about as much per share: the path sets the cost, not the inventory.
    const small = (await createInventory()).store;
    await mergeRfc64SwmAuthorInventoryRowsV1(small, mergeInput(Array.from({ length: SMALL_ROWS }, (_, n) => row(n))));
    await maintainLaneSwmInventoryV1(small, PRIVATE_LANE, upsert(row(SMALL_ROWS)));
    const smallReads: number[] = [];
    for (let n = 1; n <= 5; n += 1) {
      reads.reset();
      await maintainLaneSwmInventoryV1(small, PRIVATE_LANE, upsert(row(SMALL_ROWS + n)));
      smallReads.push(reads.rows());
    }
    report(`5 shares at ${SMALL_ROWS} rows`, { ms: 0, maxGapMs: 0 }, `rows read per share max ${Math.max(...smallReads)}`);
    expect(Math.max(...smallReads)).toBeLessThanOrEqual(readBound(SMALL_ROWS + 5));

    // The count sees every read: one scan of the large inventory's pages is far past the bound.
    reads.reset();
    const database = new DatabaseSync(resolveRfc64InventoryDatabasePathV1(home), { readOnly: true });
    try {
      database.prepare('SELECT body FROM rfc64_swm_paged_nodes').all();
    } finally { database.close(); }
    expect(reads.rows()).toBeGreaterThan(readBound(ROWS + SHARES));
  }, 120_000 + ROWS * 5);

  it('moves a flat inventory at the 100,000-row limit to pages on its next share', async () => {
    const { store } = await createInventory();
    // No flat head can hold one more row. Storing and converting 100,000 rows takes minutes on
    // CI, so the flat writer reads a signed head with 100,000 rows and the paged store's plan is
    // stubbed; the case above, scaled to 100,000 rows, runs the real conversion.
    const seeded = await mergeRfc64SwmAuthorInventoryRowsV1(store, mergeInput([row(0)]));
    const rows = Object.freeze(Array.from({ length: MAX_SWM_AUTHOR_INVENTORY_ROWS_V1 }, (_, n) => row(n)));
    vi.spyOn(store, 'readSwmAuthorInventorySnapshotV1').mockReturnValue(Object.freeze({ head: seeded.snapshot.head, rows }));
    const headObjectDigest = `0x${'ab'.repeat(32)}` as Digest32V1;
    // The stubbed pages already hold the row, so the paged writer answers without signing.
    const plan = vi.spyOn(store.pagedInventory!, 'planMutation').mockReturnValue(
      { status: 'existing', head: { objectDigest: headObjectDigest } } as unknown as PagedSwmInventoryPlanV1,
    );
    const next = upsert(row(MAX_SWM_AUTHOR_INVENTORY_ROWS_V1));
    expect(await maintainLaneSwmInventoryV1(store, PRIVATE_LANE, next)).toEqual({ status: 'existing', attempts: 1, headObjectDigest });
    expect(plan).toHaveBeenCalledOnce();
    expect(plan.mock.calls[0]![1]).toEqual({ kind: 'upsert', row: next.row });
  });
});

/**
 * The stall bound for a flat inventory about to be paged. Its first paged
 * share has to read and check the whole flat inventory in one step, which
 * takes about twice the read and check timed here, so the bound is five times
 * that time, and never below MAX_STALL_MS. Coverage runs on CI do this work
 * many times slower than a developer machine. A conversion that skipped its
 * yields would stall for about twelve such reads.
 */
function stallBound(store: Rfc64InventoryV1Foundation): number {
  const started = performance.now();
  const flat = store.readSwmAuthorInventorySnapshotV1(SCOPE_DIGEST, AUTHOR);
  expect(flat).toBeTruthy();
  assertLocalSwmInventoryBinding(flat!);
  return Math.max(MAX_STALL_MS, 5 * (performance.now() - started));
}

/** Separate requests run as separate tasks: measure one share's stall, not the whole loop's. */
function nextTask(): Promise<void> {
  return new Promise(resolve => setImmediate(resolve));
}

function positive(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function row(n: number): SwmAuthorInventoryRowV1 {
  const hex = (label: string) => createHash('sha256').update(`${label}\0${n}`).digest('hex');
  return Object.freeze({
    assertionCoordinate: `scale-asset-${n}`,
    assertionVersion: '1',
    kaUal: `did:dkg:otp:20430/${AUTHOR}/${100 + n}`,
    shareOperationId: `scale-share-${n}`,
    projectionDigest: `0x${hex('projection')}`,
    publicTripleCount: '17',
    privateTripleCount: '4',
    sealDigest: `0x${hex('seal')}`,
    sharedAt: '1700000000000',
    expiresAt: null,
  }) as SwmAuthorInventoryRowV1;
}

/** Most rows one share may read: the planning path and the commit's re-plan, plus a few head and state rows. */
function readBound(rows: number): number {
  return 2 * (Math.ceil(Math.log(rows) / Math.log(16)) + 5) + 8;
}

/** Rows every SQLite statement hands back while counting, on any connection: whatever path a share reads through. */
function sqlReads(): { reset(): void; rows(): number } {
  let rows = 0;
  const count = <T>(result: T): T => {
    rows += Array.isArray(result) ? result.length : result === undefined ? 0 : 1;
    return result;
  };
  for (const method of ['get', 'all'] as const) {
    const original = StatementSync.prototype[method] as (this: StatementSync, ...params: unknown[]) => unknown;
    vi.spyOn(StatementSync.prototype, method).mockImplementation(function (this: StatementSync, ...params: unknown[]) {
      return count(original.apply(this, params));
    } as never);
  }
  const iterate = StatementSync.prototype.iterate as (this: StatementSync, ...params: unknown[]) => Iterable<unknown>;
  vi.spyOn(StatementSync.prototype, 'iterate').mockImplementation(function* (this: StatementSync, ...params: unknown[]) {
    for (const row of iterate.apply(this, params)) yield count(row);
  } as never);
  return { reset: () => { rows = 0; }, rows: () => rows };
}

function upsert(value: SwmAuthorInventoryRowV1) {
  return { scope: SCOPE, row: value, issuedAt: ISSUED_AT, signer: { issuer: AUTHOR, signDigest: (digest: `0x${string}`) => wallet.signMessage(digest) } };
}

function mergeInput(rows: readonly SwmAuthorInventoryRowV1[]) {
  return { scope: SCOPE, rows, issuedAt: ISSUED_AT, signer: { issuer: AUTHOR, signDigest: (digest: `0x${string}`) => wallet.signMessage(digest) } };
}

async function createInventory(): Promise<{ store: Rfc64InventoryV1Foundation; home: string }> {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'dkg-paged-scale-')));
  directories.push(home);
  const store = await openInventoryV1(home);
  foundations.push(store);
  return { store, home };
}

/** Wall time of `work` and the longest the event loop waited meanwhile. */
async function measured<T>(work: () => Promise<T>): Promise<{ value: T; ms: number; maxGapMs: number }> {
  let last = performance.now();
  let maxGapMs = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    maxGapMs = Math.max(maxGapMs, now - last);
    last = now;
  }, 5);
  const started = performance.now();
  try {
    const value = await work();
    const ended = performance.now();
    return { value, ms: ended - started, maxGapMs: Math.max(maxGapMs, ended - last) };
  } finally {
    clearInterval(timer);
  }
}

/** Pages each applied paged mutation wrote. */
function pagesPerApply(): () => number[] {
  const apply = PagedInventoryIndex.prototype.apply;
  const written: number[] = [];
  vi.spyOn(PagedInventoryIndex.prototype, 'apply').mockImplementation(function (this: PagedInventoryIndex, patch) {
    const before = this.metrics.pagesWritten;
    apply.call(this, patch);
    written.push(this.metrics.pagesWritten - before);
  });
  return () => written;
}

function report(label: string, run: { ms: number; maxGapMs: number }, extra = ''): void {
  console.info(`[paged inventory] ${label}: ${run.ms.toFixed(0)} ms, longest event-loop wait ${run.maxGapMs.toFixed(0)} ms${extra ? `; ${extra}` : ''}`);
}
