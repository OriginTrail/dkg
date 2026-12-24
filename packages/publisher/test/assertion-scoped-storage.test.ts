// SPDX-License-Identifier: Apache-2.0
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OxigraphStore, GraphSetIndexStore, SharedMemoryLiteralBlobStore, type Quad } from '@origintrail-official/dkg-storage';
import {
  assertionScopedGraphUri, assertionScopedHasQuads, createAssertionScopedGraphReplacement,
  deleteAssertionScopedQuads, dropAssertionScopedGraphs, readAssertionScopedQuads,
  restoreAssertionScopedGraphSnapshot, snapshotAssertionScopedGraphs,
} from '../src/assertion-scoped-graphs.js';

const root = 'urn:draft';
const logical: Quad[] = [
  { subject: 'urn:s', predicate: 'urn:p', object: '"default"', graph: '' },
  { subject: 'urn:s', predicate: 'urn:p', object: '"named-a"', graph: 'urn:a' },
  { subject: 'urn:s', predicate: 'urn:p', object: '"named-b"', graph: 'urn:b' },
];
const physical = logical.map(quad => ({ ...quad, graph: assertionScopedGraphUri(root, quad.graph) }));
const sorted = (quads: readonly Quad[]) => quads.map(quad => JSON.stringify(quad)).sort();
let store: OxigraphStore;
beforeEach(async () => {
  store = new OxigraphStore();
  await store.insert(physical);
});
afterEach(async () => { vi.restoreAllMocks(); await store.close(); });

describe('assertion-scoped draft storage', () => {
  it('reads only the assertion family through the literal-blob wrapper, without global inventory', async () => {
    await store.insert(Array.from({ length: 200 }, (_, i) => ({
      subject: 'urn:s', predicate: 'urn:p', object: '"unrelated"', graph: `urn:other:${i}`,
    })));
    const indexed = new GraphSetIndexStore(store);
    await indexed.listGraphs(); // Production index warm-up is node work, not per-promote work.
    const global = vi.spyOn(store, 'listGraphs').mockRejectedValue(new Error('global inventory forbidden'));
    const prefix = vi.spyOn(indexed, 'readGraphInventory');
    const has = vi.spyOn(store, 'hasGraph');
    // These draft reads never write blobs, so no blob-directory creation is needed.
    const wrapped = new SharedMemoryLiteralBlobStore(indexed, { blobDir: '/unused-draft-read-blobs', thresholdBytes: 1000 });
    expect(sorted(await readAssertionScopedQuads(wrapped, root))).toEqual(sorted(logical));
    expect(global).not.toHaveBeenCalled();
    expect(prefix).toHaveBeenCalledTimes(1);
    expect(prefix.mock.calls[0][0]).toContain(root);
    expect(has).toHaveBeenCalledWith(root, undefined);
  });

  it('restores logical graph names on reads and physical names in rollback snapshots', async () => {
    expect(sorted(await readAssertionScopedQuads(store, root))).toEqual(sorted(logical));
    const snapshot = await snapshotAssertionScopedGraphs(store, root);
    expect(sorted(snapshot.quads)).toEqual(sorted(physical));
    await dropAssertionScopedGraphs(store, root);
    expect(await assertionScopedHasQuads(store, root)).toBe(false);
    await restoreAssertionScopedGraphSnapshot(store, snapshot);
    expect(sorted(await readAssertionScopedQuads(store, root))).toEqual(sorted(logical));
  });

  for (const failAt of [1, 2, 3]) {
    it(`restores only successful drops when family drop ${failAt} fails`, async () => {
      const replacement = createAssertionScopedGraphReplacement(store, await snapshotAssertionScopedGraphs(store, root));
      const drop = store.dropGraph.bind(store);
      const deleted: string[] = [];
      let attempts = 0;
      const failure = new Error('drop failed');
      vi.spyOn(store, 'dropGraph').mockImplementation(async graph => {
        if (++attempts === failAt) throw failure;
        await drop(graph);
        deleted.push(graph);
      });
      const insert = vi.spyOn(store, 'insert');
      await expect(replacement.drop()).rejects.toBe(failure);
      expect(deleted).toHaveLength(failAt - 1);
      expect(deleted).not.toContain(root);
      await replacement.restoreDropped();
      if (deleted.length === 0) expect(insert).not.toHaveBeenCalled();
      else expect(insert).toHaveBeenCalledExactlyOnceWith(physical.filter(quad => deleted.includes(quad.graph)));
      expect(sorted(await readAssertionScopedQuads(store, root))).toEqual(sorted(logical));
    });
  }

  it('removes stale children on replacement and restores the prior family on subsequent failure', async () => {
    const replacement = createAssertionScopedGraphReplacement(store, await snapshotAssertionScopedGraphs(store, root));
    await replacement.drop();
    expect(await store.listGraphs()).toEqual([]);
    const failure = new Error('replacement insert failed');
    vi.spyOn(store, 'insert').mockRejectedValueOnce(failure);
    await expect(store.insert([{ ...physical[0], object: '"new"' }])).rejects.toBe(failure);
    await replacement.restoreDropped();
    expect(sorted(await readAssertionScopedQuads(store, root))).toEqual(sorted(logical));
  });

  it('deletes requested logical quads and prunes only an empty named child', async () => {
    const unrelated: Quad = { subject: 'urn:s', predicate: 'urn:p', object: '"other"', graph: 'urn:unrelated' };
    await store.insert([unrelated]);
    await deleteAssertionScopedQuads(store, root, [logical[1]]);
    expect(sorted(await readAssertionScopedQuads(store, root))).toEqual(sorted([logical[0], logical[2]]));
    expect(await store.listGraphs()).not.toContain(physical[1].graph);
    expect(await store.hasGraph('urn:unrelated')).toBe(true);
  });

  for (const canonical of [root, physical[1].graph]) {
    it(`preserves the canonical target ${canonical} while dropping obsolete family members`, async () => {
      await dropAssertionScopedGraphs(store, root, { preserveGraph: canonical });
      expect(await store.listGraphs()).toEqual([canonical]);
    });
  }

  it('checks execution authority before every physical drop and leaves the root until last', async () => {
    const drops: string[] = [];
    const drop = store.dropGraph.bind(store);
    vi.spyOn(store, 'dropGraph').mockImplementation(async graph => { drops.push(graph); await drop(graph); });
    const assertCurrent = vi.fn(async () => {
      if (drops.length === 1) throw new Error('revoked');
    });
    await expect(dropAssertionScopedGraphs(store, root, { beforeDrop: assertCurrent })).rejects.toThrow('revoked');
    expect(assertCurrent).toHaveBeenCalledTimes(2);
    expect(drops).toHaveLength(1);
    expect(await store.hasGraph(root)).toBe(true);
  });
});
