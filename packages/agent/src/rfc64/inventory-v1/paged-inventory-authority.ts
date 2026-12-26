import type { DatabaseSync, SQLInputValue, StatementSync } from 'node:sqlite';
import {
  assertLocalSwmInventoryBinding, computeSwmAuthorInventoryScopeDigestV1, deriveSwmAuthorInventoryScopeFromHeadV1,
  SwmAuthorInventoryCodecErrorV1, type Digest32V1, type EvmAddressV1, type LocalSwmInventorySnapshot,
  type SwmAuthorInventoryRowV1, type SwmAuthorInventoryScopeV1,
} from '@origintrail-official/dkg-core';
import { verifyControlEnvelopeIssuerSignatureV1 } from '@origintrail-official/dkg-chain';
import { createMainThreadTimeSlice, yieldMainThread } from '../../main-thread-time-slice.js';
import type {
  PagedCatalogEvidence, PagedInventoryStateV1, PagedSwmInventoryCapabilityV1, PagedSwmInventoryConversionV1,
  PagedSwmInventoryMutationV1, PagedSwmInventoryPlanV1, SwmAuthorInventoryErrorFactoryV1, SwmAuthorInventoryMutationV1,
} from './swm-author-inventory-contracts.js';
import { PagedInventoryIndex, PagedInventoryIntegrityError, parsePagedInventoryRoot, type PagedInventoryRoot } from './paged-inventory.js';
import { decodeStoredPagedInventoryHead, pagedInventoryNamespace, type SignedPagedInventoryHead } from './paged-inventory-head.js';
import { isExpectedSwmInventoryRowV1 } from '../swm-author-inventory-input-v1.js';

type Root = PagedInventoryRoot | null;
/** A signed head that passed the stored-head checks as `text`, the exact text it is stored as. */
type CheckedHead = Readonly<{ head: SignedPagedInventoryHead; text: string }>;

/** Rows one author may keep in one graph's paged private inventory. */
export const MAX_PAGED_SWM_INVENTORY_ROWS_V1 = 1_000_000;
const CONVERSION_BATCH_ROWS = 128;

export interface PagedAuthorityHost {
  /** The current connection: only to notice a reopen, which invalidates prepared statements. */
  db(): DatabaseSync;
  /** The store's managed SQL executor, the same as its flat inventory's: per-call timing and the write deadline. */
  prepare(sql: string): StatementSync;
  statement<T>(operation: () => T): T;
  read<T>(body: () => T): T;
  /** Whether a `write` body is running, inside the store's open write transaction. */
  inWriteTransaction(): boolean;
  /** With `indeterminate`, an unknown COMMIT is resolved after the store reopens, and `body` runs once more if it did not commit. */
  write<T>(label: string, body: () => T, indeterminate?: Readonly<{
    resolve: () => 'committed' | 'not-committed'; committed: () => T;
  }>): T;
  error: SwmAuthorInventoryErrorFactoryV1;
  /** The verified flat inventory, in its own read transaction. */
  legacy(scope: Digest32V1, author: EvmAddressV1): LocalSwmInventorySnapshot | null;
  /** Inside the caller's transaction. */
  legacyDigest(scope: Digest32V1, author: EvmAddressV1): Digest32V1 | null;
  /** Inside the caller's write transaction: delete the flat head and its rows, exactly at `expected`. */
  dropLegacy(scope: Digest32V1, author: EvmAddressV1, expected: Digest32V1): void;
}

function sameRow(a: SwmAuthorInventoryRowV1, b: SwmAuthorInventoryRowV1): boolean {
  return (Object.keys(a) as (keyof SwmAuthorInventoryRowV1)[]).every(key => a[key] === b[key]);
}
function sameRoot(a: Root, b: Root): boolean {
  return a === null ? b === null : b !== null && a.id === b.id && a.digest === b.digest && a.count === b.count;
}
/** A conversion checkpoint's root: JSON `null` or a page reference. */
function parseRoot(text: unknown): Root {
  const root: unknown = JSON.parse(String(text));
  return root === null ? null : parsePagedInventoryRoot(root);
}

/**
 * Signed paged authority for registered private inventories. A flat inventory
 * moves to pages once (`stageConversion`, then `activateConversion`);
 * activation deletes the flat copy in the same transaction, so exactly one
 * authority exists for a scope at any time. The producer signs every head; the
 * store keeps one only as the exact successor it planned or staged.
 */
