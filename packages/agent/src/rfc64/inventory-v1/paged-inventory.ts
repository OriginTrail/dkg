import { createHash } from 'node:crypto';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import {
  assertCanonicalDeterministicUalV1,
  compareSwmAuthorInventoryRowsV1,
  MAX_AUTHOR_CATALOG_BUCKET_ROWS_V1,
  canonicalizeSwmAuthorInventoryRowsBytesV1,
  snapshotSwmAuthorInventoryRowV1,
  type SwmAuthorInventoryRowV1,
} from '@origintrail-official/dkg-core';
import type { SwmAuthorInventoryMutationV1 } from './swm-author-inventory-contracts.js';
import { snapshotSwmAuthorInventoryMutationV1 } from './swm-author-inventory-mutation.js';

export interface PagedInventoryRoot {
  readonly id: string;
  readonly digest: string;
  readonly count: number;
}
type Root = PagedInventoryRoot | null;
type RefTuple = readonly [string, string, number];
type Page =
  | { kind: 'leaf'; row: SwmAuthorInventoryRowV1 }
  | { kind: 'branch'; children: readonly PagedInventoryRoot[] };
interface EncodedPage { ref: PagedInventoryRoot; text: string; page: Page }
interface Step { ref: PagedInventoryRoot; children: readonly PagedInventoryRoot[] }
export interface PagedInventoryProof { readonly pages: readonly string[] }
export interface PagedInventoryPatch {
  readonly before: Root;
  readonly after: Root;
  readonly status: 'existing' | 'absent' | 'applied';
}
const MAX_PAGE_BYTES = 16_384;
const MAX_PATH = 65;
const utf8 = new TextDecoder('utf-8', { fatal: true });
const hex = /^[0-9a-f]*$/u;

/** A page, proof or stored identity index that does not match its authenticated commitment. */
export class PagedInventoryIntegrityError extends Error {
  constructor(message: string) {
    super('private SWM inventory: ' + message);
    this.name = 'PagedInventoryIntegrityError';
  }
}
function fail(message: string): never { throw new PagedInventoryIntegrityError(message); }
function checkNamespace(namespace: string): void {
  if (typeof namespace !== 'string' || namespace.length === 0 || namespace.length > 512
    || /[^!-~]/u.test(namespace)) fail('invalid namespace');
}
function checkRef(ref: PagedInventoryRoot): void {
  if (typeof ref?.id !== 'string' || ref.id.length > 64 || !hex.test(ref.id)
    || typeof ref.digest !== 'string' || ref.digest.length !== 64 || !hex.test(ref.digest)
    || !Number.isSafeInteger(ref.count) || ref.count < 1
    || (ref.id.length === 64 ? ref.count !== 1 : ref.count < 2)) fail('invalid page reference');
}
/** The one check of a page reference read back from storage or a signed head: exactly `id`, `digest` and `count`, with the index's rules. */
export function parsePagedInventoryRoot(value: unknown): PagedInventoryRoot {
  if (typeof value !== 'object' || value === null || Array.isArray(value)
    || Object.keys(value).sort().join(',') !== 'count,digest,id') fail('invalid page reference');
  const { id, digest, count } = value as Record<string, unknown>;
  const root = Object.freeze({ id, digest, count }) as PagedInventoryRoot;
  checkRef(root);
  return root;
}
/** Bytes that are not UTF-8 are a damaged page, like any other mismatch with its commitment. */
function storedPageText(body: Uint8Array): string {
  try {
    return utf8.decode(body);
  } catch {
    return fail('malformed stored page');
  }
}
function keyFor(kaUal: string): string {
  const canonical = assertCanonicalDeterministicUalV1(kaUal).ual;
  return createHash('sha256').update('dkg-swm-local-key-v3\0').update(canonical).digest('hex');
}
function pageDigest(namespace: string, id: string, count: number, text: string): string {
  return createHash('sha256').update('dkg-swm-local-page-v3\0').update(namespace).update('\0')
    .update(id).update('\0').update(String(count)).update('\0').update(text).digest('hex');
}
function leafText(row: SwmAuthorInventoryRowV1): string {
  return utf8.decode(canonicalizeSwmAuthorInventoryRowsBytesV1([row]));
}
function encode(namespace: string, id: string, page: Page): EncodedPage {
  const count = page.kind === 'leaf' ? 1 : page.children.reduce((sum, child) => sum + child.count, 0);
  const text = page.kind === 'leaf' ? leafText(page.row) :
    JSON.stringify(page.children.map(({ id, digest, count }): RefTuple => [id, digest, count]));
  if (Buffer.byteLength(text) > MAX_PAGE_BYTES) fail('oversized page');
  const ref = Object.freeze({ id, count, digest: pageDigest(namespace, id, count, text) });
  checkRef(ref);
  return { ref, page, text };
}
function decode(namespace: string, ref: PagedInventoryRoot, text: string): Page {
  if (typeof text !== 'string' || text.length > MAX_PAGE_BYTES || Buffer.byteLength(text) > MAX_PAGE_BYTES
    || pageDigest(namespace, ref.id, ref.count, text) !== ref.digest) fail('page commitment mismatch');
  const data: unknown = JSON.parse(text);
  if (!Array.isArray(data)) fail('invalid page');
  if (ref.id.length === 64) {
    if (data.length !== 1) fail('invalid leaf');
    const row = snapshotSwmAuthorInventoryRowV1(data[0]);
    if (keyFor(row.kaUal) !== ref.id || leafText(row) !== text) fail('invalid canonical leaf');
    return { kind: 'leaf', row };
  }
  if (data.length < 2 || data.length > 16) fail('invalid branch width');
  let sum = 0;
  let previous = '';
  const children = data.map((tuple: unknown): PagedInventoryRoot => {
    if (!Array.isArray(tuple) || tuple.length !== 3) fail('invalid child');
    const [id, digest, count] = tuple;
    const child = Object.freeze({ id, digest, count });
    checkRef(child);
    const nibble = id[ref.id.length] as string | undefined;
    if (!nibble || !id.startsWith(ref.id) || nibble <= previous) fail('invalid child prefix');
    previous = nibble;
    sum += count;
    return child;
  });
  if (sum !== ref.count || JSON.stringify(data) !== text) fail('invalid canonical branch');
  return { kind: 'branch', children };
}
function childIndex(id: string, children: readonly PagedInventoryRoot[], key: string): number {
  return children.findIndex(child => child.id[id.length] === key[id.length]);
}
function sameKey(row: SwmAuthorInventoryRowV1, kaUal: string): void {
  if (row.kaUal !== kaUal) fail('asset hash collision');
}

