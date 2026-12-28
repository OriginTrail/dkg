import { catalogSnapshotRowsV1 } from '../src/rfc64/swm-inventory-catalog-reconciler-v1.js';
import { createHash } from 'node:crypto';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync, StatementSync } from 'node:sqlite';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';

import {
  SWM_AUTHOR_INVENTORY_HEAD_OBJECT_TYPE_V1,
  SwmAuthorInventoryCodecErrorV1,
  canonicalizeSwmAuthorInventoryRowsBytesV1,
  computeControlObjectDigestHex,
  computeSwmAuthorInventoryScopeDigestV1,
  type EvmAddressV1,
  type SwmAuthorInventoryRowV1,
  type SwmAuthorInventoryScopeV1,
  type TimestampMsV1,
} from '@origintrail-official/dkg-core';

import { isInventoryPersistenceFailure } from '../src/rfc64/inventory-persistence-failure.js';
import { openInventoryV1, type Rfc64InventoryV1Foundation } from '../src/rfc64/inventory-v1/index.js';
import { MAX_PAGED_SWM_INVENTORY_ROWS_V1 } from '../src/rfc64/inventory-v1/paged-inventory-authority.js';
import { PagedInventoryIndex, verifyPagedCatalogRows } from '../src/rfc64/inventory-v1/paged-inventory.js';
import {
  decodeStoredPagedInventoryHead, parsePagedInventoryHead, signPagedInventoryHead, type SignedPagedInventoryHead,
} from '../src/rfc64/inventory-v1/paged-inventory-head.js';
import { planRfc64InventoryRollbackV1, prepareRfc64InventoryForRollbackV1 } from '../src/rfc64/inventory-v1/rollback.js';
import { resolveRfc64InventoryDatabasePathV1 } from '../src/rfc64/persistence-layout-v1.js';
import {
  maintainRfc64SwmAuthorInventoryV1,
  mergeRfc64SwmAuthorInventoryRowsV1,
} from '../src/rfc64/swm-author-inventory-producer-v1.js';
import type {
  MaintainRfc64SwmAuthorInventoryInputV1,
  RemoveRfc64SwmAuthorInventoryInputV1,
} from '../src/rfc64/swm-author-inventory-input-v1.js';
import {
  maintainLaneSwmInventoryV1,
  removeLaneSwmInventoryV1,
  resolvePagedInventoryFromBytesV1,
} from '../src/rfc64/swm-inventory-lane-writer-v1.js';

const wallet = new ethers.Wallet(`0x${'31'.repeat(32)}`);
const AUTHOR = wallet.address.toLowerCase() as EvmAddressV1;
const OTHER_AUTHOR = new ethers.Wallet(`0x${'32'.repeat(32)}`).address.toLowerCase() as EvmAddressV1;
const SCOPE = scope('registered-private-paged-fixture');
const SCOPE_DIGEST = computeSwmAuthorInventoryScopeDigestV1(SCOPE);
const PUBLIC_SCOPE = scope('registered-public-flat-fixture');
const PRIVATE_LANE = Object.freeze({ kind: 'private', policySourceKind: 'finalized-chain' } as const);
const PUBLIC_LANE = Object.freeze({ kind: 'public', policySourceKind: 'finalized-chain' } as const);
const THRESHOLD = 'DKG_RFC64_PAGED_INVENTORY_FROM_BYTES';

const directories: string[] = [];
const foundations: Rfc64InventoryV1Foundation[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const foundation of foundations.splice(0)) {
    try { foundation.close(); } catch { /* closed by the test */ }
  }
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

