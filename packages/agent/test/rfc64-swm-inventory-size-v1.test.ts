import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';

import {
  canonicalizeSwmAuthorInventoryRowsBytesV1,
  computeSwmAuthorInventoryScopeDigestV1,
  type EvmAddressV1,
  type SwmAuthorInventoryRowV1,
  type SwmAuthorInventoryScopeV1,
  type TimestampMsV1,
} from '@origintrail-official/dkg-core';

import { isInventoryPersistenceFailure } from '../src/rfc64/inventory-persistence-failure.js';
import {
  INVENTORY_V1_STATEMENT_SQL,
  openInventoryV1,
  type Rfc64InventoryV1Foundation,
} from '../src/rfc64/inventory-v1/index.js';
import { summarizeSwmAuthorInventoriesV1 } from '../src/rfc64/inventory-v1/swm-inventory-summary-v1.js';
import { resolveRfc64InventoryDatabasePathV1 } from '../src/rfc64/persistence-layout-v1.js';
import { openRfc64PersistenceV1, type Rfc64PersistenceV1 } from '../src/rfc64/persistence-v1.js';
import { mergeRfc64SwmAuthorInventoryRowsV1 } from '../src/rfc64/swm-author-inventory-producer-v1.js';
import type { MaintainRfc64SwmAuthorInventoryInputV1 } from '../src/rfc64/swm-author-inventory-input-v1.js';
import { maintainLaneSwmInventoryV1 } from '../src/rfc64/swm-inventory-lane-writer-v1.js';
import {
  readShareInventorySizeV1,
  shareInventorySizeLimitsV1,
  type ShareInventorySizeFilterV1,
} from '../src/rfc64/swm-inventory-size-v1.js';

const wallet = new ethers.Wallet(`0x${'41'.repeat(32)}`);
const otherWallet = new ethers.Wallet(`0x${'42'.repeat(32)}`);
const AUTHOR = wallet.address.toLowerCase() as EvmAddressV1;
const OTHER_AUTHOR = otherWallet.address.toLowerCase() as EvmAddressV1;
const GRAPH = 'inventory-size-fixture';
const SCOPE = scope();
const SCOPE_DIGEST = computeSwmAuthorInventoryScopeDigestV1(SCOPE);
const PRIVATE_LANE = Object.freeze({ kind: 'private', policySourceKind: 'finalized-chain' } as const);
const THRESHOLD = 'DKG_RFC64_PAGED_INVENTORY_FROM_BYTES';
const ISSUED_AT = '1700000000200' as TimestampMsV1;
const MiB = 1024 * 1024;
const LIMITS = Object.freeze({ flatRows: 100_000, flatBytes: 64 * MiB, wireBytes: 8 * MiB, pagedFromBytes: 8 * MiB, pagedRows: 1_000_000 });
/** Everything a size read may prepare: the heads and the conversion checkpoints, never a row or a page. */
const HEAD_ONLY_SQL = [
  INVENTORY_V1_STATEMENT_SQL.listSwmAuthorHeads,
  'SELECT namespace, next_row FROM rfc64_swm_paged_migrations',
  'SELECT namespace, head_json FROM rfc64_swm_paged_heads',
];

