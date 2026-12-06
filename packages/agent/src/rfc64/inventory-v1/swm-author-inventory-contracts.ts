import type {
  Digest32V1,
  EvmAddressV1,
  SwmAuthorInventoryRowV1,
  LocalSwmInventorySnapshot,
  SwmAuthorInventoryScopeV1,
} from '@origintrail-official/dkg-core';
import type { VerifiedControlEnvelopeIssuerSignatureV1 } from '@origintrail-official/dkg-chain';
import type {
  MaintainRfc64SwmAuthorInventoryInputV1,
  RemoveRfc64SwmAuthorInventoryInputV1,
} from '../swm-author-inventory-input-v1.js';
import type { SignedPagedInventoryHead } from './paged-inventory-head.js';

/** Error codes owned by the durable SWM author-inventory boundary. */
export type SwmAuthorInventoryErrorCodeV1 =
  | 'swm-inventory-input'
  | 'swm-inventory-cas-conflict'
  | 'swm-inventory-database-corrupt'
  /** The scope's inventory is converting or converted to pages; flat writes go to the paged writer instead. */
  | 'swm-inventory-paged-authority';

export type SwmAuthorInventoryErrorFactoryV1 = (
  code: SwmAuthorInventoryErrorCodeV1,
  message: string,
  options?: ErrorOptions,
) => Error;

const SWM_AUTHOR_INVENTORY_ERROR_CODES_V1 = new Set<SwmAuthorInventoryErrorCodeV1>([
  'swm-inventory-input',
  'swm-inventory-cas-conflict',
  'swm-inventory-database-corrupt',
  'swm-inventory-paged-authority',
]);

export function isSwmAuthorInventoryErrorCodeV1(
  value: unknown,
): value is SwmAuthorInventoryErrorCodeV1 {
  return typeof value === 'string'
    && SWM_AUTHOR_INVENTORY_ERROR_CODES_V1.has(value as SwmAuthorInventoryErrorCodeV1);
}

export function isSwmAuthorInventoryErrorV1(
  value: unknown,
  code?: SwmAuthorInventoryErrorCodeV1,
): value is Error & { readonly code: SwmAuthorInventoryErrorCodeV1 } {
  if (!(value instanceof Error) || !('code' in value)) return false;
  const actual = (value as Error & { readonly code?: unknown }).code;
  return isSwmAuthorInventoryErrorCodeV1(actual)
    && (code === undefined || actual === code);
}

export type SwmAuthorInventoryMutationV1 =
  | { readonly kind: 'upsert'; readonly row: SwmAuthorInventoryRowV1 }
  | { readonly kind: 'remove'; readonly kaUal: SwmAuthorInventoryRowV1['kaUal'] };

export interface CompareAndSwapSwmAuthorInventoryInputV1 {
  readonly snapshot: LocalSwmInventorySnapshot;
  readonly mutation: SwmAuthorInventoryMutationV1;
  /**
   * Process-local proof bound to the exact signed head envelope. EIP-191 heads
   * may omit this because the synchronous boundary verifies them directly;
   * EIP-1271 heads must provide verifier-issued finalized-chain evidence.
   */
  readonly issuerSignature?: VerifiedControlEnvelopeIssuerSignatureV1;
  /** `null` initializes version 0; otherwise the exact current head must match. */
  readonly expectedCurrentHeadDigest: Digest32V1 | null;
}

/**
 * Exact signed successor produced by merging a non-empty canonical row set into
 * the current inventory. Persistence verifies the merge again under the CAS
 * transaction before replacing the SQL row set.
 */
export interface CompareAndSwapMergeSwmAuthorInventoryInputV1 {
  readonly snapshot: LocalSwmInventorySnapshot;
  readonly mergeRows: readonly SwmAuthorInventoryRowV1[];
  readonly issuerSignature?: VerifiedControlEnvelopeIssuerSignatureV1;
  /** `null` initializes version 0; otherwise the exact current head must match. */
  readonly expectedCurrentHeadDigest: Digest32V1 | null;
}

export interface SwmAuthorInventoryCasResultV1 {
  readonly status: 'applied' | 'existing';
  readonly snapshot: LocalSwmInventorySnapshot;
}

/** Exact retirement of one obsolete authority-generation inventory. */
export interface DeleteSwmAuthorInventoryInputV1 {
  readonly inventoryScopeDigest: Digest32V1;
  readonly authorAddress: EvmAddressV1;
  readonly expectedCurrentHeadDigest: Digest32V1;
}

/** `none`: no pages (flat or no inventory). `converting`: staged, the flat inventory still rules. `active`: pages rule. */
export type PagedInventoryStateV1 = 'none' | 'converting' | 'active';

/** An upsert finds its row under the current head or writes a new head. */
export interface PagedSwmInventoryUpsertResultV1 {
  readonly status: 'applied' | 'existing';
  readonly attempts: number;
  readonly headObjectDigest: Digest32V1;
}