describe('registered private SWM inventories that outgrow the flat head', () => {
  it('reads the paging threshold from the environment, at most the flat limit', () => {
    expect(resolvePagedInventoryFromBytesV1(undefined)).toBe(8 * 1024 * 1024);
    expect(resolvePagedInventoryFromBytesV1('4096')).toBe(4096);
    for (const raw of ['', '0', '-1', '1.5', 'x', String(8 * 1024 * 1024 + 1)]) {
      expect(resolvePagedInventoryFromBytesV1(raw)).toBe(8 * 1024 * 1024);
    }
  });

  it('stays flat up to the threshold, then moves to pages once and drops the flat copy', async () => {
    const { home, store } = await createInventory();
    for (const n of [0, 1, 2]) await maintainLaneSwmInventoryV1(store, PRIVATE_LANE, upsert(row(n)));
    const flat = store.readSwmAuthorInventorySnapshotV1(SCOPE_DIGEST, AUTHOR)!;
    expect(flat.head.objectType).toBe(SWM_AUTHOR_INVENTORY_HEAD_OBJECT_TYPE_V1);
    vi.stubEnv(THRESHOLD, String(canonicalizeSwmAuthorInventoryRowsBytesV1(flat.rows).byteLength));
    expect(await maintainLaneSwmInventoryV1(store, PRIVATE_LANE, upsert(row(1)))).toMatchObject({ status: 'existing' });
    expect(store.pagedInventory!.state(SCOPE_DIGEST, AUTHOR)).toBe('none');

    const signDigest = signer();
    const crossed = await maintainLaneSwmInventoryV1(store, PRIVATE_LANE, upsert(row(3), { signDigest }));
    expect(crossed.status).toBe('applied');
    // One conversion head over the flat history, then the share itself.
    expect(signDigest).toHaveBeenCalledTimes(2);
    expect(store.pagedInventory!.state(SCOPE_DIGEST, AUTHOR)).toBe('active');
    expect(store.readSwmAuthorInventoryHeadDigestV1(SCOPE_DIGEST, AUTHOR)).toBe(crossed.headObjectDigest);
    expect(thrown(() => store.readSwmAuthorInventorySnapshotV1(SCOPE_DIGEST, AUTHOR)))
      .toMatchObject({ code: 'swm-inventory-paged-authority' });
    for (const n of [0, 1, 2, 3]) expect(store.readSwmAuthorInventoryRowV1(SCOPE_DIGEST, AUTHOR, row(n).kaUal)).toEqual(row(n));
    expect(store.listSwmAuthorInventoryScopesV1()
      .filter(listed => computeSwmAuthorInventoryScopeDigestV1(listed) === SCOPE_DIGEST)).toHaveLength(1);

    const evidence = store.pagedInventory!.catalogEvidence(SCOPE_DIGEST, AUTHOR)!;
    expect(evidence.head.objectDigest).toBe(crossed.headObjectDigest);
    expect(evidence.head.payload.version).toBe(String(BigInt(flat.head.payload.version) + 2n));
    const catalog = verifyPagedCatalogRows(evidence.head.payload.namespace, evidence.head.payload.root, evidence.pages);
    expect(catalog).toHaveLength(4);
    expect(catalog).toEqual(expect.arrayContaining([0, 1, 2, 3].map(n => row(n))));

    const replay = signer();
    expect(await maintainLaneSwmInventoryV1(store, PRIVATE_LANE, upsert(row(3), { signDigest: replay })))
      .toEqual({ status: 'existing', attempts: 1, headObjectDigest: crossed.headObjectDigest });
    expect(replay).not.toHaveBeenCalled();

    // Public graphs retire their rows and never page.
    for (const n of [0, 1, 2, 3]) {
      await maintainLaneSwmInventoryV1(store, PUBLIC_LANE, upsert(row(n), { scope: PUBLIC_SCOPE }));
    }
    const publicDigest = computeSwmAuthorInventoryScopeDigestV1(PUBLIC_SCOPE);
    expect(store.pagedInventory!.state(publicDigest, AUTHOR)).toBe('none');
    expect(store.readSwmAuthorInventorySnapshotV1(publicDigest, AUTHOR)?.rows).toHaveLength(4);

    store.close();
    expect(countRows(home, 'SELECT COUNT(*) AS n FROM rfc64_swm_author_inventory_heads_v1 WHERE signed_head_envelope IS NOT NULL'))
      .toBe(1);
    expect(countRows(home, 'SELECT COUNT(*) AS n FROM rfc64_swm_paged_heads')).toBe(1);
    expect(countRows(home, 'SELECT COUNT(*) AS n FROM rfc64_swm_paged_migrations')).toBe(0);
  });

  it('gives the rows and the head of a stored list, whether it is in pages or in one piece', async () => {
    const { store } = await pagedInventory([0, 1, 2]);
    const paged = catalogSnapshotRowsV1(store.pagedInventory!.catalogEvidence(SCOPE_DIGEST, AUTHOR)!);
    expect(paged.head.objectDigest).toBe(store.readSwmAuthorInventoryHeadDigestV1(SCOPE_DIGEST, AUTHOR));
    expect(paged.rows.map(({ kaUal }) => kaUal).sort()).toEqual([0, 1, 2].map((n) => row(n).kaUal).sort());
    expect(catalogSnapshotRowsV1(paged as never)).toBe(paged);
  });

  it('removes exactly the confirmed row from the pages and keeps a newer one', async () => {
    const { store } = await pagedInventory([0, 1, 2]);
    const removed = await removeLaneSwmInventoryV1(store, PRIVATE_LANE, removal(row(1)));
    expect(removed.status).toBe('applied');
    expect(store.readSwmAuthorInventoryHeadDigestV1(SCOPE_DIGEST, AUTHOR)).toBe(removed.headObjectDigest);
    expect(store.readSwmAuthorInventoryRowV1(SCOPE_DIGEST, AUTHOR, row(1).kaUal)).toBeNull();
    expect(await removeLaneSwmInventoryV1(store, PRIVATE_LANE, removal(row(1))))
      .toEqual({ status: 'absent', attempts: 1, headObjectDigest: removed.headObjectDigest });

    const newer = row(2, '2');
    await maintainLaneSwmInventoryV1(store, PRIVATE_LANE, upsert(newer));
    expect(await removeLaneSwmInventoryV1(store, PRIVATE_LANE, removal(row(2)))).toMatchObject({ status: 'absent' });
    expect(store.readSwmAuthorInventoryRowV1(SCOPE_DIGEST, AUTHOR, newer.kaUal)).toEqual(newer);

    // The same content shared again: only the row of that very share goes.
    const exact = (shareOperationId: SwmAuthorInventoryRowV1['shareOperationId']) => {
      const input = removal(newer);
      return { ...input, expectedRow: { ...input.expectedRow, shareOperationId } };
    };
    expect(await removeLaneSwmInventoryV1(store, PRIVATE_LANE, exact('an-earlier-share' as typeof newer.shareOperationId)))
      .toMatchObject({ status: 'absent' });
    expect(await removeLaneSwmInventoryV1(store, PRIVATE_LANE, exact(newer.shareOperationId))).toMatchObject({ status: 'applied' });
  });

  it('resumes an interrupted conversion from its checkpoint after a restart, chained to the flat head', async () => {
    const { home, store } = await createInventory();
    const rows = Array.from({ length: 300 }, (_, n) => row(n));
    const flat = await mergeRfc64SwmAuthorInventoryRowsV1(store, { scope: SCOPE, rows, issuedAt: ISSUED_AT, signer: { issuer: AUTHOR, signDigest: signer() } });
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

    // The node comes back with only the first batch staged: the flat inventory still rules.
    const restarted = await reopen(home);
    expect(restarted.pagedInventory!.state(SCOPE_DIGEST, AUTHOR)).toBe('converting');
    expect(restarted.readSwmAuthorInventorySnapshotV1(SCOPE_DIGEST, AUTHOR)?.rows).toHaveLength(300);
    expect(restarted.readSwmAuthorInventoryRowV1(SCOPE_DIGEST, AUTHOR, row(300).kaUal)).toBeNull();
    await expect(maintainRfc64SwmAuthorInventoryV1(restarted, upsert(row(300))))
      .rejects.toMatchObject({ code: 'swm-inventory-paged-authority' });

    // The signer signs the conversion head, then goes offline before the share's head.
    const applied = countApplies();
    let signatures = 0;
    const signsOnce = vi.fn(async (digest: `0x${string}`) => {
      signatures += 1;
      if (signatures > 1) throw new Error('signer offline');
      return wallet.signMessage(digest);
    });
    await expect(maintainLaneSwmInventoryV1(restarted, PRIVATE_LANE, upsert(row(300), { signDigest: signsOnce })))
      .rejects.toMatchObject({ code: 'swm-inventory-producer-signer' });
    // The second batch onwards: the first batch is not staged twice.
    expect(applied()).toBe(300 - 128);
    expect(restarted.pagedInventory!.state(SCOPE_DIGEST, AUTHOR)).toBe('active');
    const conversion = restarted.pagedInventory!.catalogEvidence(SCOPE_DIGEST, AUTHOR)!.head;
    expect(conversion.payload.previousHeadDigest).toBe(flat.snapshot.head.objectDigest);
    expect(conversion.payload.version).toBe(String(BigInt(flat.snapshot.head.payload.version) + 1n));
    expect(conversion.payload.root?.count).toBe(300);

    expect(await maintainLaneSwmInventoryV1(restarted, PRIVATE_LANE, upsert(row(300)))).toMatchObject({ status: 'applied' });
    expect(applied()).toBe(300 - 128 + 1);
    for (const n of [0, 127, 128, 299, 300]) expect(restarted.readSwmAuthorInventoryRowV1(SCOPE_DIGEST, AUTHOR, row(n).kaUal)).toEqual(row(n));
  });

  it.each([
    ['an altered root', (head: SignedPagedInventoryHead) => ({ ...head, payload: { ...head.payload, root: { ...head.payload.root!, count: head.payload.root!.count + 1 } } })],
    ['another author as issuer', (head: SignedPagedInventoryHead) => ({ ...head, issuer: OTHER_AUTHOR })],
    ['a damaged signature', (head: SignedPagedInventoryHead) => ({ ...head, signature: `${head.signature.slice(0, 10)}${head.signature[10] === '0' ? '1' : '0'}${head.signature.slice(11)}` })],
  ] as const)('serves nothing from a stored paged head with %s and writes nothing over it', async (_, tamper) => {
    const { home, store } = await pagedInventory([0, 1, 2]);
    store.close();
    const database = new DatabaseSync(resolveRfc64InventoryDatabasePathV1(home));
    let tampered: string;
    try {
      const stored = database.prepare('SELECT head_json FROM rfc64_swm_paged_heads WHERE namespace=?').get(SCOPE_DIGEST)!;
      tampered = JSON.stringify(tamper(JSON.parse(String(stored.head_json)) as SignedPagedInventoryHead));
      database.prepare('UPDATE rfc64_swm_paged_heads SET head_json=? WHERE namespace=?').run(tampered, SCOPE_DIGEST);
    } finally { database.close(); }

    const reopened = await reopen(home);
    expect(thrown(() => reopened.pagedInventory!.catalogEvidence(SCOPE_DIGEST, AUTHOR)))
      .toMatchObject({ code: 'swm-inventory-database-corrupt' });
    const failure = await maintainLaneSwmInventoryV1(reopened, PRIVATE_LANE, upsert(row(3))).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    reopened.close();
    const check = new DatabaseSync(resolveRfc64InventoryDatabasePathV1(home), { readOnly: true });
    try {
      expect(String(check.prepare('SELECT head_json FROM rfc64_swm_paged_heads WHERE namespace=?').get(SCOPE_DIGEST)?.head_json)).toBe(tampered);
    } finally { check.close(); }
  });

  it.each([
    ['a checkpoint that does not match its staged root', (legacy: string) => [legacy, 5, JSON.stringify({ id: 'ab', digest: 'cd'.repeat(32), count: 4 })]],
    ['a checkpoint for another flat inventory', (_legacy: string) => [`0x${'ee'.repeat(32)}`, 0, 'null']],
  ] as const)('starts the conversion once more from the signed flat inventory after %s', async (_, checkpoint) => {
    const { home, store } = await createInventory();
    const rows = Array.from({ length: 10 }, (_, n) => row(n));
    const flat = await mergeRfc64SwmAuthorInventoryRowsV1(store, { scope: SCOPE, rows, issuedAt: ISSUED_AT, signer: { issuer: AUTHOR, signDigest: signer() } });
    store.close();
    const database = new DatabaseSync(resolveRfc64InventoryDatabasePathV1(home));
    try {
      database.prepare('INSERT INTO rfc64_swm_paged_migrations VALUES(?,?,?,?)')
        .run(SCOPE_DIGEST, ...checkpoint(flat.snapshot.head.objectDigest));
    } finally { database.close(); }
    const reopened = await reopen(home);
    expect(reopened.pagedInventory!.state(SCOPE_DIGEST, AUTHOR)).toBe('converting');

    expect(await maintainLaneSwmInventoryV1(reopened, PRIVATE_LANE, upsert(row(10)))).toMatchObject({ status: 'applied' });
    expect(reopened.pagedInventory!.state(SCOPE_DIGEST, AUTHOR)).toBe('active');
    for (const n of [0, 9, 10]) expect(reopened.readSwmAuthorInventoryRowV1(SCOPE_DIGEST, AUTHOR, row(n).kaUal)).toEqual(row(n));
  });

  it('rebuilds from the signed flat rows when a staged conversion was altered consistently before it resumed', async () => {
    const { home, store } = await createInventory();
    const rows = Array.from({ length: 10 }, (_, n) => row(n));
    await mergeRfc64SwmAuthorInventoryRowsV1(store, { scope: SCOPE, rows, issuedAt: ISSUED_AT, signer: { issuer: AUTHOR, signDigest: signer() } });
    pageAboveCurrent(store);
    // Every row is staged, then the signer is offline for the conversion head: the flat inventory still rules.
    const offline = async (): Promise<string> => { throw new Error('signer offline'); };
    await expect(maintainLaneSwmInventoryV1(store, PRIVATE_LANE, upsert(row(10), { signDigest: offline }))).rejects.toThrow();
    expect(store.pagedInventory!.state(SCOPE_DIGEST, AUTHOR)).toBe('converting');
    store.close();

    // One staged row changes, and its pages and the checkpoint root are rewritten to match, with the same
    // count and flat head: only the final check against the signed flat rows can tell.
    const altered = Object.freeze({ ...row(4), projectionDigest: `0x${hex('altered projection')}` }) as SwmAuthorInventoryRowV1;
    const database = new DatabaseSync(resolveRfc64InventoryDatabasePathV1(home));
    try {
      const checkpoint = database.prepare('SELECT next_row,root_json FROM rfc64_swm_paged_migrations WHERE namespace=?').get(SCOPE_DIGEST)!;
      expect(Number(checkpoint.next_row)).toBe(10);
      const index = new PagedInventoryIndex(database, SCOPE_DIGEST);
      database.exec('BEGIN IMMEDIATE');
      const patch = index.plan(JSON.parse(String(checkpoint.root_json)), { kind: 'upsert', row: altered });
      expect(patch).toMatchObject({ status: 'applied', after: { count: 10 } });
      index.apply(patch);
      database.prepare('UPDATE rfc64_swm_paged_migrations SET root_json=? WHERE namespace=?').run(JSON.stringify(patch.after), SCOPE_DIGEST);
      database.exec('COMMIT');
    } finally { database.close(); }

    const reopened = await reopen(home);
    expect(reopened.pagedInventory!.state(SCOPE_DIGEST, AUTHOR)).toBe('converting');
    const applied = countApplies();
    expect(await maintainLaneSwmInventoryV1(reopened, PRIVATE_LANE, upsert(row(10)))).toMatchObject({ status: 'applied' });
    // The staged pages were dropped and every flat row staged again, then the share was written.
    expect(applied()).toBe(rows.length + 1);
    expect(reopened.pagedInventory!.state(SCOPE_DIGEST, AUTHOR)).toBe('active');
    for (const n of [0, 4, 9, 10]) expect(reopened.readSwmAuthorInventoryRowV1(SCOPE_DIGEST, AUTHOR, row(n).kaUal)).toEqual(row(n));
  });

  it('rebuilds from the signed flat rows when a staged page is no longer UTF-8', async () => {
    const { home, store } = await createInventory();
    const rows = Array.from({ length: 10 }, (_, n) => row(n));
    await mergeRfc64SwmAuthorInventoryRowsV1(store, { scope: SCOPE, rows, issuedAt: ISSUED_AT, signer: { issuer: AUTHOR, signDigest: signer() } });
    pageAboveCurrent(store);
    const offline = async (): Promise<string> => { throw new Error('signer offline'); };
    await expect(maintainLaneSwmInventoryV1(store, PRIVATE_LANE, upsert(row(10), { signDigest: offline }))).rejects.toThrow();
    expect(store.pagedInventory!.state(SCOPE_DIGEST, AUTHOR)).toBe('converting');
    store.close();

    // One staged leaf's bytes are damaged on disk, so they no longer decode at all.
    const database = new DatabaseSync(resolveRfc64InventoryDatabasePathV1(home));
    try {
      const damaged = database.prepare(`UPDATE rfc64_swm_paged_nodes SET body=x'ff' WHERE namespace=?
        AND id=(SELECT id FROM rfc64_swm_paged_nodes WHERE namespace=? AND length(id)=64 ORDER BY id LIMIT 1)`).run(SCOPE_DIGEST, SCOPE_DIGEST);
      expect(Number(damaged.changes)).toBe(1);
    } finally { database.close(); }

    const reopened = await reopen(home);
    const applied = countApplies();
    expect(await maintainLaneSwmInventoryV1(reopened, PRIVATE_LANE, upsert(row(10)))).toMatchObject({ status: 'applied' });
    // The staged pages were dropped and every flat row staged again, then the share was written.
    expect(applied()).toBe(rows.length + 1);
    expect(reopened.pagedInventory!.state(SCOPE_DIGEST, AUTHOR)).toBe('active');
    for (const n of [...rows.keys(), 10]) expect(reopened.readSwmAuthorInventoryRowV1(SCOPE_DIGEST, AUTHOR, row(n).kaUal)).toEqual(row(n));
  });

  it('keeps a signer outage retryable before and after the conversion, and changes nothing', async () => {
    const { store } = await createInventory();
    for (const n of [0, 1, 2, 3, 4]) await maintainLaneSwmInventoryV1(store, PRIVATE_LANE, upsert(row(n)));
    pageAboveCurrent(store);
    const offline = vi.fn(async (_digest: `0x${string}`): Promise<string> => { throw new Error('signer offline'); });

    await expect(maintainLaneSwmInventoryV1(store, PRIVATE_LANE, upsert(row(5), { signDigest: offline })))
      .rejects.toMatchObject({ code: 'swm-inventory-producer-signer', message: expect.stringContaining('signer callback failed') });
    expect(store.pagedInventory!.state(SCOPE_DIGEST, AUTHOR)).toBe('converting');
    expect(store.readSwmAuthorInventorySnapshotV1(SCOPE_DIGEST, AUTHOR)?.rows).toHaveLength(5);

    const applied = countApplies();
    const converted = await maintainLaneSwmInventoryV1(store, PRIVATE_LANE, upsert(row(5)));
    expect(converted.status).toBe('applied');
    // Every flat row was already staged; only the share is written.
    expect(applied()).toBe(1);

    await expect(maintainLaneSwmInventoryV1(store, PRIVATE_LANE, upsert(row(6), { signDigest: offline })))
      .rejects.toMatchObject({ code: 'swm-inventory-producer-signer' });
    expect(store.readSwmAuthorInventoryHeadDigestV1(SCOPE_DIGEST, AUTHOR)).toBe(converted.headObjectDigest);
    expect(store.readSwmAuthorInventoryRowV1(SCOPE_DIGEST, AUTHOR, row(6).kaUal)).toBeNull();
    expect(await maintainLaneSwmInventoryV1(store, PRIVATE_LANE, upsert(row(6)))).toMatchObject({ status: 'applied' });
  });

  it.each(['lost-commit-ack', 'commit-refused'] as const)('settles an unknown COMMIT from the stored head: %s', async (fault) => {
    const { store } = await pagedInventory([0, 1, 2]);
    const signDigest = signer();
    const fired = armCommitFault(fault);
    const result = await maintainLaneSwmInventoryV1(store, PRIVATE_LANE, upsert(row(3), { signDigest }));
    expect(fired()).toBe(true);
    expect(result.status).toBe('applied');
    expect(signDigest).toHaveBeenCalledOnce();
    expect(store.readSwmAuthorInventoryHeadDigestV1(SCOPE_DIGEST, AUTHOR)).toBe(result.headObjectDigest);
    expect(store.readSwmAuthorInventoryRowV1(SCOPE_DIGEST, AUTHOR, row(3).kaUal)).toEqual(row(3));
    expect(await maintainLaneSwmInventoryV1(store, PRIVATE_LANE, upsert(row(3)))).toMatchObject({ status: 'existing' });
  });

  it('keeps the flat inventory authoritative when activation fails after the paged head is saved', async () => {
    const { home, store } = await createInventory();
    const rows = Array.from({ length: 10 }, (_, n) => row(n));
    await mergeRfc64SwmAuthorInventoryRowsV1(store, { scope: SCOPE, rows, issuedAt: ISSUED_AT, signer: { issuer: AUTHOR, signDigest: signer() } });
    const flat = store.readSwmAuthorInventorySnapshotV1(SCOPE_DIGEST, AUTHOR)!;
    pageAboveCurrent(store);

    // Activation saves the signed paged head, then drops the checkpoint and the flat copy: it fails in between.
    const prepare = DatabaseSync.prototype.prepare;
    let headSaved = false;
    let injected = 0;
    vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, sql: string) {
      if (sql.startsWith('INSERT INTO rfc64_swm_paged_heads')) headSaved = true;
      else if (headSaved && sql.startsWith('DELETE FROM rfc64_swm_paged_migrations')) {
        injected += 1;
        throw new Error('injected crash');
      }
      return prepare.call(this, sql);
    });
    const failure = await maintainLaneSwmInventoryV1(store, PRIVATE_LANE, upsert(row(10))).catch((error: unknown) => error);
    expect(injected).toBe(1);
    expect(isInventoryPersistenceFailure(failure)).toBe(true);
    vi.mocked(DatabaseSync.prototype.prepare).mockRestore();
    store.close();
    // The activation rolled back whole: no paged head, and the flat head still rules.
    expect(countRows(home, 'SELECT COUNT(*) AS n FROM rfc64_swm_paged_heads')).toBe(0);
    expect(countRows(home, 'SELECT COUNT(*) AS n FROM rfc64_swm_author_inventory_heads_v1 WHERE signed_head_envelope IS NOT NULL')).toBe(1);

    const restarted = await reopen(home);
    expect(restarted.pagedInventory!.state(SCOPE_DIGEST, AUTHOR)).toBe('converting');
    const kept = restarted.readSwmAuthorInventorySnapshotV1(SCOPE_DIGEST, AUTHOR)!;
    expect(kept.head.objectDigest).toBe(flat.head.objectDigest);
    expect(kept.rows).toEqual(flat.rows);
    expect(restarted.readSwmAuthorInventoryRowV1(SCOPE_DIGEST, AUTHOR, row(10).kaUal)).toBeNull();

    // The retry activates the staged pages without staging them again, then writes the share.
    const signDigest = signer();
    const applied = countApplies();
    expect(await maintainLaneSwmInventoryV1(restarted, PRIVATE_LANE, upsert(row(10), { signDigest }))).toMatchObject({ status: 'applied' });
    expect(applied()).toBe(1);
    expect(signDigest).toHaveBeenCalledTimes(2);
    expect(restarted.pagedInventory!.state(SCOPE_DIGEST, AUTHOR)).toBe('active');
    for (const n of [...rows.keys(), 10]) expect(restarted.readSwmAuthorInventoryRowV1(SCOPE_DIGEST, AUTHOR, row(n).kaUal)).toEqual(row(n));
    restarted.close();
    expectOnePagedAuthority(home);
  });

  it.each(['lost-commit-ack', 'commit-refused'] as const)('settles an unknown COMMIT of the activation from the stored head: %s', async (fault) => {
    const { home, store } = await createInventory();
    const rows = Array.from({ length: 10 }, (_, n) => row(n));
    await mergeRfc64SwmAuthorInventoryRowsV1(store, { scope: SCOPE, rows, issuedAt: ISSUED_AT, signer: { issuer: AUTHOR, signDigest: signer() } });
    pageAboveCurrent(store);
    const fired = armCommitFault(fault, 'INSERT INTO rfc64_swm_paged_heads');
    const signDigest = signer();
    const applied = countApplies();
    const result = await maintainLaneSwmInventoryV1(store, PRIVATE_LANE, upsert(row(10), { signDigest }));
    expect(fired()).toBe(true);
    expect(result.status).toBe('applied');
    // Staged once and signed once: the retry of a refused COMMIT reuses the signed head.
    expect(applied()).toBe(rows.length + 1);
    expect(signDigest).toHaveBeenCalledTimes(2);
    expect(store.pagedInventory!.state(SCOPE_DIGEST, AUTHOR)).toBe('active');
    expect(store.readSwmAuthorInventoryHeadDigestV1(SCOPE_DIGEST, AUTHOR)).toBe(result.headObjectDigest);
    for (const n of [...rows.keys(), 10]) expect(store.readSwmAuthorInventoryRowV1(SCOPE_DIGEST, AUTHOR, row(n).kaUal)).toEqual(row(n));
    store.close();
    expectOnePagedAuthority(home);
  });

  it('re-plans on the reopened store when the connection is replaced while signing', async () => {
    const { store } = await pagedInventory([0, 1, 2]);
    const close = vi.spyOn(DatabaseSync.prototype, 'close');
    const signDigest = vi.fn(async (digest: `0x${string}`) => {
      // Another scope's write loses its COMMIT acknowledgement, so the store reopens mid-signature.
      const fired = armCommitFault('lost-commit-ack');
      await maintainRfc64SwmAuthorInventoryV1(store, upsert(row(40), { scope: PUBLIC_SCOPE }));
      expect(fired()).toBe(true);
      vi.mocked(DatabaseSync.prototype.exec).mockRestore();
      return wallet.signMessage(digest);
    });
    const result = await maintainLaneSwmInventoryV1(store, PRIVATE_LANE, upsert(row(3), { signDigest }));
    expect(close).toHaveBeenCalled();
    expect(result.status).toBe('applied');
    expect(store.readSwmAuthorInventoryHeadDigestV1(SCOPE_DIGEST, AUTHOR)).toBe(result.headObjectDigest);
    for (const n of [0, 1, 2, 3]) expect(store.readSwmAuthorInventoryRowV1(SCOPE_DIGEST, AUTHOR, row(n).kaUal)).toEqual(row(n));
  });

  it("holds paged SQL to the store's statement budget, then reopens and reads again", async () => {
    const { store } = await pagedInventory([0, 1, 2]);
    let offset = 0;
    const now = performance.now.bind(performance);
    vi.spyOn(performance, 'now').mockImplementation(() => now() + offset);
    const prepare = DatabaseSync.prototype.prepare;
    vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, sql: string) {
      const statement = prepare.call(this, sql);
      if (!sql.startsWith('SELECT head_json FROM rfc64_swm_paged_heads')) return statement;
      // The paged head read takes just over the 10 s a single statement may take.
      return { get: (...params: never[]) => { const value = statement.get(...params); offset += 10_001; return value; } } as never;
    });
    expect(thrown(() => store.readSwmAuthorInventoryRowV1(SCOPE_DIGEST, AUTHOR, row(0).kaUal)))
      .toMatchObject({ code: 'latency-budget-exceeded' });
    vi.mocked(DatabaseSync.prototype.prepare).mockRestore();
    expect(store.readSwmAuthorInventoryRowV1(SCOPE_DIGEST, AUTHOR, row(0).kaUal)).toEqual(row(0));
  });

  it('plans a share from one read of its head and checks the head once more at commit', async () => {
    const { store } = await pagedInventory([0, 1, 2]);
    let headReads = 0;
    const get = StatementSync.prototype.get as (this: StatementSync, ...params: unknown[]) => unknown;
    vi.spyOn(StatementSync.prototype, 'get').mockImplementation(function (this: StatementSync, ...params: unknown[]) {
      if (this.sourceSQL.startsWith('SELECT head_json FROM rfc64_swm_paged_heads')) headReads += 1;
      return get.apply(this, params);
    } as never);
    expect(await maintainLaneSwmInventoryV1(store, PRIVATE_LANE, upsert(row(3)))).toMatchObject({ status: 'applied', attempts: 1 });
    expect(headReads).toBe(2);
    expect(store.readSwmAuthorInventoryRowV1(SCOPE_DIGEST, AUTHOR, row(3).kaUal)).toEqual(row(3));
  });

  it.each([
    ['flat', PUBLIC_LANE, PUBLIC_SCOPE],
    ['paged', PRIVATE_LANE, SCOPE],
  ] as const)('gives up a %s write the same way, as a retryable persistence failure, when its head keeps moving', async (_, lane, target) => {
    const { store } = await pagedInventory([0, 1, 2]);
    await maintainLaneSwmInventoryV1(store, PUBLIC_LANE, upsert(row(0), { scope: PUBLIC_SCOPE }));
    const targetDigest = computeSwmAuthorInventoryScopeDigestV1(target);
    let competing = 20;
    const signDigest = vi.fn(async (digest: `0x${string}`) => {
      await maintainLaneSwmInventoryV1(store, lane, upsert(row(competing++), { scope: target }));
      return wallet.signMessage(digest);
    });
    const failure = await maintainLaneSwmInventoryV1(store, lane, upsert(row(3), { scope: target, signDigest, maxCasAttempts: 2 }))
      .catch((error: unknown) => error);
    // One lifecycle for both: the same attempts, signatures and failure.
    expect(failure).toMatchObject({
      code: 'swm-inventory-producer-conflict', message: expect.stringContaining('upsert did not converge after 2 CAS attempts'),
    });
    expect(isInventoryPersistenceFailure(failure)).toBe(true);
    expect(signDigest).toHaveBeenCalledTimes(2);
    expect(store.pagedInventory!.state(targetDigest, AUTHOR)).toBe(lane === PRIVATE_LANE ? 'active' : 'none');
    expect(store.readSwmAuthorInventoryRowV1(targetDigest, AUTHOR, row(3).kaUal)).toBeNull();
    for (const n of [20, 21]) expect(store.readSwmAuthorInventoryRowV1(targetDigest, AUTHOR, row(n).kaUal)).toEqual(row(n));
  });

  it(`refuses a share past ${MAX_PAGED_SWM_INVENTORY_ROWS_V1} rows as an inventory-size failure`, async () => {
    const { store } = await pagedInventory([0, 1, 2]);
    const before = store.readSwmAuthorInventoryHeadDigestV1(SCOPE_DIGEST, AUTHOR);
    const plan = PagedInventoryIndex.prototype.plan;
    vi.spyOn(PagedInventoryIndex.prototype, 'plan').mockImplementation(function (this: PagedInventoryIndex, root, mutation) {
      const patch = plan.call(this, root, mutation);
      return patch.after === null ? patch : { ...patch, after: { ...patch.after, count: MAX_PAGED_SWM_INVENTORY_ROWS_V1 + 1 } };
    });
    const signDigest = signer();
    const failure = await maintainLaneSwmInventoryV1(store, PRIVATE_LANE, upsert(row(3), { signDigest })).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(SwmAuthorInventoryCodecErrorV1);
    expect(failure).toMatchObject({ code: 'swm-inventory-too-large' });
    expect(signDigest).not.toHaveBeenCalled();
    expect(store.readSwmAuthorInventoryHeadDigestV1(SCOPE_DIGEST, AUTHOR)).toBe(before);
  });

  it('refuses to roll a paged inventory back to a release without pages, and drops a staged one', async () => {
    const paged = await pagedInventory([0, 1, 2]);
    paged.store.close();
    expect(() => planRfc64InventoryRollbackV1(paged.home, 6)).toThrow(/paged private inventory/);
    await expect(prepareRfc64InventoryForRollbackV1(paged.home, 6)).rejects.toMatchObject({ reason: 'incompatible-inventory-head' });
    expect(planRfc64InventoryRollbackV1(paged.home, 7).action).toBe('none');

    const { home, store } = await createInventory();
    for (const n of [0, 1, 2]) await maintainLaneSwmInventoryV1(store, PRIVATE_LANE, upsert(row(n)));
    pageAboveCurrent(store);
    const offline = async (): Promise<string> => { throw new Error('signer offline'); };
    await expect(maintainLaneSwmInventoryV1(store, PRIVATE_LANE, upsert(row(3), { signDigest: offline }))).rejects.toThrow();
    expect(store.pagedInventory!.state(SCOPE_DIGEST, AUTHOR)).toBe('converting');
    store.close();
    expect(planRfc64InventoryRollbackV1(home, 6).action).toBe('downgrade');
    const lowered = await prepareRfc64InventoryForRollbackV1(home, 6);
    lowered.release();
    expect(lowered).toMatchObject({ outcome: 'downgraded', toVersion: 6 });

    // Forward again: the flat inventory is whole, and converts from the start.
    const reopened = await reopen(home);
    expect(reopened.readSwmAuthorInventorySnapshotV1(SCOPE_DIGEST, AUTHOR)?.rows).toHaveLength(3);
    expect(reopened.pagedInventory!.state(SCOPE_DIGEST, AUTHOR)).toBe('none');
    expect(await maintainLaneSwmInventoryV1(reopened, PRIVATE_LANE, upsert(row(3)))).toMatchObject({ status: 'applied' });
    expect(reopened.pagedInventory!.state(SCOPE_DIGEST, AUTHOR)).toBe('active');
  });

  it('keeps schema v7 as the rollback cutoff for pages when the current schema moves on', async () => {
    const paged = await pagedInventory([0, 1, 2]);
    paged.store.close();
    const sql = '../src/rfc64/inventory-v1/sql.js';
    vi.resetModules();
    vi.doMock(sql, async (importOriginal) => ({ ...await importOriginal<object>(), INVENTORY_V1_USER_VERSION: 8 }));
    try {
      const later = await import('../src/rfc64/inventory-v1/rollback.js');
      // A schema v7 target reads pages and local V2 heads whatever the current schema is.
      expect(later.planRfc64InventoryRollbackV1(paged.home, 7).action).toBe('none');
      expect(() => later.planRfc64InventoryRollbackV1(paged.home, 6)).toThrow(/paged private inventory/);
    } finally {
      vi.doUnmock(sql);
      vi.resetModules();
    }
  });
});