const directories: string[] = [];
const foundations: Rfc64InventoryV1Foundation[] = [];
const persistences: Rfc64PersistenceV1[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const foundation of foundations.splice(0)) {
    try { foundation.close(); } catch { /* closed by the test */ }
  }
  for (const persistence of persistences.splice(0)) await persistence.close().catch(() => undefined);
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('share inventory size view', () => {
  it('reports the node limits and an empty list without inventories, and nothing before the store opens', async () => {
    const { store } = await createInventory();
    expect(readShareInventorySizeV1(store, { contextGraphId: GRAPH }, {})).toEqual({ limits: LIMITS, inventories: [] });
    expect(shareInventorySizeLimitsV1({ [THRESHOLD]: '4096' })).toEqual({ ...LIMITS, pagedFromBytes: 4096 });
    expect(shareInventorySizeLimitsV1({ [THRESHOLD]: String(9 * MiB) })).toEqual(LIMITS);
    expect(readShareInventorySizeV1(undefined, { contextGraphId: GRAPH })).toBeNull();
  });

  it('reads a flat inventory from its signed head without reading a row', async () => {
    const { store } = await createInventory();
    const { snapshot: { head } } = await merge(store, SCOPE, [0, 1, 2]);
    const view = headOnly(() => readShareInventorySizeV1(store, { contextGraphId: GRAPH }, {})!);
    expect(view).toEqual({ limits: LIMITS, inventories: [{
      ...lane(SCOPE),
      format: 'flat',
      headType: 'SwmAuthorInventoryHeadV1',
      rows: 3,
      rowLimit: 100_000,
      conversion: null,
      version: head.payload.version,
      headDigest: head.objectDigest,
      issuedAt: head.payload.issuedAt,
    }] });
    expect(view.inventories[0]!.headDigest).toBe(store.readSwmAuthorInventoryHeadDigestV1(SCOPE_DIGEST, AUTHOR));
  });

  it('names the local V2 head that a flat inventory carries above the wire limit', () => {
    const none = { all: () => [] } as unknown as StatementSync;
    const summaries = summarizeSwmAuthorInventoriesV1({ prepare: () => none, statement: operation => operation() }, [{
      scope: SCOPE,
      head: {
        objectType: 'SwmAuthorInventoryHeadV2',
        objectDigest: `0x${'ab'.repeat(32)}`,
        payload: { totalRows: '12000', version: '9', issuedAt: ISSUED_AT },
      },
    }]);
    expect(summaries).toEqual([expect.objectContaining({
      scopeDigest: SCOPE_DIGEST, format: 'flat', headType: 'SwmAuthorInventoryHeadV2', rows: 12_000, version: '9', conversion: null,
    })]);
    const view = readShareInventorySizeV1({ listSwmAuthorInventorySummariesV1: () => summaries }, { contextGraphId: GRAPH }, {})!;
    expect(view.inventories).toEqual([expect.objectContaining({ headType: 'SwmAuthorInventoryHeadV2', rows: 12_000, rowLimit: 100_000 })]);
  });

  it('reads a paged inventory from its verified page head, once, without reading a page', async () => {
    const { store } = await pagedInventory([0, 1, 2]);
    const { head } = store.pagedInventory!.catalogEvidence(SCOPE_DIGEST, AUTHOR)!;
    const view = headOnly(() => readShareInventorySizeV1(store, { contextGraphId: GRAPH }, {})!);
    expect(view.inventories).toEqual([{
      ...lane(SCOPE),
      format: 'paged',
      headType: 'SwmAuthorInventoryHeadV3',
      rows: 3,
      rowLimit: 1_000_000,
      conversion: null,
      version: head.payload.version,
      headDigest: head.objectDigest,
      issuedAt: head.payload.issuedAt,
    }]);
    expect(store.readSwmAuthorInventoryHeadDigestV1(SCOPE_DIGEST, AUTHOR)).toBe(head.objectDigest);
  });

  it('shows how far an interrupted move to pages got, while the flat head still rules', async () => {
    const { home, store } = await createInventory();
    await merge(store, SCOPE, Array.from({ length: 300 }, (_, n) => n));
    pageAboveCurrent(store);
    const prepare = DatabaseSync.prototype.prepare;
    let checkpoints = 0;
    vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, sql: string) {
      if (sql.startsWith('INSERT INTO rfc64_swm_paged_migrations') && ++checkpoints === 2) throw new Error('injected crash');
      return prepare.call(this, sql);
    });
    const failure = await maintainLaneSwmInventoryV1(store, PRIVATE_LANE, upsert(row(300))).catch((error: unknown) => error);
    expect(isInventoryPersistenceFailure(failure)).toBe(true);
    vi.mocked(DatabaseSync.prototype.prepare).mockRestore();
    store.close();

    const restarted = await reopen(home);
    expect(restarted.pagedInventory!.state(SCOPE_DIGEST, AUTHOR)).toBe('converting');
    const view = headOnly(() => readShareInventorySizeV1(restarted, { contextGraphId: GRAPH }, {})!);
    expect(view.inventories).toEqual([expect.objectContaining({
      format: 'flat', headType: 'SwmAuthorInventoryHeadV1', rows: 300, rowLimit: 100_000,
      conversion: { stagedRows: 128, totalRows: 300 },
    })]);
  });

  it('filters by graph, author and sub-graph, and orders by author, sub-graph and era', async () => {
    const { store } = await createInventory();
    const lanes = [
      scope({ authorAddress: OTHER_AUTHOR }),
      scope({ subGraphName: 'beta' }),
      scope({ era: '10' }),
      scope(),
      scope({ era: '9' }),
      scope({ subGraphName: 'alpha' }),
      scope({ contextGraphId: 'another-graph' }),
    ];
    for (const [n, value] of lanes.entries()) await merge(store, value, [n]);
    const listed = (filter: Partial<ShareInventorySizeFilterV1> = {}) => readShareInventorySizeV1(store, { contextGraphId: GRAPH, ...filter }, {})!
      .inventories.map(entry => [entry.authorAddress, entry.subGraphName, entry.era]);
    const mine = [[AUTHOR, null, '0'], [AUTHOR, null, '9'], [AUTHOR, null, '10'], [AUTHOR, 'alpha', '0'], [AUTHOR, 'beta', '0']];
    const other = [[OTHER_AUTHOR, null, '0']];

    expect(listed()).toEqual(AUTHOR < OTHER_AUTHOR ? [...mine, ...other] : [...other, ...mine]);
    // A checksummed address selects the same author.
    expect(listed({ authorAddress: otherWallet.address })).toEqual(other);
    expect(listed({ authorAddress: AUTHOR, subGraphName: 'beta' })).toEqual([[AUTHOR, 'beta', '0']]);
    expect(listed({ subGraphName: 'missing' })).toEqual([]);
    expect(listed({ contextGraphId: 'another-graph' })).toEqual([[AUTHOR, null, '0']]);
  });

  it('leaves out a paged head that fails verification, as scope discovery does', async () => {
    const { home, store } = await pagedInventory([0, 1, 2]);
    store.close();
    const database = new DatabaseSync(resolveRfc64InventoryDatabasePathV1(home));
    try {
      const stored = database.prepare('SELECT head_json FROM rfc64_swm_paged_heads WHERE namespace=?').get(SCOPE_DIGEST)!;
      const head = JSON.parse(String(stored.head_json));
      head.payload.root.count += 1;
      database.prepare('UPDATE rfc64_swm_paged_heads SET head_json=? WHERE namespace=?').run(JSON.stringify(head), SCOPE_DIGEST);
    } finally { database.close(); }

    const reopened = await reopen(home);
    expect(readShareInventorySizeV1(reopened, { contextGraphId: GRAPH }, {})!.inventories).toEqual([]);
    expect(reopened.listSwmAuthorInventoryScopesV1()).toEqual([]);
  });

  it('serves the view from the persistence owner and fences it once the owner closes', async () => {
    const persistence = await openRfc64PersistenceV1(temporaryDirectory(), { yieldAfterPurgeBatch: async () => {} });
    persistences.push(persistence);
    await merge(persistence.swmAuthorInventory, SCOPE, [0, 1]);
    expect(readShareInventorySizeV1(persistence.swmInventorySummaries, { contextGraphId: GRAPH }, {})!.inventories)
      .toEqual([expect.objectContaining({ format: 'flat', rows: 2 })]);
    await persistence.close();
    expect(() => persistence.swmInventorySummaries.listSwmAuthorInventorySummariesV1()).toThrow('owner is closed');
  });
});

