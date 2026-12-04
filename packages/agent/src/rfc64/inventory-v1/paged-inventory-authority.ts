import type { DatabaseSync } from 'node:sqlite';
import {
  assertCanonicalDeterministicUalV1, assertLocalSwmInventoryBinding, computeSwmAuthorInventoryScopeDigestV1,
  deriveSwmAuthorInventoryScopeFromHeadV1, SwmAuthorInventoryCodecErrorV1, type Digest32V1, type EvmAddressV1,
  type TimestampMsV1, type LocalSwmInventorySnapshot, type SwmAuthorInventoryRowV1, type SwmAuthorInventoryScopeV1,
} from '@origintrail-official/dkg-core';
import { verifyControlEnvelopeIssuerSignatureV1 } from '@origintrail-official/dkg-chain';
import { inventoryPersistenceFailure } from '../inventory-persistence-failure.js';
import {
  prepareSwmInventoryRemovalInputV1, prepareSwmInventoryUpsertInputV1, Rfc64SwmAuthorInventoryProducerErrorV1,
  type MaintainRfc64SwmAuthorInventoryInputV1, type RemoveRfc64SwmAuthorInventoryInputV1,
} from '../swm-author-inventory-input-v1.js';
import type { SwmAuthorInventoryErrorFactoryV1, SwmAuthorInventoryMutationV1 } from './swm-author-inventory-contracts.js';
import { PagedInventoryIndex, PagedInventoryIntegrityError, type PagedInventoryRoot } from './paged-inventory.js';
import { pagedInventoryNamespace, signPagedInventoryHead, verifyPagedInventoryHead, type SignedPagedInventoryHead } from './paged-inventory-head.js';

type Root = PagedInventoryRoot | null;

/** Rows one author may keep in one graph's paged private inventory. */
export const MAX_PAGED_SWM_INVENTORY_ROWS_V1 = 1_000_000;
const CONVERSION_BATCH_ROWS = 128;

/** `none`: no pages (flat or no inventory). `converting`: staged, the flat inventory still rules. `active`: pages rule. */
export type PagedInventoryStateV1 = 'none' | 'converting' | 'active';
export interface PagedSwmInventoryMutationResultV1 {
  readonly status: 'applied' | 'existing' | 'absent';
  readonly attempts: number;
  readonly headObjectDigest: Digest32V1 | null;
}
export interface PagedCatalogEvidence { head: SignedPagedInventoryHead; pages: readonly string[] }

/** An author's paged private inventory in one graph, as one capability. */
export interface PagedSwmInventoryCapabilityV1 {
  state(inventoryScopeDigest: Digest32V1, authorAddress: EvmAddressV1): PagedInventoryStateV1;
  maintain(input: MaintainRfc64SwmAuthorInventoryInputV1): Promise<PagedSwmInventoryMutationResultV1>;
  remove(input: RemoveRfc64SwmAuthorInventoryInputV1): Promise<PagedSwmInventoryMutationResultV1>;
  catalogEvidence(inventoryScopeDigest: Digest32V1, authorAddress: EvmAddressV1): PagedCatalogEvidence | null;
}

export function guardPagedSwmInventoryCapabilityV1(
  capability: PagedSwmInventoryCapabilityV1, requireOpen: () => void,
): PagedSwmInventoryCapabilityV1 {
  return Object.freeze({
    state: (scope: Digest32V1, author: EvmAddressV1) => { requireOpen(); return capability.state(scope, author); },
    // Like the flat operations, a closed owner refuses before any work starts.
    maintain: (input: MaintainRfc64SwmAuthorInventoryInputV1) => { requireOpen(); return capability.maintain(input); },
    remove: (input: RemoveRfc64SwmAuthorInventoryInputV1) => { requireOpen(); return capability.remove(input); },
    catalogEvidence: (scope: Digest32V1, author: EvmAddressV1) => { requireOpen(); return capability.catalogEvidence(scope, author); },
  });
}