describe('paged inventory heads', () => {
  it('reads a stored head back through one parser, which pins its scope and author and bounds its text', async () => {
    const { home, store } = await pagedInventory([0, 1, 2]);
    store.close();
    const database = new DatabaseSync(resolveRfc64InventoryDatabasePathV1(home), { readOnly: true });
    let text: string;
    try {
      text = String(database.prepare('SELECT head_json FROM rfc64_swm_paged_heads WHERE namespace=?').get(SCOPE_DIGEST)!.head_json);
    } finally { database.close(); }
    const head = decodeStoredPagedInventoryHead(text, { namespace: SCOPE_DIGEST, issuer: AUTHOR });
    expect(head).toEqual(JSON.parse(text));
    expect(head.payload.root?.count).toBe(3);
    // Unpinned, the namespace must still be the scope's digest and the issuer its author.
    expect(parsePagedInventoryHead(JSON.parse(text))).toEqual(head);
    expect(() => decodeStoredPagedInventoryHead(text, { namespace: computeSwmAuthorInventoryScopeDigestV1(PUBLIC_SCOPE) })).toThrow(/authority/);
    expect(() => decodeStoredPagedInventoryHead(text, { issuer: OTHER_AUTHOR })).toThrow(/authority/);
    expect(() => decodeStoredPagedInventoryHead(text.padEnd(8193, ' '))).toThrow(/stored/);
    for (const value of [null, 42, Buffer.from(text)]) expect(() => decodeStoredPagedInventoryHead(value)).toThrow(/stored/);
  });

  it('signs only a head its own parser accepts, and never asks the signer for one it would refuse', async () => {
    const signDigest = signer();
    const input = { namespace: SCOPE_DIGEST, scope: SCOPE, issuer: AUTHOR, root: null, previous: null, issuedAt: ISSUED_AT,
      signer: { issuer: AUTHOR, signDigest } };
    const head = await signPagedInventoryHead(input);
    expect(decodeStoredPagedInventoryHead(JSON.stringify(head), { namespace: SCOPE_DIGEST, issuer: AUTHOR })).toEqual(head);
    const otherAuthor = { ...SCOPE, authorAddress: OTHER_AUTHOR };
    const refused: ReadonlyArray<readonly [Partial<typeof input>, RegExp]> = [
      [{ root: { id: 'a', digest: 'cd'.repeat(32), count: 1 } as never }, /root/],
      [{ root: { id: 'a'.repeat(64), digest: 'cd'.repeat(32), count: 2 } as never }, /root/],
      [{ namespace: computeSwmAuthorInventoryScopeDigestV1(PUBLIC_SCOPE) }, /scope/],
      [{ scope: otherAuthor, namespace: computeSwmAuthorInventoryScopeDigestV1(otherAuthor) }, /scope/],
    ];
    for (const [change, refusal] of refused) await expect(signPagedInventoryHead({ ...input, ...change })).rejects.toThrow(refusal);
    expect(signDigest).toHaveBeenCalledTimes(1);
  });

  it('refuses a head its author signed elsewhere whose root breaks the page rules', async () => {
    const signedElsewhere = async (root: unknown) => {
      const unsigned = { objectType: 'SwmAuthorInventoryHeadV3', issuer: AUTHOR, signatureSuite: 'eip191-personal-sign-digest-v1',
        signatureEvidence: { kind: 'none' }, payload: { namespace: SCOPE_DIGEST, scope: { ...SCOPE }, version: '0',
          previousHeadDigest: null, issuedAt: ISSUED_AT, root } } as const;
      const objectDigest = computeControlObjectDigestHex(unsigned);
      return { ...unsigned, objectDigest, signature: await wallet.signMessage(ethers.getBytes(objectDigest)) };
    };
    // The same envelope with no root parses, so each refusal below is its root's.
    expect(parsePagedInventoryHead(await signedElsewhere(null)).payload.root).toBeNull();
    for (const root of [{ id: 'a', digest: 'cd'.repeat(32), count: 1 }, { id: 'a'.repeat(64), digest: 'cd'.repeat(32), count: 2 }]) {
      const head = await signedElsewhere(root);
      expect(() => parsePagedInventoryHead(head)).toThrow(/root/);
    }
  });

  it('stores a signed head only as the exact successor of the head it planned from', async () => {
    const { store } = await pagedInventory([0, 1, 2]);
    const paged = store.pagedInventory!;
    const plan = paged.planMutation(SCOPE, { kind: 'upsert', row: row(3) });
    if (plan === 'flat' || plan.head === null) throw new Error('expected a plan over a paged head');
    const current = plan.head;
    const signDigest = signer();
    const sign = (change: Partial<Parameters<typeof signPagedInventoryHead>[0]> = {}) => signPagedInventoryHead({
      namespace: plan.namespace, scope: SCOPE, issuer: AUTHOR, root: plan.after, issuedAt: ISSUED_AT,
      previous: { version: current.payload.version, objectDigest: current.objectDigest }, signer: { issuer: AUTHOR, signDigest }, ...change,
    });
    const planned = await sign();
    const damaged = { ...planned, signature: `${planned.signature.slice(0, 10)}${planned.signature[10] === '0' ? '1' : '0'}${planned.signature.slice(11)}` };
    const refused: ReadonlyArray<readonly [SignedPagedInventoryHead, RegExp]> = [
      [await sign({ root: current.payload.root }), /not the planned successor/],
      [await sign({ previous: { version: current.payload.version, objectDigest: `0x${'ab'.repeat(32)}` } }), /not the planned successor/],
      [await sign({ previous: null }), /not the planned successor/],
      [damaged, /failed its checks/],
    ];
    for (const [head, reason] of refused) {
      expect(thrown(() => paged.commitMutation(plan, head))).toMatchObject({ code: 'swm-inventory-input', message: expect.stringMatching(reason) });
    }
    expect(thrown(() => paged.commitMutation({ ...plan, status: 'existing' }, planned))).toMatchObject({ code: 'swm-inventory-input' });
    // Nothing was stored: the head and the rows are still those the plan was made from.
    expect(store.readSwmAuthorInventoryHeadDigestV1(SCOPE_DIGEST, AUTHOR)).toBe(current.objectDigest);
    expect(store.readSwmAuthorInventoryRowV1(SCOPE_DIGEST, AUTHOR, row(3).kaUal)).toBeNull();

    expect(paged.commitMutation(plan, planned)).toBe('committed');
    expect(store.readSwmAuthorInventoryHeadDigestV1(SCOPE_DIGEST, AUTHOR)).toBe(planned.objectDigest);
    expect(store.readSwmAuthorInventoryRowV1(SCOPE_DIGEST, AUTHOR, row(3).kaUal)).toEqual(row(3));
  });

  it('activates staged pages only under a head chained to the flat head they replace', async () => {
    const { home, store } = await createInventory();
    const rows = Array.from({ length: 10 }, (_, n) => row(n));
    const flat = await mergeRfc64SwmAuthorInventoryRowsV1(store, { scope: SCOPE, rows, issuedAt: ISSUED_AT, signer: { issuer: AUTHOR, signDigest: signer() } });
    const paged = store.pagedInventory!;
    const staged = await paged.stageConversion(SCOPE);
    if (staged === null) throw new Error('expected a staged conversion');
    expect(staged).toMatchObject({ rows: 10, root: { count: 10 }, previous: { objectDigest: flat.snapshot.head.objectDigest } });
    const sign = (previous: Parameters<typeof signPagedInventoryHead>[0]['previous']) => signPagedInventoryHead({
      namespace: staged.namespace, scope: SCOPE, issuer: AUTHOR, root: staged.root, issuedAt: ISSUED_AT, previous,
      signer: { issuer: AUTHOR, signDigest: signer() },
    });
    for (const previous of [null, { version: staged.previous.version, objectDigest: `0x${'ab'.repeat(32)}` as const }]) {
      const head = await sign(previous);
      expect(thrown(() => paged.activateConversion(staged, head))).toMatchObject({ code: 'swm-inventory-input' });
    }
    // Still converting: the flat inventory rules, unchanged.
    expect(paged.state(SCOPE_DIGEST, AUTHOR)).toBe('converting');
    expect(store.readSwmAuthorInventorySnapshotV1(SCOPE_DIGEST, AUTHOR)?.head.objectDigest).toBe(flat.snapshot.head.objectDigest);

    const activation = await sign({ version: staged.previous.version, objectDigest: staged.previous.objectDigest });
    paged.activateConversion(staged, activation);
    expect(paged.state(SCOPE_DIGEST, AUTHOR)).toBe('active');
    expect(store.readSwmAuthorInventoryHeadDigestV1(SCOPE_DIGEST, AUTHOR)).toBe(activation.objectDigest);
    for (const n of [0, 9]) expect(store.readSwmAuthorInventoryRowV1(SCOPE_DIGEST, AUTHOR, row(n).kaUal)).toEqual(row(n));
    store.close();
    expectOnePagedAuthority(home);
  });
});