function scope(overrides: Partial<SwmAuthorInventoryScopeV1> = {}): SwmAuthorInventoryScopeV1 {
  return Object.freeze({
    networkId: 'otp:20430',
    contextGraphId: GRAPH,
    governanceChainId: '20430',
    governanceContractAddress: '0x2222222222222222222222222222222222222222',
    ownershipTransitionDigest: null,
    subGraphName: null,
    authorAddress: AUTHOR,
    era: '0',
    ...overrides,
  }) as SwmAuthorInventoryScopeV1;
}

/** The lane fields an entry repeats from its scope. */
function lane(value: SwmAuthorInventoryScopeV1) {
  return {
    authorAddress: value.authorAddress,
    subGraphName: value.subGraphName,
    era: value.era,
    ownershipTransitionDigest: value.ownershipTransitionDigest,
    scopeDigest: computeSwmAuthorInventoryScopeDigestV1(value),
  };
}

function hex(...parts: Array<string | number>): string {
  return createHash('sha256').update(parts.join('\0')).digest('hex');
}

/** A row of `author`'s own asset: the asset's UAL names its author. */
function row(n: number, author: string = AUTHOR): SwmAuthorInventoryRowV1 {
  return Object.freeze({
    assertionCoordinate: `size-asset-${n}`,
    assertionVersion: '1',
    kaUal: `did:dkg:otp:20430/${author}/${100 + n}`,
    shareOperationId: `share-${n}`,
    projectionDigest: `0x${hex('projection', n)}`,
    publicTripleCount: '17',
    privateTripleCount: '4',
    sealDigest: `0x${hex('seal', n)}`,
    sharedAt: '1700000000000',
    expiresAt: null,
  }) as SwmAuthorInventoryRowV1;
}

