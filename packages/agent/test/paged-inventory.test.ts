import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import {
  canonicalizeSwmAuthorInventoryRowsBytesV1,
  snapshotSwmAuthorInventoryRowV1,
  type SwmAuthorInventoryRowV1,
} from '@origintrail-official/dkg-core';
import { PagedInventoryIndex, parsePagedInventoryRoot, verifyPagedCatalogRows, type PagedInventoryRoot } from '../src/rfc64/inventory-v1/paged-inventory.js';
import { PAGED_INVENTORY_OBJECT_SQL } from '../src/rfc64/inventory-v1/paged-inventory-sql.js';
import type { SwmAuthorInventoryMutationV1 } from '../src/rfc64/inventory-v1/swm-author-inventory-contracts.js';

const namespace = 'synthetic-qualified-author/private-graph';
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
function row(id: number) {
  return snapshotSwmAuthorInventoryRowV1({
    assertionCoordinate: 'audit-' + id, assertionVersion: '1',
    kaUal: 'did:dkg:evm:31337/0x' + 'ab'.repeat(20) + '/' + id,
    shareOperationId: 'share-' + id, projectionDigest: '0x' + digest('projection' + id), publicTripleCount: '15',
    privateTripleCount: '0', sealDigest: '0x' + digest('seal' + id), sharedAt: '1700000000000', expiresAt: null,
  });
}
function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(Object.values(PAGED_INVENTORY_OBJECT_SQL).join(';'));
  const index = new PagedInventoryIndex(db, namespace);
  let root: PagedInventoryRoot | null = null;
  return { db, index, get root() { return root; }, change(mutation: SwmAuthorInventoryMutationV1) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const patch = index.plan(root, mutation);
      index.apply(patch);
      db.exec('COMMIT');
      root = patch.after;
      return patch;
    } catch (error) { db.exec('ROLLBACK'); throw error; }
  }};
}