const ISSUED_AT = '1700000000200' as TimestampMsV1;

function scope(contextGraphId: string): SwmAuthorInventoryScopeV1 {
  return Object.freeze({
    networkId: 'otp:20430',
    contextGraphId,
    governanceChainId: '20430',
    governanceContractAddress: '0x2222222222222222222222222222222222222222',
    ownershipTransitionDigest: null,
    subGraphName: null,
    authorAddress: AUTHOR,
    era: '0',
  }) as SwmAuthorInventoryScopeV1;
}

function hex(...parts: Array<string | number>): string {
  return createHash('sha256').update(parts.join('\0')).digest('hex');
}

function row(n: number, version = '1'): SwmAuthorInventoryRowV1 {
  return Object.freeze({
    assertionCoordinate: `paged-asset-${n}-v${version}`,
    assertionVersion: version,
    kaUal: `did:dkg:otp:20430/${AUTHOR}/${100 + n}`,
    shareOperationId: `share-${n}-v${version}`,
    projectionDigest: `0x${hex('projection', n, version)}`,
    publicTripleCount: '17',
    privateTripleCount: '4',
    sealDigest: `0x${hex('seal', n, version)}`,
    sharedAt: '1700000000000',
    expiresAt: null,
  }) as SwmAuthorInventoryRowV1;
}

