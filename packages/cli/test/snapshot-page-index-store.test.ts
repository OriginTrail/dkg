import { mkdtemp, rm, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DashboardDB, SCHEMA_VERSION } from '@origintrail-official/dkg-node-ui';
import { FileWorkspacePublicSnapshotStore, type SnapshotPageIndexRecord } from '@origintrail-official/dkg-publisher';
import { SqliteSnapshotPageIndexStore } from '../src/daemon/snapshot-page-index-store.js';
import { createPublicSnapshotStore } from '../src/publisher-runner.js';

import { TEST_SNAPSHOT_CONFIG } from '../../../scripts/testing/snapshot-storage.js';

const DIGEST = `sha256:${'c'.repeat(64)}`;

describe('SqliteSnapshotPageIndexStore', () => {
  let directory: string | undefined;
  let dashboard: DashboardDB | undefined;

  afterEach(async () => {
    dashboard?.close();
    if (directory) await rm(directory, { recursive: true, force: true });
    dashboard = undefined;
    directory = undefined;
  });

  it('upserts one binary row per digest and preserves it across database reopen', async () => {
    directory = await mkdtemp(join(tmpdir(), 'dkg-snapshot-index-db-'));
    dashboard = new DashboardDB({ dataDir: directory });
    const store = new SqliteSnapshotPageIndexStore(dashboard);
    const first = makeRecord(new Uint8Array(16), 'first-checksum');
    const replacement = makeRecord(
      Uint8Array.from([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 44]),
      'replacement-checksum',
    );

    await store.upsert(first);
    await store.upsert(replacement);
    expect(await store.get(DIGEST)).toEqual(replacement);
    expect(await store.get(`sha256:${'d'.repeat(64)}`)).toBeNull();

    dashboard.close();
    dashboard = new DashboardDB({ dataDir: directory });
    const reopenedStore = new SqliteSnapshotPageIndexStore(dashboard);
    expect(await reopenedStore.get(DIGEST)).toEqual(replacement);
  });

  it('persists a new snapshot index and serves pages after SQLite and store reopen', async () => {
    directory = await mkdtemp(join(tmpdir(), 'dkg-snapshot-index-db-'));
    dashboard = new DashboardDB({ dataDir: directory });
    const pageIndexes = new SqliteSnapshotPageIndexStore(dashboard);
    const snapshots = createPublicSnapshotStore(directory, TEST_SNAPSHOT_CONFIG, { pageIndexStore: pageIndexes })!;
    const quads = Array.from({ length: 300 }, (_, index) => ({
      subject: `urn:snapshot:sqlite:reopen:${index}`,
      predicate: 'http://schema.org/value',
      object: `"${index}"`,
      graph: '',
    }));

    await snapshots.putSnapshot({
      digest: DIGEST,
      quads,
    });

    expect(await pageIndexes.get(DIGEST)).toMatchObject({
      snapshotDigest: DIGEST,
      formatVersion: 1,
      stride: 128,
      offsetCount: 3,
    });

    dashboard.close();
    dashboard = new DashboardDB({ dataDir: directory });
    const reopenedSnapshots = createPublicSnapshotStore(
      directory,
      TEST_SNAPSHOT_CONFIG,
      { pageIndexStore: new SqliteSnapshotPageIndexStore(dashboard) },
    )!;
    await expect(reopenedSnapshots.getSnapshotPage!(DIGEST, 257, 20))
      .resolves.toEqual(quads.slice(257, 277));
  });

  it('removes derived indexes idempotently without touching another digest', async () => {
    directory = await mkdtemp(join(tmpdir(), 'dkg-snapshot-index-db-'));
    dashboard = new DashboardDB({ dataDir: directory });
    const store = new SqliteSnapshotPageIndexStore(dashboard);
    const record = makeRecord(new Uint8Array(16), 'retired');
    const other = { ...record, snapshotDigest: `sha256:${'d'.repeat(64)}` };
    await store.upsert(record);
    await store.upsert(other);
    await store.delete(DIGEST);
    await store.delete(DIGEST);
    expect(await store.get(DIGEST)).toBeNull();
    expect(await store.get(other.snapshotDigest)).toEqual(other);
  });

  it('lists rows in digest order and deletes a listed row only while it is unchanged', async () => {
    directory = await mkdtemp(join(tmpdir(), 'dkg-snapshot-index-db-'));
    dashboard = new DashboardDB({ dataDir: directory });
    const store = new SqliteSnapshotPageIndexStore(dashboard);
    const digests = ['a', 'b', 'c'].map((digit) => `sha256:${digit.repeat(64)}`);
    const row = (snapshotDigest: string) => ({ ...makeRecord(new Uint8Array(16), 'listed'), snapshotDigest });
    const listed = digests.map((snapshotDigest) => (
      { snapshotDigest, modificationFingerprint: row(snapshotDigest).modificationFingerprint }));
    for (const digest of [...digests].reverse()) await store.upsert(row(digest));

    expect(await store.list('', 2)).toEqual(listed.slice(0, 2));
    expect(await store.list(digests[1]!, 2)).toEqual(listed.slice(2));
    expect(await store.list(digests[2]!, 2)).toEqual([]);

    const rewritten = { ...row(digests[0]!), modificationFingerprint: 'mtimeMs:3;ctimeMs:4' };
    await store.upsert(rewritten);
    expect(await store.deleteListed(listed[0]!)).toBe(false);
    expect(await store.get(digests[0]!)).toEqual(rewritten);
    expect(await store.deleteListed(listed[1]!)).toBe(true);
    expect(await store.deleteListed(listed[1]!)).toBe(false);
    expect((await store.list('', 10)).map((entry) => entry.snapshotDigest)).toEqual([digests[0], digests[2]]);
  });

  it('removes the SQLite row with an evicted snapshot, and sweeps a row that was orphaned earlier', async () => {
    directory = await mkdtemp(join(tmpdir(), 'dkg-snapshot-index-db-'));
    dashboard = new DashboardDB({ dataDir: directory });
    const pageIndexes = new SqliteSnapshotPageIndexStore(dashboard);
    const snapshotDirectory = join(directory, 'snapshots');
    const [evicted, kept, orphaned] = ['a', 'b', 'c'].map((digit) => `sha256:${digit.repeat(64)}`) as [string, string, string];
    let availableBytes = 1024 ** 3;
    const snapshots = new FileWorkspacePublicSnapshotStore(snapshotDirectory, pageIndexes, {
      gc: { triggerFreeBytes: 1024 ** 2, targetFreeBytes: 1024 ** 3, hardReserveBytes: 0, minAgeMs: 60_000 },
      getAvailableBytes: async () => availableBytes,
    });
    snapshots.stopGarbageCollection();
    const quads = [{ subject: 'urn:s', predicate: 'urn:p', object: '"o"', graph: '' }];
    await snapshots.putSnapshot({ digest: evicted, quads });
    await snapshots.putSnapshot({ digest: kept, quads });
    await pageIndexes.upsert({ ...makeRecord(new Uint8Array(16), 'orphaned'), snapshotDigest: orphaned });
    await utimes(join(snapshotDirectory, 'aa', 'aa', `${'a'.repeat(64)}.nq`), 0, 0);
    availableBytes = 0;

    expect(await snapshots.collectGarbage()).toMatchObject({ deletedSnapshots: 1, failedDeletions: 0 });
    expect((await pageIndexes.list('', 10)).map((entry) => entry.snapshotDigest)).toEqual([kept]);
    expect(await snapshots.getSnapshotPage(kept, 0, 1)).toEqual(quads);
  });

  it('migrates an existing version-30 node database before adapter use', async () => {
    directory = await mkdtemp(join(tmpdir(), 'dkg-snapshot-index-db-'));
    dashboard = new DashboardDB({ dataDir: directory });
    dashboard.db.exec('DROP TABLE snapshot_page_indexes;');
    dashboard.db.pragma('user_version = 30');
    dashboard.close();

    dashboard = new DashboardDB({ dataDir: directory });
    const pageIndexes = new SqliteSnapshotPageIndexStore(dashboard);
    const record = makeRecord(new Uint8Array(16), 'migrated-checksum');
    await pageIndexes.upsert(record);

    expect(await pageIndexes.get(DIGEST)).toEqual(record);
    expect(dashboard.db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
  });

  it('falls back to the snapshot when the real SQLite connection cannot read or write', async () => {
    directory = await mkdtemp(join(tmpdir(), 'dkg-snapshot-index-db-'));
    dashboard = new DashboardDB({ dataDir: directory });
    const pageIndexes = new SqliteSnapshotPageIndexStore(dashboard);
    const quads = Array.from({ length: 260 }, (_, index) => ({
      subject: `urn:snapshot:sqlite-failure:${index}`,
      predicate: 'http://schema.org/value',
      object: `"${index}"`,
      graph: '',
    }));
    await createPublicSnapshotStore(directory, TEST_SNAPSHOT_CONFIG, { pageIndexStore: pageIndexes })!
      .putSnapshot({ digest: DIGEST, quads });
    dashboard.close();
    dashboard = undefined;

    const fallbackStore = createPublicSnapshotStore(directory, TEST_SNAPSHOT_CONFIG, { pageIndexStore: pageIndexes })!;
    await expect(fallbackStore.getSnapshotPage!(DIGEST, 257, 20))
      .resolves.toEqual(quads.slice(257));
    await expect(fallbackStore.putSnapshot({
      digest: `sha256:${'d'.repeat(64)}`,
      quads,
    })).resolves.toMatchObject({ ref: `sha256:${'d'.repeat(64)}` });
  });
});

function makeRecord(offsetsBlob: Uint8Array, checksum: string): SnapshotPageIndexRecord {
  return {
    snapshotDigest: DIGEST,
    formatVersion: 1,
    stride: 128,
    snapshotFileSize: 300,
    modificationFingerprint: 'mtimeMs:1;ctimeMs:2',
    offsetCount: 2,
    offsetsBlob,
    checksum,
  };
}
