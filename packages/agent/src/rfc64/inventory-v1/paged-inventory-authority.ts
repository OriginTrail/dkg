import type { DatabaseSync } from 'node:sqlite';
import {
  assertCanonicalDeterministicUalV1, assertLocalSwmInventoryBinding, computeSwmAuthorInventoryScopeDigestV1,
  deriveSwmAuthorInventoryScopeFromHeadV1, snapshotSwmAuthorInventoryRowV1, type Digest32V1,
  type EvmAddressV1, type TimestampMsV1, type LocalSwmInventorySnapshot, type SwmAuthorInventoryRowV1,
} from '@origintrail-official/dkg-core';
import { verifyControlEnvelopeIssuerSignatureV1 } from '@origintrail-official/dkg-chain';
import { prepareInput, prepareRemovalInput, type MaintainRfc64SwmAuthorInventoryInputV1, type RemoveRfc64SwmAuthorInventoryInputV1 } from '../swm-author-inventory-producer-v1.js';
import { PagedInventoryIndex, type PagedInventoryProof, type PagedInventoryRoot } from './paged-inventory.js';
import { pagedInventoryNamespace, signPagedInventoryHead, verifyPagedInventoryHead, type SignedPagedInventoryHead } from './paged-inventory-head.js';

type Input = MaintainRfc64SwmAuthorInventoryInputV1 | RemoveRfc64SwmAuthorInventoryInputV1;
type Root = PagedInventoryRoot | null;
export interface PagedLookup { inventoryScopeDigest: Digest32V1; authorAddress: EvmAddressV1; kaUal: string }
export interface PagedCatalogEvidence { head: SignedPagedInventoryHead; pages: readonly string[] }
export interface PagedEvidence { head: SignedPagedInventoryHead; proof: PagedInventoryProof }
export interface PagedMutationResult {
  status: 'applied' | 'existing' | 'absent';
  attempts: number;
  headObjectDigest: string | null;
}
export interface PagedAuthorityOperations {
  maintainPagedSwmAuthorInventory(input: MaintainRfc64SwmAuthorInventoryInputV1): Promise<PagedMutationResult>;
  removePagedSwmAuthorInventory(input: RemoveRfc64SwmAuthorInventoryInputV1): Promise<PagedMutationResult>;
  readPagedCatalogEvidence(namespace: Digest32V1, author: EvmAddressV1): PagedCatalogEvidence | null;
  readPagedSwmAuthorInventoryProof(input: PagedLookup): PagedEvidence | null;
}

export interface PagedAuthorityHost {
  db(): DatabaseSync;
  read<T>(body: () => T): T;
  write<T>(label: string, body: () => T): T;
  legacy(scope: Digest32V1, author: EvmAddressV1): LocalSwmInventorySnapshot | null;
  legacyDigest(scope: Digest32V1, author: EvmAddressV1): Digest32V1 | null;
}

function latestTime(first: TimestampMsV1, ...times: Array<TimestampMsV1 | undefined>): TimestampMsV1 {
  return times.reduce<TimestampMsV1>((latest, time) => time !== undefined && BigInt(time) > BigInt(latest) ? time : latest, first);
}

function sameRow(a: SwmAuthorInventoryRowV1, b: SwmAuthorInventoryRowV1): boolean {
  return (Object.keys(a) as (keyof SwmAuthorInventoryRowV1)[]).every(key => a[key] === b[key]);
}

export class PagedInventoryAuthority {
  private cache?: { db: DatabaseSync; namespace: string; index?: PagedInventoryIndex; raw?: string; head?: SignedPagedInventoryHead };
  constructor(private readonly host: PagedAuthorityHost) {}

  private store(namespace: string) {
    const db = this.host.db();
    if (this.cache?.db !== db || this.cache.namespace !== namespace) {
      this.cache = { db, namespace };
    }
    return this.cache;
  }

  private index(namespace: Digest32V1) {
    const store = this.store(namespace);
    return store.index ??= new PagedInventoryIndex(store.db, namespace);
  }

  private head(namespace: Digest32V1, issuer: EvmAddressV1) {
    const store = this.store(namespace);
    const value = store.db.prepare('SELECT head_json FROM rfc64_swm_paged_heads WHERE namespace=?').get(namespace);
    if (!value) return null;
    const raw = value.head_json;
    if (typeof raw !== 'string' || raw.length > 8192) throw new Error('Invalid paged inventory head');
    if (store.raw === raw && store.head && store.head.issuer === issuer) return store.head;
    const head: SignedPagedInventoryHead = JSON.parse(raw);
    verifyPagedInventoryHead(head, namespace, issuer);
    store.raw = raw;
    store.head = head;
    return head;
  }