function signer() {
  return vi.fn((digest: `0x${string}`) => wallet.signMessage(digest));
}

function upsert(
  value: SwmAuthorInventoryRowV1,
  options: { signDigest?: (digest: `0x${string}`) => Promise<string>; scope?: SwmAuthorInventoryScopeV1; maxCasAttempts?: number } = {},
): MaintainRfc64SwmAuthorInventoryInputV1 {
  return {
    scope: options.scope ?? SCOPE,
    row: value,
    issuedAt: ISSUED_AT,
    signer: { issuer: AUTHOR, signDigest: options.signDigest ?? ((digest) => wallet.signMessage(digest)) },
    ...(options.maxCasAttempts === undefined ? {} : { maxCasAttempts: options.maxCasAttempts }),
  };
}

function removal(value: SwmAuthorInventoryRowV1): RemoveRfc64SwmAuthorInventoryInputV1 {
  return {
    scope: SCOPE,
    expectedRow: { kaUal: value.kaUal, assertionVersion: value.assertionVersion, sealDigest: value.sealDigest },
    issuedAt: ISSUED_AT,
    signer: { issuer: AUTHOR, signDigest: (digest) => wallet.signMessage(digest) },
  };
}

async function createInventory(): Promise<{ home: string; store: Rfc64InventoryV1Foundation }> {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'dkg-paged-inventory-')));
  directories.push(home);
  return { home, store: await reopen(home) };
}

