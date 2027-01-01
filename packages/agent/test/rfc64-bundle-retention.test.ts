// SPDX-License-Identifier: Apache-2.0
import { access, lutimes, mkdtemp, mkdir, writeFile, readdir, rm, symlink, utimes } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { assertCanonicalDigest, deriveAuthorCatalogScopeFromHeadV1, computeAuthorCatalogScopeDigestV1 } from '@origintrail-official/dkg-core';
import { verifyControlEnvelopeIssuerSignatureV1 } from '@origintrail-official/dkg-chain';
import { openRfc64PersistenceV1 } from '../src/rfc64/persistence-v1.js';
import { bundleRelativePath, fileDigest } from '../src/rfc64/bundle-layout.js';
import { RFC64_KA_BUNDLE_STORE_RELATIVE_PATH } from '../src/rfc64/persistence-layout-v1.js';
import { buildFixture } from './support/catalog-row-authorship-fixture.js';
import { sweepOldBundles } from '../src/rfc64/bundle-retention.js';

it('protects references from every head and recent files, and deletes nothing on an incomplete walk', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bundle-retention-'));
  const dir = join(root, 'bundles', '01');
  const file = (i: number) => bundleRelativePath(id(i)).split('/').at(-1)!;
  const digest = id;
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    for (let i = 1; i <= 4; i++) {
      const path = join(dir, file(i));
      await writeFile(path, 'bundle', { mode: 0o600 });
      if (i !== 4) await utimes(path, 1, 1);
    }
    await symlink(join(dir, file(1)), join(dir, file(5)));
    await lutimes(join(dir, file(5)), 1, 1);
    await expect(sweepOldBundles(root, async function* () {
      yield digest(1); throw new Error('missing bucket');
    })).rejects.toThrow('missing bucket');
    expect(await readdir(dir)).toHaveLength(5);
    const count = await sweepOldBundles(root, async function* () {
      yield digest(2); yield digest(1); yield digest(2);
    });
    expect(count).toBe(1);
    expect((await readdir(dir)).sort()).toEqual([1, 2, 4, 5].map(file));
  } finally { await rm(root, { recursive: true, force: true }); }
});

const id = (i: number) => {
  const digest = `0x01${String(i).padStart(62, '0')}`;
  assertCanonicalDigest(digest);
  return digest;
};

const { block, attempts } = vi.hoisted(() => ({ block: new Set<string>(), attempts: [] as string[] }));
vi.mock('node:fs/promises', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return { ...fs, unlink: (file: string) => {
    if (file.endsWith('.bundle')) attempts.push(file);
    if (block.has(file)) throw new Error('file busy');
    return fs.unlink(file);
  } };
});

it('continues after unlink failure, observes the grace boundary and caps each sweep', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bundle-limit-'));
  const shard = join(root, 'bundles', '01');
  const path = (i: number) => join(root, bundleRelativePath(id(i)));
  const now = 1_800_000_000_000;
  const cutoff = (now - 86_400_000) / 1000;
  try {
    await mkdir(shard, { recursive: true, mode: 0o700 });
    for (let i = 0; i <= 258; i++) {
      await writeFile(path(i), 'orphan');
      await utimes(path(i), cutoff, i === 258 ? cutoff + 1 : cutoff - 1);
    }
    for (let i = 0; i < 257; i++) block.add(path(i));
    const sweep = () => sweepOldBundles(root, async function* () {}, now);
    attempts.length = 0;
    expect(await sweep()).toBe(0);
    expect(attempts).toHaveLength(256);
    expect(attempts.at(-1)).toBe(path(255));
    expect(await readdir(shard)).toHaveLength(259);
    // The same prefix stays blocked, but the tail must be reachable.
    expect(await sweep()).toBe(1);
    expect(attempts.slice(256)).toEqual([path(256), path(257)]);
    await expect(access(path(257))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readdir(shard)).toHaveLength(258);
    block.clear();
    expect(await sweep()).toBe(256);
    expect(await sweep()).toBe(1);
    expect(await readdir(shard)).toHaveLength(1);
    await access(path(258));
  } finally { block.clear(); await rm(root, { recursive: true, force: true }); }
}, 30_000);

it('resumes within one retained shard and skips malformed or misplaced names', async () => {
  const root = await mkdtemp(join(tmpdir(), 'bundle-budget-'));
  const shard = join(root, 'bundles', '01');
  const path = (i: number) => join(root, bundleRelativePath(id(i)));
  try {
    await mkdir(shard, { recursive: true, mode: 0o700 });
    expect(fileDigest('01', path(1).split('/').at(-1)!)).toBe(id(1));
    expect(fileDigest('02', path(1).split('/').at(-1)!)).toBeNull();
    expect(fileDigest('01', '01.bundle')).toBeNull();
    for (let i = 1; i <= 2051; i++) await writeFile(path(i), 'saved');
    async function* retained() { for (let i = 3; i <= 2048; i++) yield id(i); }
    const now = Date.now() + 90_000_000;
    expect(await sweepOldBundles(root, retained, now)).toBe(2);
    await access(path(2051));
    expect(await sweepOldBundles(root, retained, now)).toBe(3);
    await expect(access(path(2051))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readdir(shard)).toHaveLength(2046);
  } finally { await rm(root, { recursive: true, force: true }); }
}, 30_000);

it.each([false, true])('reopens both applied and staged catalogs before deletion, missing bucket %s', async missing => {
  const dir = await mkdtemp(join(tmpdir(), 'bundle-reopen-'));
  const open = () => openRfc64PersistenceV1(dir, { yieldAfterPurgeBatch: async () => undefined });
  const root = join(dir, RFC64_KA_BUNDLE_STORE_RELATIVE_PATH);
  const path = (i: number) => join(root, bundleRelativePath(id(i)));
  let store = await open();
  try {
    await mkdir(join(root, 'bundles', '01'), { recursive: true, mode: 0o700 });
    for (const i of [4, 1, 2, 3]) {
      await writeFile(path(i), 'saved', { mode: 0o600 });
      await utimes(path(i), 1, 1);
      if (i === 4) continue;
      if (i === 3) break;
      const list = await buildFixture({ mode: 'direct', blobDigest: id(i), rowCount: 2, laterBlobDigest: id(4),
        contextGraphId: `0x1111111111111111111111111111111111111111/catalog-${i}` });
      for (const envelope of [list.delegation, list.head, list.directory, list.bucket]) {
        if (missing && i === 2 && envelope === list.bucket) continue;
        await store.controlObjects.stageVerifiedObjects([{ envelope, issuerSignature: await verifyControlEnvelopeIssuerSignatureV1(envelope) }]);
      }
      const scope = deriveAuthorCatalogScopeFromHeadV1(list.head.payload);
      store.inventory.compareAndSwapAppliedCatalogHeadV1({
        catalogScopeDigest: computeAuthorCatalogScopeDigestV1(scope), authorAddress: scope.authorAddress,
        currentCatalogHeadDigest: list.head.objectDigest, expectedCurrentCatalogHeadDigest: null,
        catalogVersion: list.head.payload.version, inventoryRowCount: list.head.payload.totalRows,
        appliedInventoryDigest: list.directory.objectDigest, stageOnly: i === 2,
      });
    }
    await store.close();
    store = await open();
    expect(store.inventory.listAppliedCatalogHeadsV1()).toHaveLength(2);
    await access(path(1));
    await access(path(2));
    await access(path(4));
    if (missing) await access(path(3));
    else await expect(access(path(3))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally { await store.close(); await rm(dir, { recursive: true, force: true }); }
}, 30_000);