export interface PagedAuthorityHost {
  db(): DatabaseSync;
  read<T>(body: () => T): T;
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

type Request = (ReturnType<typeof prepareSwmInventoryUpsertInputV1> & { kind: 'upsert' })
  | (ReturnType<typeof prepareSwmInventoryRemovalInputV1> & { kind: 'remove' });

function latestTime(first: TimestampMsV1, ...times: Array<TimestampMsV1 | undefined>): TimestampMsV1 {
  return times.reduce<TimestampMsV1>((latest, time) => time !== undefined && BigInt(time) > BigInt(latest) ? time : latest, first);
}
function sameRow(a: SwmAuthorInventoryRowV1, b: SwmAuthorInventoryRowV1): boolean {
  return (Object.keys(a) as (keyof SwmAuthorInventoryRowV1)[]).every(key => a[key] === b[key]);
}
function sameRoot(a: Root, b: Root): boolean {
  return a === null ? b === null : b !== null && a.id === b.id && a.digest === b.digest && a.count === b.count;
}
function parseRoot(text: unknown): Root {
  const root: unknown = JSON.parse(String(text));
  if (root === null) return null;
  const { id, digest, count } = root as Record<string, unknown>;
  if (typeof id !== 'string' || typeof digest !== 'string' || typeof count !== 'number'
    || Object.keys(root as object).length !== 3) throw new Error('invalid stored root');
  return { id, digest, count };
}
const yieldToEventLoop = () => new Promise<void>(resolve => setImmediate(resolve));

/**
 * Signed paged authority for registered private inventories. A flat inventory
 * moves to pages once (`convert`); activation deletes the flat copy in the same
 * transaction, so exactly one authority exists for a scope at any time.
 */
export class PagedInventoryAuthority implements PagedSwmInventoryCapabilityV1 {
  private cache?: { db: DatabaseSync; namespace: string; index?: PagedInventoryIndex; raw?: string; head?: SignedPagedInventoryHead };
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

  private store(namespace: string) {
    const db = this.host.db();
    if (this.cache?.db !== db || this.cache.namespace !== namespace) this.cache = { db, namespace };
    return this.cache;
  }

  /** Bound to the current connection: a reopened store gets a new index. */
  private index(namespace: Digest32V1) {
    const store = this.store(namespace);
    return store.index ??= new PagedInventoryIndex(store.db, namespace);
  }

  private head(namespace: Digest32V1, issuer: EvmAddressV1): SignedPagedInventoryHead | null {
    const store = this.store(namespace);
    const value = store.db.prepare('SELECT head_json FROM rfc64_swm_paged_heads WHERE namespace=?').get(namespace);
    if (!value) return null;
    const raw = value.head_json;
    if (store.raw === raw && store.head?.issuer === issuer) return store.head;
    let head: SignedPagedInventoryHead;
    try {
      if (typeof raw !== 'string' || raw.length > 8192) throw new Error('invalid stored head');
      head = JSON.parse(raw);
      verifyPagedInventoryHead(head, namespace, issuer);
    } catch (cause) {
      throw this.corrupt('stored head failed verification', cause);
    }
    store.raw = raw;
    store.head = head;
    return head;
  }

  /** The stored head's digest without verifying it: only to decide an unknown COMMIT outcome. */
  private storedHeadDigest(namespace: Digest32V1): string | null {
    const value = this.host.db().prepare('SELECT head_json FROM rfc64_swm_paged_heads WHERE namespace=?').get(namespace);
    try {
      return value ? String(JSON.parse(String(value.head_json)).objectDigest) : null;
    } catch {
      return null;
    }
  }

  state(namespace: Digest32V1, _author: EvmAddressV1): PagedInventoryStateV1 {
    return this.host.read(() => this.isActive(namespace) ? 'active'
      : this.host.db().prepare('SELECT 1 FROM rfc64_swm_paged_migrations WHERE namespace=?').get(namespace) ? 'converting' : 'none');
  }