async function reopen(home: string): Promise<Rfc64InventoryV1Foundation> {
  const store = await openInventoryV1(home);
  foundations.push(store);
  return store;
}

/** The next share of this scope crosses the threshold. */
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

function countApplies(): () => number {
  const apply = PagedInventoryIndex.prototype.apply;
  let count = 0;
  vi.spyOn(PagedInventoryIndex.prototype, 'apply').mockImplementation(function (this: PagedInventoryIndex, patch) {
    count += 1;
    return apply.call(this, patch);
  });
  return () => count;
}

/** The next write transaction's COMMIT fails: after it committed, or instead of committing.
 * With `after`, the first COMMIT once a write transaction has prepared a statement starting with it.
 */
function armCommitFault(fault: 'lost-commit-ack' | 'commit-refused', after?: string): () => boolean {
  const exec = DatabaseSync.prototype.exec;
  let armed = true;
  let writeStarted = false;
  let seen = after === undefined;
  if (after !== undefined) {
    const prepare = DatabaseSync.prototype.prepare;
    vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, sql: string) {
      if (writeStarted && sql.startsWith(after)) seen = true;
      return prepare.call(this, sql);
    });
  }
  vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql: string) {
    const statement = sql.trim().toUpperCase();
    if (armed && writeStarted && seen && statement === 'COMMIT') {
      armed = false;
      if (fault === 'commit-refused') throw new Error('injected refused SQLite commit');
      exec.call(this, sql);
      throw new Error('injected lost SQLite commit acknowledgement');
    }
    const result = exec.call(this, sql);
    if (statement === 'BEGIN IMMEDIATE') writeStarted = true;
    return result;
  });
  return () => !armed;
}

function thrown(operation: () => unknown): unknown {
  try {
    operation();
  } catch (error) {
    return error;
  }
  throw new Error('expected the operation to throw');
}

/** Exactly one authority for the scope: the paged head, with no flat head or checkpoint left. */
function expectOnePagedAuthority(home: string): void {
  expect(countRows(home, 'SELECT COUNT(*) AS n FROM rfc64_swm_paged_heads')).toBe(1);
  expect(countRows(home, 'SELECT COUNT(*) AS n FROM rfc64_swm_author_inventory_heads_v1 WHERE signed_head_envelope IS NOT NULL')).toBe(0);
  expect(countRows(home, 'SELECT COUNT(*) AS n FROM rfc64_swm_paged_migrations')).toBe(0);
}

function countRows(home: string, sql: string): number {
  const database = new DatabaseSync(resolveRfc64InventoryDatabasePathV1(home), { readOnly: true });
  try {
    return Number(database.prepare(sql).get()?.n);
  } finally { database.close(); }
}