/** The caller verifies the signed scope, author and current root before accepting this proof.
 * An authenticated divergent child prefix proves absence without disclosing its row.
 */
export function verifyPagedInventoryProof(
  namespace: string, root: Root, kaUal: string, proof: PagedInventoryProof,
): SwmAuthorInventoryRowV1 | null {
  checkNamespace(namespace);
  if (!Array.isArray(proof.pages) || proof.pages.length > MAX_PATH) fail('invalid proof size');
  const key = keyFor(kaUal);
  let cursor = root;
  let position = 0;
  let found: SwmAuthorInventoryRowV1 | null = null;
  while (cursor !== null) {
    checkRef(cursor);
    if (!key.startsWith(cursor.id)) break;
    const page = decode(namespace, cursor, proof.pages[position++]!);
    if (page.kind === 'leaf') {
      sameKey(page.row, kaUal);
      found = page.row;
      break;
    }
    cursor = page.children[childIndex(cursor.id, page.children, key)] ?? null;
  }
  if (position !== proof.pages.length) fail('unused proof pages');
  return found;
}
/** Verify the complete bounded catalog set against the authenticated root in traversal order. */
export function verifyPagedCatalogRows(namespace: string, root: Root, pages: readonly string[]): readonly SwmAuthorInventoryRowV1[] {
  const count = root?.count ?? 0;
  if (count > MAX_AUTHOR_CATALOG_BUCKET_ROWS_V1 || !Array.isArray(pages)
    || pages.length > Math.max(0, 2 * count - 1)) fail('invalid catalog proof size');
  let position = 0;
  const rows: SwmAuthorInventoryRowV1[] = [];
  const visit = (ref: PagedInventoryRoot): void => {
    checkRef(ref);
    const page = decode(namespace, ref, pages[position++]!);
    if (page.kind === 'leaf') rows.push(page.row);
    else page.children.forEach(visit);
  };
  if (root) visit(root);
  if (position !== pages.length || rows.length !== count) fail('incomplete catalog projection');
  return Object.freeze(rows.sort(compareSwmAuthorInventoryRowsV1));
}