  /** Inside the caller's transaction. */
  isActive(namespace: Digest32V1): boolean {
    return this.host.db().prepare('SELECT 1 FROM rfc64_swm_paged_heads WHERE namespace=?').get(namespace) !== undefined;
  }

  /** Inside the caller's read transaction. */
  activeDigest(namespace: Digest32V1, author: EvmAddressV1): Digest32V1 | null {
    return (this.head(namespace, author)?.objectDigest as Digest32V1 | undefined) ?? null;
  }

  /** Inside the caller's read transaction: undefined when the scope has no paged head. */
  row(namespace: Digest32V1, author: EvmAddressV1, kaUal: string): SwmAuthorInventoryRowV1 | null | undefined {
    const head = this.head(namespace, author);
    if (!head) return undefined;
    return this.integrity(() => this.index(namespace).get(head.payload.root, kaUal));
  }

  /** Inside the caller's transaction. Flat writes stop once a conversion is staged. */
  assertLegacyWritable(namespace: Digest32V1): void {
    if (this.host.db().prepare('SELECT 1 FROM rfc64_swm_paged_heads WHERE namespace=? UNION ALL SELECT 1 FROM rfc64_swm_paged_migrations WHERE namespace=? LIMIT 1')
      .get(namespace, namespace)) {
      throw this.host.error('swm-inventory-paged-authority', 'this private inventory is converting or converted to pages');
    }
  }

  /** Inside the caller's read transaction. A head that fails verification is left out; its next write fails as corrupt. */
  scopes(): readonly SwmAuthorInventoryScopeV1[] {
    const scopes: SwmAuthorInventoryScopeV1[] = [];
    let damaged = 0;
    for (const record of this.host.db().prepare('SELECT namespace,head_json FROM rfc64_swm_paged_heads').all()) {
      try {
        const head: SignedPagedInventoryHead = JSON.parse(String(record.head_json));
        verifyPagedInventoryHead(head, record.namespace as Digest32V1, head.payload.scope.authorAddress);
        scopes.push(head.payload.scope);
      } catch {
        damaged += 1;
      }
    }
    this.damagedHeads = damaged;
    return scopes;
  }

  catalogEvidence(namespace: Digest32V1, issuer: EvmAddressV1): PagedCatalogEvidence | null {
    return this.host.read(() => {
      const head = this.head(namespace, issuer);
      if (!head) return null;
      return { head: structuredClone(head), pages: this.integrity(() => this.index(namespace).catalogPages(head.payload.root)) };
    });
  }

  maintain(input: MaintainRfc64SwmAuthorInventoryInputV1): Promise<PagedSwmInventoryMutationResultV1> {
    return this.mutate({ ...prepareSwmInventoryUpsertInputV1(input), kind: 'upsert' });
  }

  remove(input: RemoveRfc64SwmAuthorInventoryInputV1): Promise<PagedSwmInventoryMutationResultV1> {
    return this.mutate({ ...prepareSwmInventoryRemovalInputV1(input), kind: 'remove' });
  }