// Independent set construction walks all leaves at once; it does not reuse the
// incremental Patricia insertion, compaction, serialization or hashing routines.
function reference(rows: readonly SwmAuthorInventoryRowV1[]): PagedInventoryRoot | null {
  if (!rows.length) return null;
  const input = rows.map(row => ({
    key: digest('dkg-swm-local-key-v3\0' + row.kaUal),
    text: Buffer.from(canonicalizeSwmAuthorInventoryRowsBytesV1([row])).toString('utf8'),
  })).sort((a, b) => a.key.localeCompare(b.key));
  function build(items: typeof input): PagedInventoryRoot {
    const first = items[0]!.key;
    const last = items.at(-1)!.key;
    let depth = 0;
    while (depth < 64 && first[depth] === last[depth]) depth++;
    const id = first.slice(0, depth);
    let text = items[0]!.text;
    if (items.length > 1) {
      const groups = new Map<string, typeof items>();
      for (const item of items) {
        const key = item.key[depth]!;
        const group = groups.get(key) ?? [];
        group.push(item);
        groups.set(key, group);
      }
      const children = [...groups.values()].map(build);
      text = JSON.stringify(children.map(child => [child.id, child.digest, child.count]));
    }
    const count = items.length;
    return { id, count, digest: digest(['dkg-swm-local-page-v3', namespace, id, count, text].join('\0')) };
  }
  return build(input);
}
describe('private incremental SWM inventory', () => {
  it('matches an independently rebuilt full set through splits, revisions, replay, collapse and empty', () => {
    const f = fixture();
    try {
      const rows = Array.from({length:125}, (_,i)=>row(i));
      const current = new Map<string, SwmAuthorInventoryRowV1>();
      // 37 and 125 are coprime so every row enters once in a non-key order.
      for (let i = 0; i < rows.length; i++) {
        const r = rows[(i * 37) % rows.length]!;
        f.change({ kind: 'upsert', row: r }); current.set(r.kaUal, r);
      }
      expect(f.root).toEqual(reference([...current.values()]));
      const updated = snapshotSwmAuthorInventoryRowV1({...rows[9], assertionVersion:'2', shareOperationId:'new-share'});
      current.set(updated.kaUal, updated);
      expect(f.change({ kind:'upsert',row:updated }).status).toBe('applied');
      expect(f.change({ kind:'upsert',row:updated }).status).toBe('existing');
      expect(f.change({ kind:'remove',kaUal:row(999).kaUal }).status).toBe('absent');
      expect(f.root).toEqual(reference([...current.values()]));
      for (const i of [0, 9, 17, 89]) {
        expect(f.index.get(f.root, rows[i]!.kaUal)).toEqual(current.get(rows[i]!.kaUal));
      }
      for (const r of rows) {
        expect(f.change({kind:'remove',kaUal:r.kaUal}).status).toBe('applied');
        current.delete(r.kaUal);
        if ([100,50,5,2,1,0].includes(current.size)) expect(f.root).toEqual(reference([...current.values()]));
      }
      expect(f.db.prepare('SELECT COUNT(*) AS n FROM rfc64_swm_paged_nodes').get()?.n).toBe(0);
    } finally { f.db.close(); }
  });
  it('authenticates an exact bounded catalog in canonical order and reads no pages for larger roots', () => {
    const f = fixture();
    try {
      const rows = [row(9), row(10), row(100)];
      for (const item of rows.slice().reverse()) f.change({ kind: 'upsert', row: item });
      const pages = f.index.catalogPages(f.root);
      expect(verifyPagedCatalogRows(namespace, f.root, pages)).toEqual(rows);
      expect(() => verifyPagedCatalogRows(namespace, f.root, pages.slice(1))).toThrow();
      expect(() => verifyPagedCatalogRows(namespace, f.root, [...pages, pages[0]!])).toThrow();
      f.index.resetMetrics();
      expect(f.index.catalogPages({ ...f.root!, count: 1025 })).toEqual([]);
      expect(f.index.metrics.pagesRead).toBe(0);
    } finally { f.db.close(); }
  });
  it('parses a page reference with the same rules as the pages that hold it', () => {
    const f = fixture();
    try {
      for (const id of [1, 2, 3]) f.change({kind:'upsert',row:row(id)});
      const root = f.root!;
      const parsed = parsePagedInventoryRoot(JSON.parse(JSON.stringify(root)));
      expect(parsed).toEqual(root);
      expect(Object.isFrozen(parsed)).toBe(true);
      const leaf = { id: 'a'.repeat(64), digest: root.digest, count: 1 };
      expect(parsePagedInventoryRoot(leaf)).toEqual(leaf);
      for (const value of [
        null, [], 'root', [root.id, root.digest, root.count], { ...root, extra: 1 }, { id: root.id, digest: root.digest },
        // Only a full 64-nibble id names one row; any shorter id is a branch of at least two.
        { id: 'a', digest: root.digest, count: 1 }, { ...leaf, count: 2 },
        { ...root, digest: root.digest.toUpperCase() }, { ...root, count: 2.5 }, { ...root, id: 'g' },
      ]) expect(() => parsePagedInventoryRoot(value), JSON.stringify(value)).toThrow(/page reference/);
    } finally { f.db.close(); }
  });
  it('reads only the named leaf, answers missing keys and rejects altered or foreign paths', () => {
    const f = fixture();
    try {
      const rows = Array.from({length:75},(_,i)=>row(i));
      for (const r of rows) f.change({kind:'upsert',row:r});
      const target = rows[21]!;
      f.index.resetMetrics();
      expect(f.index.get(f.root,target.kaUal)).toEqual(target);
      expect(f.index.metrics.rowsRead).toBe(1);
      expect(f.index.get(f.root,row(991).kaUal)).toBeNull();
      // Another namespace holds none of these pages.
      expect(()=>new PagedInventoryIndex(f.db,'other').get(f.root,target.kaUal)).toThrow(/missing/);
      const root = f.db.prepare('SELECT body FROM rfc64_swm_paged_nodes WHERE namespace=? AND id=?').get(namespace, f.root!.id)?.body as Uint8Array;
      const alter = f.db.prepare('UPDATE rfc64_swm_paged_nodes SET body=? WHERE namespace=? AND id=?');
      for (const body of [Buffer.concat([root, Buffer.from(' ')]), Buffer.from('[]')]) {
        alter.run(body, namespace, f.root!.id);
        expect(()=>f.index.get(f.root,target.kaUal)).toThrow(/commitment/);
      }
    } finally { f.db.close(); }
  });
  it('compresses a naturally skewed key prefix and answers absence outside it without reading a page', () => {
    const f = fixture();
    try {
      // Real canonical identities with a shared three-nibble SHA prefix.
      const selected: SwmAuthorInventoryRowV1[] = [];
      const prototype = row(0).kaUal;
      for (let id = 0; selected.length < 12; id++) {
        const key = prototype.slice(0, prototype.lastIndexOf('/') + 1) + id;
        if (digest('dkg-swm-local-key-v3\0' + key).startsWith('abc')) selected.push(row(id));
      }
      for (const item of selected) f.change({kind:'upsert',row:item});
      expect(f.root!.id).toMatch(/^abc/);
      expect(f.root).toEqual(reference(selected));
      f.index.resetMetrics();
      expect(f.index.get(f.root, row(0).kaUal)).toBeNull();
      expect(f.index.metrics.pagesRead).toBe(0);
      for (const item of selected) {
        f.index.resetMetrics();
        expect(f.index.get(f.root, item.kaUal)).toEqual(item);
        expect(f.index.metrics.rowsRead).toBe(1);
        expect(f.index.metrics.pagesRead).toBeLessThanOrEqual(65);
      }
    } finally { f.db.close(); }
  });
  it('rejects trailing NUL and malformed UTF-8 in SQLite secondary keys', () => {
    const f = fixture();
    try {
      const item = row(7);
      f.change({kind:'upsert',row:item});
      const alter = f.db.prepare('UPDATE rfc64_swm_paged_nodes SET share_operation_id=CAST(? AS TEXT) WHERE id=?');
      for (const raw of [Buffer.from(item.shareOperationId + '\0suffix'),Buffer.from([0xff]),Buffer.alloc(257,97)]) {
        alter.run(raw,f.root!.id);
        expect(()=>f.index.get(f.root,item.kaUal)).toThrow(/identity/);
      }
    } finally { f.db.close(); }
  });
  it('asks its executor whether the write transaction is open, and runs no SQL to find out', () => {
    const f = fixture();
    try {
      let open = false;
      const index = new PagedInventoryIndex(f.db, namespace, {
        prepare: sql => f.db.prepare(sql), statement: operation => operation(), inTransaction: () => open,
      });
      const patch = index.plan(null, {kind:'upsert',row:row(5)});
      // An open SQLite transaction is not enough: the store that opened it has to say so.
      f.db.exec('BEGIN IMMEDIATE');
      expect(()=>index.apply(patch)).toThrow(/transaction/);
      open = true;
      const exec = vi.spyOn(f.db, 'exec');
      index.apply(patch);
      expect(exec).not.toHaveBeenCalled();
      exec.mockRestore();
      f.db.exec('COMMIT');
      expect(f.index.get(patch.after,row(5).kaUal)).toEqual(row(5));
    } finally { f.db.close(); }
  });
  it('preserves predecessor on duplicate secondary identity, fences cross-store or reused plans', () => {
    const f=fixture();
    try {
      const first = row(1);
      f.change({kind:'upsert',row:first});
      const before = f.root;
      for (const conflict of [{shareOperationId:first.shareOperationId},{assertionCoordinate:first.assertionCoordinate}]) {
        expect(()=>f.change({kind:'upsert',row:snapshotSwmAuthorInventoryRowV1({...row(2),...conflict})})).toThrow(/UNIQUE/);
        expect(f.root).toEqual(before);
        expect(f.index.get(f.root,first.kaUal)).toEqual(first);
        expect(f.index.get(f.root,row(2).kaUal)).toBeNull();
      }
      const patch = f.index.plan(f.root,{kind:'upsert',row:row(3)});
      expect(()=>f.index.apply(patch)).toThrow(/transaction/);
      f.db.exec('BEGIN IMMEDIATE');
      expect(()=>new PagedInventoryIndex(f.db,'other').apply(patch)).toThrow(/unknown/);
      f.index.apply(patch);
      expect(()=>f.index.apply(patch)).toThrow(/already applied/);
      f.db.exec('ROLLBACK');
      expect(f.index.get(f.root,first.kaUal)).toEqual(first);
    } finally { f.db.close(); }
  });
});