  activeDigest(namespace: Digest32V1, author: EvmAddressV1): Digest32V1 | null {
    return this.head(namespace, author)?.objectDigest as Digest32V1 | undefined ?? null;
  }

  assertLegacyWritable(namespace: Digest32V1) {
    const db = this.host.db();
    if (db.prepare('SELECT 1 FROM rfc64_swm_paged_heads WHERE namespace=? UNION ALL SELECT 1 FROM rfc64_swm_paged_migrations WHERE namespace=? LIMIT 1')
      .get(namespace, namespace)) throw new Error('Private inventory is under paged authority');
  }

  scopes() {
    return this.host.db().prepare('SELECT namespace,head_json FROM rfc64_swm_paged_heads').all().map(record => {
      const head: SignedPagedInventoryHead = JSON.parse(String(record.head_json));
      verifyPagedInventoryHead(head, record.namespace as Digest32V1, head.payload.scope.authorAddress);
      return head.payload.scope;
    });
  }

  catalog(namespace: Digest32V1, issuer: EvmAddressV1): PagedCatalogEvidence | null {
    return this.host.read(() => {
      const head = this.head(namespace, issuer);
      if (!head) return null;
      return { head: structuredClone(head), pages: this.index(namespace).catalogPages(head.payload.root) };
    });
  }

  proof(input: PagedLookup): PagedEvidence | null {
    return this.host.read(() => {
      const head = this.head(input.inventoryScopeDigest, input.authorAddress);
      if (!head) return null;
      const proof = this.index(input.inventoryScopeDigest).prove(head.payload.root, input.kaUal);
      // Return an independent envelope. Callers cannot modify the verified cache.
      return { head: structuredClone(head), proof };
    });
  }

  async mutate(request: Input): Promise<PagedMutationResult> {
    const input = 'row' in request ? prepareInput(request) : prepareRemovalInput(request);
    const namespace = pagedInventoryNamespace(input.scope);
    const issuer = input.scope.authorAddress;
    if (input.signer.issuer !== issuer) throw new Error('Wrong paged inventory signer');
    const row = 'row' in input ? snapshotSwmAuthorInventoryRowV1(input.row) : undefined;
    const ual = row?.kaUal ?? (input as RemoveRfc64SwmAuthorInventoryInputV1).expectedRow.kaUal;
    const identity = assertCanonicalDeterministicUalV1(ual);
    if (identity.agentAddress !== issuer || identity.chainId !== input.scope.networkId) throw new Error('Wrong inventory row scope');
    const maximum = input.maxCasAttempts ?? 4;
    if (!Number.isInteger(maximum) || maximum < 1 || maximum > 16) throw new Error('Invalid CAS attempt limit');
    for (let attempts = 1; attempts <= maximum; attempts++) {
      const head = this.host.read(() => this.head(namespace, issuer));
      // Legacy lookup owns its own read transaction; never nest it inside the page transaction.
      if (!head) {
        const legacy = this.host.legacy(namespace, issuer);
        if (legacy) {
          await this.migrate(input, namespace, legacy);
          attempts--;
          continue;
        }
      }
      const index = this.index(namespace);
      const plan = this.host.read(() => {
        if (this.head(namespace, issuer)?.objectDigest !== head?.objectDigest) return 'retry' as const;
        const root = head?.payload.root ?? null;
        if (row) return index.plan(root, { kind: 'upsert', row });
        const old = index.get(root, ual);
        if (old) {
          const expected = (input as RemoveRfc64SwmAuthorInventoryInputV1).expectedRow;
          if (old.assertionVersion !== expected.assertionVersion || old.sealDigest !== expected.sealDigest) {
            return null;
          }
        }
        return index.plan(root, { kind: 'remove', kaUal: ual });
      });
      if (plan === 'retry') continue;
      if (plan === null) return { status: 'absent', attempts, headObjectDigest: head?.objectDigest ?? null };
      if (plan.status !== 'applied') return { status: plan.status, attempts, headObjectDigest: head?.objectDigest ?? null };
      const signed = await signPagedInventoryHead({ namespace, scope: input.scope, issuer, root: plan.after, signer: input.signer,
        issuedAt: latestTime(input.issuedAt, head?.payload.issuedAt as TimestampMsV1 | undefined, row?.sharedAt), previous: head && { version: head.payload.version, objectDigest: head.objectDigest } });
      const applied = this.host.write('commit signed paged inventory', () => {
        if (this.head(namespace, issuer)?.objectDigest !== head?.objectDigest) return false;
        if (!head && this.host.legacyDigest(namespace, issuer) !== null) return false;
        index.apply(plan);
        this.save(namespace, signed);
        return true;
      });
      if (applied) return { status: 'applied', attempts, headObjectDigest: signed.objectDigest };
    }
    throw new Error('Concurrent paged inventory update exceeded retry limit');
  }