  private async mutate(request: Request): Promise<PagedSwmInventoryMutationResultV1> {
    const namespace = pagedInventoryNamespace(request.scope);
    const issuer = request.scope.authorAddress;
    const kaUal = request.kind === 'upsert' ? request.row.kaUal : request.expectedRow.kaUal;
    const identity = assertCanonicalDeterministicUalV1(kaUal);
    if (identity.agentAddress !== issuer || identity.chainId !== request.scope.networkId) {
      throw new Rfc64SwmAuthorInventoryProducerErrorV1('swm-inventory-producer-input', 'inventory row does not belong to the scoped network and author');
    }
    const mutation: SwmAuthorInventoryMutationV1 = request.kind === 'upsert'
      ? { kind: 'upsert', row: request.row } : { kind: 'remove', kaUal };
    let converted = false;
    for (let attempt = 1; attempt <= request.maxCasAttempts; attempt += 1) {
      const head = this.host.read(() => this.head(namespace, issuer));
      if (!head && !converted) {
        // Reading and checking a large flat inventory is the longest step: let other work run first.
        await yieldToEventLoop();
        // The flat read owns its own transaction; never nest it inside a page transaction.
        const legacy = this.host.legacy(namespace, issuer);
        if (legacy) {
          await this.convert(request, namespace, legacy);
          converted = true;
          attempt -= 1;
          continue;
        }
      }
      const plan = this.host.read(() => this.plan(namespace, issuer, head, request, mutation));
      if (plan === 'moved') continue;
      const current = (head?.objectDigest as Digest32V1 | undefined) ?? null;
      if (plan.status !== 'applied') return { status: plan.status, attempts: attempt, headObjectDigest: current };
      if ((plan.after?.count ?? 0) > MAX_PAGED_SWM_INVENTORY_ROWS_V1) {
        throw new SwmAuthorInventoryCodecErrorV1('swm-inventory-too-large',
          `row set exceeds the ${MAX_PAGED_SWM_INVENTORY_ROWS_V1.toLocaleString('en-US')}-row paged limit`);
      }
      const signed = await signPagedInventoryHead({
        namespace, scope: request.scope, issuer, root: plan.after, signer: request.signer,
        issuedAt: latestTime(request.issuedAt, head?.payload.issuedAt as TimestampMsV1 | undefined,
          request.kind === 'upsert' ? request.row.sharedAt : undefined),
        previous: head && { version: head.payload.version, objectDigest: head.objectDigest },
      });
      if (this.commit(namespace, issuer, head, mutation, plan.after, signed) === 'committed') {
        return { status: 'applied', attempts: attempt, headObjectDigest: signed.objectDigest as Digest32V1 };
      }
    }
    throw inventoryPersistenceFailure(new Rfc64SwmAuthorInventoryProducerErrorV1('swm-inventory-producer-conflict',
      `paged SWM inventory ${request.kind} did not converge after ${request.maxCasAttempts} attempts`));
  }

  /** Inside a read transaction: the successor root, or 'moved' when the head changed since it was read. */
  private plan(namespace: Digest32V1, issuer: EvmAddressV1, head: SignedPagedInventoryHead | null,
    request: Request, mutation: SwmAuthorInventoryMutationV1) {
    if (this.head(namespace, issuer)?.objectDigest !== head?.objectDigest) return 'moved' as const;
    if (!head && this.host.legacyDigest(namespace, issuer) !== null) return 'moved' as const;
    const index = this.index(namespace);
    const root = head?.payload.root ?? null;
    if (request.kind === 'remove') {
      const old = this.integrity(() => index.get(root, request.expectedRow.kaUal));
      if (!old || old.assertionVersion !== request.expectedRow.assertionVersion || old.sealDigest !== request.expectedRow.sealDigest) {
        return { status: 'absent' as const, after: root };
      }
    }
    return this.integrity(() => index.plan(root, mutation));
  }