/** How the index runs its SQL. A store passes its managed executor (per-call timing and write deadline). */
export interface PagedInventorySqlExecutor {
  prepare(sql: string): StatementSync;
  statement<T>(operation: () => T): T;
  /** Whether the caller's write transaction is open. Whoever opened it answers; the index runs no SQL to find out. */
  inTransaction(): boolean;
}
function directExecutor(db: DatabaseSync): PagedInventorySqlExecutor {
  return { prepare: sql => db.prepare(sql), statement: operation => operation(), inTransaction: () => db.isTransaction };
}
function newMetrics() {
  return { pagesRead: 0, pagesWritten: 0, rowsRead: 0, rowsWritten: 0, bytesRead: 0, bytesWritten: 0 };
}
interface Writes { put: EncodedPage[]; drop: string[] }

/** Indexed path-copy commitments. SQL pages have stable prefix identities; internal
 * nodes have at least two children, so both tree shape and root are independent
 * of mutation order. Caller-owned signed-head CAS and page writes share a transaction.
 */
export class PagedInventoryIndex {
  readonly metrics = newMetrics();
  private readonly read: StatementSync;
  private readonly write: StatementSync;
  private readonly remove: StatementSync;
  private readonly patches = new WeakMap<PagedInventoryPatch, Writes>();
  constructor(
    db: DatabaseSync,
    private readonly namespace: string,
    private readonly sql: PagedInventorySqlExecutor = directExecutor(db),
  ) {
    checkNamespace(namespace);
    // Read identity indices as bounded UTF-8 bytes. node:sqlite can truncate a
    // stored TEXT value at NUL or substitute U+FFFD for malformed input.
    this.read = sql.prepare(`SELECT
      CASE WHEN length(body) BETWEEN 1 AND 16384 THEN body END AS body,
      CASE WHEN length(CAST(assertion_coordinate AS BLOB)) <= 256
        THEN CAST(assertion_coordinate AS BLOB) END AS coordinate_bytes,
      CASE WHEN length(CAST(share_operation_id AS BLOB)) <= 256
        THEN CAST(share_operation_id AS BLOB) END AS operation_bytes
      FROM rfc64_swm_paged_nodes WHERE namespace=? AND id=?`);
    this.write = sql.prepare(`INSERT INTO rfc64_swm_paged_nodes
      (namespace,id,body,assertion_coordinate,share_operation_id) VALUES (?,?,?,?,?)
      ON CONFLICT(namespace,id) DO UPDATE SET body=excluded.body,
      assertion_coordinate=excluded.assertion_coordinate, share_operation_id=excluded.share_operation_id`);
    this.remove = sql.prepare('DELETE FROM rfc64_swm_paged_nodes WHERE namespace=? AND id=?');
  }
  resetMetrics(): void { Object.assign(this.metrics, newMetrics()); }
  private load(ref: PagedInventoryRoot): EncodedPage {
    const stored = this.sql.statement(() => this.read.get(this.namespace, ref.id));
    if (!(stored?.body instanceof Uint8Array) || stored.body.byteLength > MAX_PAGE_BYTES) fail('missing or oversized stored page');
    this.metrics.pagesRead++;
    this.metrics.bytesRead += stored.body.byteLength;
    const text = storedPageText(stored.body);
    const page = decode(this.namespace, ref, text);
    if (page.kind === 'leaf') this.metrics.rowsRead++;
    const sameBytes = (actual: unknown, expected: string | null): boolean =>
      expected === null ? actual === null : actual instanceof Uint8Array && Buffer.from(expected).equals(actual);
    if (!sameBytes(stored.coordinate_bytes, page.kind === 'leaf' ? page.row.assertionCoordinate : null)
      || !sameBytes(stored.operation_bytes, page.kind === 'leaf' ? page.row.shareOperationId : null)) {
      fail('stored identity index mismatch');
    }
    return { ref, page, text };
  }
  private walk(root: Root, key: string) {
    let cursor = root;
    const path: Step[] = [];
    const pages: string[] = [];
    let row: SwmAuthorInventoryRowV1 | null = null;
    while (cursor !== null) {
      checkRef(cursor);
      if (!key.startsWith(cursor.id)) break;
      const loaded = this.load(cursor);
      pages.push(loaded.text);
      if (loaded.page.kind === 'leaf') {
        row = loaded.page.row;
        break;
      }
      const children = loaded.page.children;
      path.push({ ref: cursor, children });
      cursor = children[childIndex(cursor.id, children, key)] ?? null;
    }
    return { cursor, row, path, pages };
  }
  get(root: Root, kaUal: string): SwmAuthorInventoryRowV1 | null {
    const row = this.walk(root, keyFor(kaUal)).row;
    if (row) sameKey(row, kaUal);
    return row;
  }
  prove(root: Root, kaUal: string): PagedInventoryProof {
    const found = this.walk(root, keyFor(kaUal));
    if (found.row) sameKey(found.row, kaUal);
    return Object.freeze({ pages: Object.freeze(found.pages) });
  }
  /** Catalogs can project at most one bucket. Oversized roots need no page reads. */
  catalogPages(root: Root): readonly string[] {
    if (!root || root.count > MAX_AUTHOR_CATALOG_BUCKET_ROWS_V1) return [];
    const pages: string[] = [];
    const visit = (ref: PagedInventoryRoot): void => {
      const { text, page } = this.load(ref);
      pages.push(text);
      if (page.kind === 'branch') page.children.forEach(visit);
    };
    visit(root);
    return pages;
  }
  plan(before: Root, input: SwmAuthorInventoryMutationV1): PagedInventoryPatch {
    const mutation = snapshotSwmAuthorInventoryMutationV1(input);
    const kaUal = mutation.kind === 'upsert' ? mutation.row.kaUal : mutation.kaUal;
    const key = keyFor(kaUal);
    const { cursor, row, path } = this.walk(before, key);
    if (row) sameKey(row, kaUal);
    const writes: Writes = { put: [], drop: [] };
    const put = (id: string, page: Page) => {
      const encoded = encode(this.namespace, id, page);
      writes.put.push(encoded);
      return encoded.ref;
    };
    let replacement: Root = null;
    let status: PagedInventoryPatch['status'] = 'applied';
    if (mutation.kind === 'upsert') {
      if (row && leafText(row) === leafText(mutation.row)) status = 'existing';
      else {
        replacement = put(key, { kind: 'leaf', row: mutation.row });
        if (cursor && cursor.id !== key) {
          let length = 0;
          while (length < cursor.id.length && key[length] === cursor.id[length]) length++;
          const children = [cursor, replacement].sort(compareRefs);
          replacement = put(key.slice(0, length), { kind: 'branch', children });
        }
      }
    } else if (row) writes.drop.push(key);
    else status = 'absent';
    if (status === 'applied') {
      for (const { ref, children } of path.reverse()) {
        const index = childIndex(ref.id, children, key);
        const next = children.filter((_, i) => i !== index);
        if (replacement) next.push(replacement);
        if (next.length === 1) {
          writes.drop.push(ref.id);
          replacement = next[0]!;
        } else {
          replacement = put(ref.id, { kind: 'branch', children: next.sort(compareRefs) });
        }
      }
    }
    const patch = Object.freeze({ before, after: status === 'applied' ? replacement : before, status });
    this.patches.set(patch, writes);
    return patch;
  }
  /** Apply once under the caller's head CAS in the same SQLite transaction.
   * The caller must roll the entire transaction back if any uniqueness or storage check fails.
   */
  apply(patch: PagedInventoryPatch): void {
    if (!this.sql.inTransaction()) fail('active transaction required');
    const writes = this.patches.get(patch);
    if (!writes) fail('unknown or already applied patch');
    this.patches.delete(patch);
    for (const id of writes.drop) {
      if (this.sql.statement(() => this.remove.run(this.namespace, id)).changes !== 1) fail('missing removal predecessor');
      this.metrics.pagesWritten++;
      if (id.length === 64) this.metrics.rowsWritten++;
    }
    for (const { ref, page, text } of writes.put) {
      const bytes = Buffer.from(text);
      this.sql.statement(() => this.write.run(this.namespace, ref.id, bytes,
        page.kind === 'leaf' ? page.row.assertionCoordinate : null, page.kind === 'leaf' ? page.row.shareOperationId : null));
      this.metrics.pagesWritten++;
      this.metrics.bytesWritten += bytes.byteLength;
      if (page.kind === 'leaf') this.metrics.rowsWritten++;
    }
  }
}
function compareRefs(a: PagedInventoryRoot, b: PagedInventoryRoot): number {
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}