export class PagedInventoryAuthority implements PagedSwmInventoryCapabilityV1 {
  private cache?: { db: DatabaseSync; namespace: string; index?: PagedInventoryIndex; raw?: unknown; head?: SignedPagedInventoryHead };
  /** Failures after which a conversion starts once more from the signed flat inventory. */
  private readonly restartable = new WeakSet<object>();
  /** Stored heads that failed verification in the last scope listing. */
  damagedHeads = 0;

  constructor(private readonly host: PagedAuthorityHost) {}

  private corrupt(message: string, cause?: unknown): Error {
    const error = this.host.error('swm-inventory-database-corrupt', `paged private inventory: ${message}`, cause === undefined ? {} : { cause });
    this.restartable.add(error);
    return error;
  }

  private restart(message: string): Error {
    const error = this.host.error('swm-inventory-cas-conflict', `paged private inventory: ${message}`);
    this.restartable.add(error);
    return error;
  }

  private integrity<T>(body: () => T): T {
    try {
      return body();
    } catch (cause) {
      if (cause instanceof PagedInventoryIntegrityError) throw this.corrupt(cause.message, cause);
      throw cause;
    }
  }

  /** One statement on the current connection, through the managed executor. */
  private sql(text: string) {
    const statement = this.host.prepare(text);
    return {
      get: (...params: SQLInputValue[]) => this.host.statement(() => statement.get(...params)),
      all: (...params: SQLInputValue[]) => this.host.statement(() => statement.all(...params)),
      run: (...params: SQLInputValue[]) => this.host.statement(() => statement.run(...params)),
    };
  }

  private store(namespace: string) {
    const db = this.host.db();
    if (this.cache?.db !== db || this.cache.namespace !== namespace) this.cache = { db, namespace };
    return this.cache;
  }

  /** Bound to the current connection: a reopened store gets a new index. */
  private index(namespace: Digest32V1) {
    const store = this.store(namespace);
    return store.index ??= new PagedInventoryIndex(store.db, namespace, {
      prepare: sql => this.host.prepare(sql), statement: operation => this.host.statement(operation),
      inTransaction: () => this.host.inWriteTransaction(),
    });
  }

  private head(namespace: Digest32V1, issuer: EvmAddressV1): SignedPagedInventoryHead | null {
    const store = this.store(namespace);
    const value = this.sql('SELECT head_json FROM rfc64_swm_paged_heads WHERE namespace=?').get(namespace);
    if (!value) return null;
    const raw = value.head_json;
    if (store.raw === raw && store.head?.issuer === issuer) return store.head;
    let head: SignedPagedInventoryHead;
    try {
      head = decodeStoredPagedInventoryHead(raw, { namespace, issuer });
    } catch (cause) {
      throw this.corrupt('stored head failed verification', cause);
    }
    store.raw = raw;
    store.head = head;
    return head;
  }

  /** The stored head's digest, to decide an unknown COMMIT outcome: null when there is none or it fails its checks. */
  private storedHeadDigest(namespace: Digest32V1): Digest32V1 | null {
    const value = this.sql('SELECT head_json FROM rfc64_swm_paged_heads WHERE namespace=?').get(namespace);
    try {
      return value ? decodeStoredPagedInventoryHead(value.head_json, { namespace }).objectDigest : null;
    } catch {
      return null;
    }
  }

  state(namespace: Digest32V1, _author: EvmAddressV1): PagedInventoryStateV1 {
    return this.host.read(() => this.isActive(namespace) ? 'active'
      : this.sql('SELECT 1 FROM rfc64_swm_paged_migrations WHERE namespace=?').get(namespace) ? 'converting' : 'none');
  }

  /** Inside the caller's transaction. */
  isActive(namespace: Digest32V1): boolean {
    return this.sql('SELECT 1 FROM rfc64_swm_paged_heads WHERE namespace=?').get(namespace) !== undefined;
  }

  /** Inside the caller's read transaction. */
  activeDigest(namespace: Digest32V1, author: EvmAddressV1): Digest32V1 | null {
    return this.head(namespace, author)?.objectDigest ?? null;
  }

  /** Inside the caller's read transaction: undefined when the scope has no paged head. */
  row(namespace: Digest32V1, author: EvmAddressV1, kaUal: string): SwmAuthorInventoryRowV1 | null | undefined {
    const head = this.head(namespace, author);
    if (!head) return undefined;
    return this.integrity(() => this.index(namespace).get(head.payload.root, kaUal));
  }

  /** Inside the caller's transaction. Flat writes stop once a conversion is staged. */
  assertLegacyWritable(namespace: Digest32V1): void {
    if (this.sql('SELECT 1 FROM rfc64_swm_paged_heads WHERE namespace=? UNION ALL SELECT 1 FROM rfc64_swm_paged_migrations WHERE namespace=? LIMIT 1')
      .get(namespace, namespace)) {
      throw this.host.error('swm-inventory-paged-authority', 'this private inventory is converting or converted to pages');
    }
  }