  /** Plans again on the current connection, so a store reopened while signing can never apply a stale plan. */
  private commit(namespace: Digest32V1, issuer: EvmAddressV1, head: SignedPagedInventoryHead | null,
    mutation: SwmAuthorInventoryMutationV1, after: Root, signed: SignedPagedInventoryHead): 'committed' | 'moved' {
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
      resolve: () => this.storedHeadDigest(namespace) === signed.objectDigest ? 'committed' : 'not-committed',
      committed: () => 'committed',
    });
  }

  private save(namespace: Digest32V1, head: SignedPagedInventoryHead) {
    this.host.db().prepare('INSERT INTO rfc64_swm_paged_heads(namespace,head_json) VALUES(?,?) ON CONFLICT(namespace) DO UPDATE SET head_json=excluded.head_json')
      .run(namespace, JSON.stringify(head));
  }

  /** Converts once; after a failed check it drops the staged pages and starts once more from the signed flat inventory. */
  private async convert(request: Request, namespace: Digest32V1, legacy: LocalSwmInventorySnapshot): Promise<void> {
    try {
      await this.migrate(request, namespace, legacy);
    } catch (cause) {
      if (!this.restartable.has(cause as object)) throw cause;
      this.discardConversion(namespace);
      const fresh = this.host.legacy(namespace, request.scope.authorAddress);
      if (fresh) await this.migrate(request, namespace, fresh);
    }
  }

  private discardConversion(namespace: Digest32V1): void {
    this.host.write('discard staged paged inventory', () => {
      const db = this.host.db();
      if (db.prepare('SELECT 1 FROM rfc64_swm_paged_heads WHERE namespace=?').get(namespace)) return;
      db.prepare('DELETE FROM rfc64_swm_paged_nodes WHERE namespace=?').run(namespace);
      db.prepare('DELETE FROM rfc64_swm_paged_migrations WHERE namespace=?').run(namespace);
    });
  }

  private async migrate(request: Request, namespace: Digest32V1, legacy: LocalSwmInventorySnapshot): Promise<void> {
    const issuer = request.scope.authorAddress;
    if (legacy.head.issuer !== issuer
      || computeSwmAuthorInventoryScopeDigestV1(deriveSwmAuthorInventoryScopeFromHeadV1(legacy.head.payload)) !== namespace) {
      throw this.host.error('swm-inventory-database-corrupt', 'flat inventory head belongs to another scope or author');
    }
    assertLocalSwmInventoryBinding(legacy);
    await verifyControlEnvelopeIssuerSignatureV1(legacy.head);
    await yieldToEventLoop();
    const source = legacy.head.objectDigest as Digest32V1;
    let root: Root = null;
    for (;;) {
      const cursor = this.host.write('stage verified flat inventory pages', () => {
        if (this.head(namespace, issuer)) return null;
        if (this.host.legacyDigest(namespace, issuer) !== source) throw this.restart('flat inventory changed during conversion');
        const db = this.host.db();
        // Each batch uses the current connection's index.
        const index = this.index(namespace);
        const state = db.prepare('SELECT legacy_digest,next_row,root_json FROM rfc64_swm_paged_migrations WHERE namespace=?').get(namespace);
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
        db.prepare('INSERT INTO rfc64_swm_paged_migrations VALUES(?,?,?,?) ON CONFLICT(namespace) DO UPDATE SET next_row=excluded.next_row,root_json=excluded.root_json')
          .run(namespace, source, next, JSON.stringify(after));
        return { next, after };
      });
      if (!cursor) return;
      root = cursor.after;
      if (cursor.next === legacy.rows.length) break;
      await yieldToEventLoop();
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
      if (alreadyActive) return;
      await yieldToEventLoop();
    }
    const signed = await signPagedInventoryHead({ namespace, scope: request.scope, issuer, root, signer: request.signer,
      issuedAt: latestTime(request.issuedAt, legacy.head.payload.issuedAt),
      previous: { version: legacy.head.payload.version, objectDigest: source } });
    this.host.write('activate paged private inventory', () => {
      if (this.head(namespace, issuer)) return;
      if (this.host.legacyDigest(namespace, issuer) !== source) throw this.restart('flat inventory changed before activation');
      const db = this.host.db();
      const state = db.prepare('SELECT next_row,root_json FROM rfc64_swm_paged_migrations WHERE namespace=? AND legacy_digest=?').get(namespace, source);
      let staged: Root | undefined;
      try {
        staged = state ? parseRoot(state.root_json) : undefined;
      } catch {
        staged = undefined;
      }
      if (!state || Number(state.next_row) !== legacy.rows.length || staged === undefined || !sameRoot(staged, root)) {
        throw this.restart('staged conversion changed before activation');
      }
      this.save(namespace, signed);
      db.prepare('DELETE FROM rfc64_swm_paged_migrations WHERE namespace=?').run(namespace);
      // One authority per scope: the flat copy goes in the same transaction.
      this.host.dropLegacy(namespace, issuer, source);
    }, {
      resolve: () => this.storedHeadDigest(namespace) === signed.objectDigest ? 'committed' : 'not-committed',
      committed: () => undefined,
    });
  }
}