  private save(namespace: Digest32V1, head: SignedPagedInventoryHead) {
    this.host.db().prepare('INSERT INTO rfc64_swm_paged_heads(namespace,head_json) VALUES(?,?) ON CONFLICT(namespace) DO UPDATE SET head_json=excluded.head_json')
      .run(namespace, JSON.stringify(head));
  }

  private async migrate(input: Input, namespace: Digest32V1, legacy: LocalSwmInventorySnapshot) {
    const issuer = input.scope.authorAddress;
    if (legacy.head.issuer !== issuer || computeSwmAuthorInventoryScopeDigestV1(deriveSwmAuthorInventoryScopeFromHeadV1(legacy.head.payload)) !== namespace) {
      throw new Error('Legacy inventory scope mismatch');
    }
    assertLocalSwmInventoryBinding(legacy);
    await verifyControlEnvelopeIssuerSignatureV1(legacy.head);
    const source = legacy.head.objectDigest;
    const index = this.index(namespace);
    let root: Root = null;
    for (;;) {
      const cursor = this.host.write('stage verified legacy inventory page batch', () => {
        if (this.head(namespace, issuer)) return null;
        if (this.host.legacyDigest(namespace, issuer) !== source) throw new Error('Legacy inventory changed during conversion');
        const db = this.host.db();
        const state = db.prepare('SELECT legacy_digest,next_row,root_json FROM rfc64_swm_paged_migrations WHERE namespace=?').get(namespace);
        if (state && state.legacy_digest !== source) throw new Error('Staged inventory predecessor changed');
        let next = state ? Number(state.next_row) : 0;
        let after: Root = state ? JSON.parse(String(state.root_json)) : null;
        if (!Number.isSafeInteger(next) || next < 0 || next > legacy.rows.length || (after?.count ?? 0) !== next) throw new Error('Invalid migration checkpoint');
        const end = Math.min(next + 128, legacy.rows.length);
        for (; next < end; next++) {
          const patch = index.plan(after, { kind: 'upsert', row: legacy.rows[next]! });
          if (patch.status !== 'applied') throw new Error('Duplicate asset in migration');
          index.apply(patch);
          after = patch.after;
        }
        db.prepare('INSERT INTO rfc64_swm_paged_migrations VALUES(?,?,?,?) ON CONFLICT(namespace) DO UPDATE SET next_row=excluded.next_row,root_json=excluded.root_json')
          .run(namespace, source, next, JSON.stringify(after));
        return { next, after };
      });
      if (!cursor) return;
      root = cursor.after;
      if (cursor.next === legacy.rows.length) break;
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    // Even a resumed conversion independently checks each authenticated source
    // row against the final root. The signed predecessor stays valid until cutover.
    for (let start = 0; start < legacy.rows.length; start += 128) {
      const alreadyActive = this.host.read(() => {
        if (this.head(namespace, issuer)) return true;
        for (const row of legacy.rows.slice(start, start + 128)) {
          const found = index.get(root, row.kaUal);
          if (!found || !sameRow(row, found)) throw new Error('Converted inventory differs from signed predecessor');
        }
        return false;
      });
      if (alreadyActive) return;
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    const signed = await signPagedInventoryHead({ namespace, scope: input.scope, issuer, root, issuedAt: latestTime(input.issuedAt, legacy.head.payload.issuedAt),
      signer: input.signer, previous: { version: legacy.head.payload.version, objectDigest: source } });
    this.host.write('activate paged private inventory', () => {
      if (this.head(namespace, issuer)) return;
      if (this.host.legacyDigest(namespace, issuer) !== source) throw new Error('Signed migration predecessor changed');
      this.save(namespace, signed);
      this.host.db().prepare('DELETE FROM rfc64_swm_paged_migrations WHERE namespace=?').run(namespace);
    });
  }
}