  /** Inside the caller's read transaction. A head that fails verification is left out; its next write fails as corrupt. */
  scopes(): readonly SwmAuthorInventoryScopeV1[] {
    return this.heads().map(head => head.payload.scope);
  }

  /** Inside the caller's read transaction. Every stored head that verifies, without reading a page; a damaged one is counted and left out. */
  heads(): readonly SignedPagedInventoryHead[] {
    const heads: SignedPagedInventoryHead[] = [];
    let damaged = 0;
    for (const record of this.sql('SELECT namespace,head_json FROM rfc64_swm_paged_heads').all()) {
      try {
        heads.push(decodeStoredPagedInventoryHead(record.head_json, { namespace: String(record.namespace) }));
      } catch {
        damaged += 1;
      }
    }
    this.damagedHeads = damaged;
    return heads;
  }

  /** Inside the caller's read transaction: the rows each staged conversion has copied so far, by scope digest. */
  conversions(): ReadonlyMap<string, number> {
    const staged = new Map<string, number>();
    for (const record of this.sql('SELECT namespace,next_row FROM rfc64_swm_paged_migrations').all()) {
      staged.set(String(record.namespace), Number(record.next_row));
    }
    return staged;
  }

  catalogEvidence(namespace: Digest32V1, issuer: EvmAddressV1): PagedCatalogEvidence | null {
    return this.host.read(() => {
      const head = this.head(namespace, issuer);
      if (!head) return null;
      return { head: structuredClone(head), pages: this.integrity(() => this.index(namespace).catalogPages(head.payload.root)) };
    });
  }

  /**
   * Inside one read transaction: the current head and the root after the
   * mutation, or 'flat' while the rows are still in the flat inventory. The
   * commit checks the head again, since signing runs outside any transaction.
   */
  planMutation(scope: SwmAuthorInventoryScopeV1, mutation: PagedSwmInventoryMutationV1): PagedSwmInventoryPlanV1 | 'flat' {
    const namespace = pagedInventoryNamespace(scope);
    const issuer = scope.authorAddress;
    const change: SwmAuthorInventoryMutationV1 = mutation.kind === 'upsert'
      ? { kind: 'upsert', row: mutation.row } : { kind: 'remove', kaUal: mutation.expectedRow.kaUal };
    const plan = this.host.read(() => {
      const head = this.head(namespace, issuer);
      if (!head && this.host.legacyDigest(namespace, issuer) !== null) return 'flat' as const;
      const index = this.index(namespace);
      const root = head?.payload.root ?? null;
      const planned = (status: PagedSwmInventoryPlanV1['status'], after: Root): PagedSwmInventoryPlanV1 =>
        Object.freeze({ namespace, issuer, head, mutation: change, status, after });
      if (mutation.kind === 'remove') {
        const old = this.integrity(() => index.get(root, mutation.expectedRow.kaUal));
        if (!old || !isExpectedSwmInventoryRowV1(old, mutation.expectedRow)) {
          return planned('absent', root);
        }
      }
      const patch = this.integrity(() => index.plan(root, change));
      return planned(patch.status, patch.after);
    });
    // Outside the read transaction, so the refusal reaches the writer as an inventory-size failure.
    if (plan !== 'flat' && plan.status === 'applied' && (plan.after?.count ?? 0) > MAX_PAGED_SWM_INVENTORY_ROWS_V1) {
      throw new SwmAuthorInventoryCodecErrorV1('swm-inventory-too-large',
        `row set exceeds the ${MAX_PAGED_SWM_INVENTORY_ROWS_V1.toLocaleString('en-US')}-row paged limit`);
    }
    return plan;
  }

  commitMutation(plan: PagedSwmInventoryPlanV1, signed: SignedPagedInventoryHead): 'committed' | 'moved' {
    if (plan.status !== 'applied') throw this.host.error('swm-inventory-input', 'paged private inventory: only a planned change commits');
    const next = this.successor(plan.namespace, plan.issuer, signed, plan.head?.payload ?? null, plan.head?.objectDigest ?? null, plan.after);
    return this.commit(plan.namespace, plan.issuer, plan.head, plan.mutation, plan.after, next);
  }