/** A removal that finds no paged head has no digest to name. */
export interface PagedSwmInventoryRemovalResultV1 {
  readonly status: 'applied' | 'absent';
  readonly attempts: number;
  readonly headObjectDigest: Digest32V1 | null;
}

export interface PagedCatalogEvidence { head: SignedPagedInventoryHead; pages: readonly string[] }

/** An author's paged private inventory in one graph, as one capability. */
export interface PagedSwmInventoryCapabilityV1 {
  state(inventoryScopeDigest: Digest32V1, authorAddress: EvmAddressV1): PagedInventoryStateV1;
  maintain(input: MaintainRfc64SwmAuthorInventoryInputV1): Promise<PagedSwmInventoryUpsertResultV1>;
  remove(input: RemoveRfc64SwmAuthorInventoryInputV1): Promise<PagedSwmInventoryRemovalResultV1>;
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

export interface Rfc64SwmAuthorInventoryOperationsV1 {
  /** Registered private inventories that outgrew the flat head. Absent where the store has no paged tables. */
  readonly pagedInventory?: PagedSwmInventoryCapabilityV1;
  /** Durable discovery includes empty heads and authors not registered locally. */
  listSwmAuthorInventoryScopesV1(): readonly SwmAuthorInventoryScopeV1[];
  readSwmAuthorInventoryHeadDigestV1(
    inventoryScopeDigest: Digest32V1,
    authorAddress: EvmAddressV1,
  ): Digest32V1 | null;
  /** A local row hint; callers still verify its author seal and semantic content. */
  readSwmAuthorInventoryRowV1(
    inventoryScopeDigest: Digest32V1,
    authorAddress: EvmAddressV1,
    kaUal: SwmAuthorInventoryRowV1['kaUal'],
  ): Readonly<SwmAuthorInventoryRowV1> | null;
  readSwmAuthorInventorySnapshotV1(
    inventoryScopeDigest: Digest32V1,
    authorAddress: EvmAddressV1,
  ): LocalSwmInventorySnapshot | null;
  compareAndSwapSwmAuthorInventoryV1(
    input: CompareAndSwapSwmAuthorInventoryInputV1,
  ): SwmAuthorInventoryCasResultV1;
  compareAndSwapMergeSwmAuthorInventoryV1(
    input: CompareAndSwapMergeSwmAuthorInventoryInputV1,
  ): SwmAuthorInventoryCasResultV1;
  deleteSwmAuthorInventoryV1(input: DeleteSwmAuthorInventoryInputV1): void;
}


/** Build the feature-owned non-owning SWM author-inventory capability. */
export function createRfc64SwmAuthorInventoryOperationsViewV1(
  inventory: Rfc64SwmAuthorInventoryOperationsV1,
  requireOwnerOpen: () => void,
): Rfc64SwmAuthorInventoryOperationsV1 {
  return Object.freeze({
    ...(inventory.pagedInventory && {
      pagedInventory: guardPagedSwmInventoryCapabilityV1(inventory.pagedInventory, requireOwnerOpen),
    }),
    listSwmAuthorInventoryScopesV1: () => {
      requireOwnerOpen();
      return inventory.listSwmAuthorInventoryScopesV1();
    },
    readSwmAuthorInventoryHeadDigestV1: (
      inventoryScopeDigest: Digest32V1,
      authorAddress: EvmAddressV1,
    ): Digest32V1 | null => {
      requireOwnerOpen();
      return inventory.readSwmAuthorInventoryHeadDigestV1(inventoryScopeDigest, authorAddress);
    },
    readSwmAuthorInventoryRowV1: (scope: Digest32V1, author: EvmAddressV1, kaUal: SwmAuthorInventoryRowV1['kaUal']) => {
      requireOwnerOpen();
      return inventory.readSwmAuthorInventoryRowV1(scope, author, kaUal);
    },
    readSwmAuthorInventorySnapshotV1: (
      inventoryScopeDigest: Digest32V1,
      authorAddress: EvmAddressV1,
    ): LocalSwmInventorySnapshot | null => {
      requireOwnerOpen();
      return inventory.readSwmAuthorInventorySnapshotV1(
        inventoryScopeDigest,
        authorAddress,
      );
    },
    compareAndSwapSwmAuthorInventoryV1: (
      input: CompareAndSwapSwmAuthorInventoryInputV1,
    ): SwmAuthorInventoryCasResultV1 => {
      requireOwnerOpen();
      return inventory.compareAndSwapSwmAuthorInventoryV1(input);
    },
    compareAndSwapMergeSwmAuthorInventoryV1: (
      input: CompareAndSwapMergeSwmAuthorInventoryInputV1,
    ): SwmAuthorInventoryCasResultV1 => {
      requireOwnerOpen();
      return inventory.compareAndSwapMergeSwmAuthorInventoryV1(input);
    },
    deleteSwmAuthorInventoryV1: (input: DeleteSwmAuthorInventoryInputV1): void => {
      requireOwnerOpen();
      inventory.deleteSwmAuthorInventoryV1(input);
    },
  });
}