function signerFor(author: string) {
  const signing = author === AUTHOR ? wallet : otherWallet;
  return { issuer: author as EvmAddressV1, signDigest: (digest: `0x${string}`) => signing.signMessage(digest) };
}

function merge(
  store: Parameters<typeof mergeRfc64SwmAuthorInventoryRowsV1>[0],
  value: SwmAuthorInventoryScopeV1,
  rows: readonly number[],
) {
  return mergeRfc64SwmAuthorInventoryRowsV1(store, {
    scope: value, rows: rows.map(n => row(n, value.authorAddress)), issuedAt: ISSUED_AT, signer: signerFor(value.authorAddress),
  });
}

function upsert(value: SwmAuthorInventoryRowV1): MaintainRfc64SwmAuthorInventoryInputV1 {
  return { scope: SCOPE, row: value, issuedAt: ISSUED_AT, signer: signerFor(AUTHOR) };
}

/** Runs a size read and checks it prepared only head reads. */
function headOnly<T>(read: () => T): T {
  const prepare = vi.spyOn(DatabaseSync.prototype, 'prepare');
  try {
    const result = read();
    expect(prepare.mock.calls.map(([sql]) => sql)).toEqual(HEAD_ONLY_SQL);
    return result;
  } finally { prepare.mockRestore(); }
}

function temporaryDirectory(): string {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'dkg-inventory-size-')));
  directories.push(directory);
  return directory;
}

async function createInventory(): Promise<{ home: string; store: Rfc64InventoryV1Foundation }> {
  const home = temporaryDirectory();
  return { home, store: await reopen(home) };
}

async function reopen(home: string): Promise<Rfc64InventoryV1Foundation> {
  const store = await openInventoryV1(home);
  foundations.push(store);
  return store;
}

/** The next share of this scope crosses the paging threshold. */
function pageAboveCurrent(store: Rfc64InventoryV1Foundation): void {
  const flat = store.readSwmAuthorInventorySnapshotV1(SCOPE_DIGEST, AUTHOR)!;
  vi.stubEnv(THRESHOLD, String(canonicalizeSwmAuthorInventoryRowsBytesV1(flat.rows).byteLength));
}

/** An active paged inventory holding `rows`. */
async function pagedInventory(rows: readonly number[]) {
  const created = await createInventory();
  for (const n of rows.slice(0, -1)) await maintainLaneSwmInventoryV1(created.store, PRIVATE_LANE, upsert(row(n)));
  pageAboveCurrent(created.store);
  await maintainLaneSwmInventoryV1(created.store, PRIVATE_LANE, upsert(row(rows.at(-1)!)));
  expect(created.store.pagedInventory!.state(SCOPE_DIGEST, AUTHOR)).toBe('active');
  vi.unstubAllEnvs();
  return created;
}