  /**
   * The signed head, if it is exactly the successor the store planned: as the
   * text it is stored as, it passes the stored-head checks (size, fields,
   * scope, author and signature), it follows `previous` and it commits to
   * `root`. Anything else is refused before it is stored.
   */
  private successor(namespace: Digest32V1, issuer: EvmAddressV1, signed: SignedPagedInventoryHead,
    previous: Readonly<{ version: string }> | null, previousDigest: Digest32V1 | null, root: Root): CheckedHead {
    const text = JSON.stringify(signed);
    let head: SignedPagedInventoryHead;
    try {
      head = decodeStoredPagedInventoryHead(text, { namespace, issuer });
    } catch (cause) {
      throw this.host.error('swm-inventory-input', 'paged private inventory: the signed head failed its checks', { cause });
    }
    const version = previous === null ? '0' : (BigInt(previous.version) + 1n).toString();
    if (head.payload.version !== version || head.payload.previousHeadDigest !== previousDigest || !sameRoot(head.payload.root, root)) {
      throw this.host.error('swm-inventory-input', 'paged private inventory: the signed head is not the planned successor');
    }
    return { head, text };
  }

  /** Plans again on the current connection, so a store reopened while signing can never apply a stale plan. */
  private commit(namespace: Digest32V1, issuer: EvmAddressV1, head: SignedPagedInventoryHead | null,
    mutation: SwmAuthorInventoryMutationV1, after: Root, signed: CheckedHead): 'committed' | 'moved' {
    const body = (): 'committed' | 'moved' => {
      if (this.head(namespace, issuer)?.objectDigest !== head?.objectDigest) return 'moved';
      if (!head && this.host.legacyDigest(namespace, issuer) !== null) return 'moved';
      const index = this.index(namespace);
      const patch = this.integrity(() => index.plan(head?.payload.root ?? null, mutation));
      if (patch.status !== 'applied' || !sameRoot(patch.after, after)) throw this.corrupt('pages changed under an unchanged signed head');
      this.integrity(() => index.apply(patch));
      this.save(namespace, signed);
      return 'committed';
    };
    return this.host.write('commit signed paged inventory', body, {
      resolve: () => this.storedHeadDigest(namespace) === signed.head.objectDigest ? 'committed' : 'not-committed',
      committed: () => 'committed',
    });
  }

  /** Inside the caller's write transaction. The head was checked as this text, so its next read needs no second check. */
  private save(namespace: Digest32V1, { head, text }: CheckedHead) {
    this.sql('INSERT INTO rfc64_swm_paged_heads(namespace,head_json) VALUES(?,?) ON CONFLICT(namespace) DO UPDATE SET head_json=excluded.head_json')
      .run(namespace, text);
    const store = this.store(namespace);
    store.raw = text;
    store.head = head;
  }

  /**
   * Stages the verified flat inventory as pages, one checkpointed batch at a
   * time with other work between them, then checks every signed flat row
   * against the staged root. A resumed conversion continues from its
   * checkpoint. Null when there is no flat inventory, or pages already rule.
   */
  async stageConversion(scope: SwmAuthorInventoryScopeV1): Promise<PagedSwmInventoryConversionV1 | null> {
    const namespace = pagedInventoryNamespace(scope);
    const issuer = scope.authorAddress;
    // The flat read owns its own transaction; never nest it inside a page transaction.
    const legacy = this.host.legacy(namespace, issuer);
    if (!legacy) return null;
    const root = await this.stage(namespace, issuer, legacy);
    if (root === undefined) return null;
    const source = legacy.head.objectDigest as Digest32V1;
    return Object.freeze({
      namespace, issuer, rows: legacy.rows.length, root,
      previous: Object.freeze({ objectDigest: source, version: legacy.head.payload.version, issuedAt: legacy.head.payload.issuedAt }),
    });
  }

  activateConversion(conversion: PagedSwmInventoryConversionV1, signed: SignedPagedInventoryHead): void {
    const { namespace, issuer, previous, rows, root } = conversion;
    const next = this.successor(namespace, issuer, signed, previous, previous.objectDigest, root);
    this.host.write('activate paged private inventory', () => {
      if (this.head(namespace, issuer)) return;
      if (this.host.legacyDigest(namespace, issuer) !== previous.objectDigest) throw this.restart('flat inventory changed before activation');
      const state = this.sql('SELECT next_row,root_json FROM rfc64_swm_paged_migrations WHERE namespace=? AND legacy_digest=?')
        .get(namespace, previous.objectDigest);
      let staged: Root | undefined;
      try {
        staged = state ? parseRoot(state.root_json) : undefined;
      } catch {
        staged = undefined;
      }
      if (!state || Number(state.next_row) !== rows || staged === undefined || !sameRoot(staged, root)) {
        throw this.restart('staged conversion changed before activation');
      }
      this.save(namespace, next);
      this.sql('DELETE FROM rfc64_swm_paged_migrations WHERE namespace=?').run(namespace);
      // One authority per scope: the flat copy goes in the same transaction.
      this.host.dropLegacy(namespace, issuer, previous.objectDigest);
    }, {
      resolve: () => this.storedHeadDigest(namespace) === next.head.objectDigest ? 'committed' : 'not-committed',
      committed: () => undefined,
    });
  }

  discardFailedConversion(scope: SwmAuthorInventoryScopeV1, cause: unknown): boolean {
    if (!this.restartable.has(cause as object)) return false;
    const namespace = pagedInventoryNamespace(scope);
    this.host.write('discard staged paged inventory', () => {
      if (this.sql('SELECT 1 FROM rfc64_swm_paged_heads WHERE namespace=?').get(namespace)) return;
      this.sql('DELETE FROM rfc64_swm_paged_nodes WHERE namespace=?').run(namespace);
      this.sql('DELETE FROM rfc64_swm_paged_migrations WHERE namespace=?').run(namespace);
    });
    return true;
  }

  /** The staged root, or undefined once pages rule. */
  private async stage(namespace: Digest32V1, issuer: EvmAddressV1, legacy: LocalSwmInventorySnapshot): Promise<Root | undefined> {
    if (legacy.head.issuer !== issuer
      || computeSwmAuthorInventoryScopeDigestV1(deriveSwmAuthorInventoryScopeFromHeadV1(legacy.head.payload)) !== namespace) {
      throw this.host.error('swm-inventory-database-corrupt', 'flat inventory head belongs to another scope or author');
    }
    assertLocalSwmInventoryBinding(legacy);
    await verifyControlEnvelopeIssuerSignatureV1(legacy.head);
    await yieldMainThread();
    const source = legacy.head.objectDigest as Digest32V1;
    // Batches commit one by one; other work runs between them, never inside a transaction.
    const slice = createMainThreadTimeSlice();
    let root: Root = null;
    for (;;) {
      const cursor = this.host.write('stage verified flat inventory pages', () => {
        if (this.head(namespace, issuer)) return null;
        if (this.host.legacyDigest(namespace, issuer) !== source) throw this.restart('flat inventory changed during conversion');
        // Each batch uses the current connection's index.
        const index = this.index(namespace);
        const state = this.sql('SELECT legacy_digest,next_row,root_json FROM rfc64_swm_paged_migrations WHERE namespace=?').get(namespace);
        if (state && state.legacy_digest !== source) throw this.restart('staged conversion belongs to another flat inventory');
        let next = state ? Number(state.next_row) : 0;
        let after: Root;
        try {
          after = state ? parseRoot(state.root_json) : null;
        } catch (cause) {
          throw this.corrupt('invalid conversion checkpoint', cause);
        }
        if (!Number.isSafeInteger(next) || next < 0 || next > legacy.rows.length || (after?.count ?? 0) !== next) {
          throw this.corrupt('invalid conversion checkpoint');
        }
        const end = Math.min(next + CONVERSION_BATCH_ROWS, legacy.rows.length);
        for (; next < end; next += 1) {
          const patch = this.integrity(() => index.plan(after, { kind: 'upsert', row: legacy.rows[next]! }));
          if (patch.status !== 'applied') throw this.corrupt('duplicate asset in the flat inventory');
          this.integrity(() => index.apply(patch));
          after = patch.after;
        }
        this.sql('INSERT INTO rfc64_swm_paged_migrations VALUES(?,?,?,?) ON CONFLICT(namespace) DO UPDATE SET next_row=excluded.next_row,root_json=excluded.root_json')
          .run(namespace, source, next, JSON.stringify(after));
        return { next, after };
      });
      if (!cursor) return undefined;
      root = cursor.after;
      if (cursor.next === legacy.rows.length) break;
      await slice();
    }
    // Even a resumed conversion checks every signed flat row against the final root.
    for (let start = 0; start < legacy.rows.length; start += CONVERSION_BATCH_ROWS) {
      const alreadyActive = this.host.read(() => {
        if (this.head(namespace, issuer)) return true;
        const index = this.index(namespace);
        for (const row of legacy.rows.slice(start, start + CONVERSION_BATCH_ROWS)) {
          const found = this.integrity(() => index.get(root, row.kaUal));
          if (!found || !sameRow(row, found)) throw this.corrupt('converted inventory differs from the signed flat inventory');
        }
        return false;
      });
      if (alreadyActive) return undefined;
      await slice();
    }
    return root;
  }
}
