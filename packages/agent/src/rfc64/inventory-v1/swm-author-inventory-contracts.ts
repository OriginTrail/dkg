import type {
  Digest32V1,
  EvmAddressV1,
  SwmAuthorInventoryRowV1,
  LocalSwmInventorySnapshot,
  SwmAuthorInventoryScopeV1,
  TimestampMsV1,
} from '@origintrail-official/dkg-core';
import type { VerifiedControlEnvelopeIssuerSignatureV1 } from '@origintrail-official/dkg-chain';
import type { SignedPagedInventoryHead } from './paged-inventory-head.js';
import type { PagedInventoryRoot } from './paged-inventory.js';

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
  | {
      readonly kind: 'remove';
      readonly kaUal: SwmAuthorInventoryRowV1['kaUal'];
      /** Flat inventories only: further rows that go in the same successor. */
      readonly moreKaUals?: readonly SwmAuthorInventoryRowV1['kaUal'][];
    };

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

export interface PagedCatalogEvidence { head: SignedPagedInventoryHead; pages: readonly string[] }

/** One change the paged store plans: an upsert, or the exact removal of a confirmed row. */
export type PagedSwmInventoryMutationV1 =
  | Readonly<{ kind: 'upsert'; row: SwmAuthorInventoryRowV1 }>
  | Readonly<{ kind: 'remove'; expectedRow: Readonly<Pick<SwmAuthorInventoryRowV1, 'kaUal' | 'assertionVersion' | 'sealDigest'>> }>;

/** The current head and the root after one change, planned in one read. Only `commitMutation` takes it back. */
export interface PagedSwmInventoryPlanV1 {
  readonly namespace: Digest32V1;
  readonly issuer: EvmAddressV1;
  readonly head: SignedPagedInventoryHead | null;
  readonly mutation: SwmAuthorInventoryMutationV1;
  readonly status: 'applied' | 'existing' | 'absent';
  readonly after: PagedInventoryRoot | null;
}

/** Staged pages that hold exactly one signed flat inventory, ready to activate under a head chained to it. */
export interface PagedSwmInventoryConversionV1 {
  readonly namespace: Digest32V1;
  readonly issuer: EvmAddressV1;
  /** The flat head the pages replace, and so the activation head's predecessor. */
  readonly previous: Readonly<{ objectDigest: Digest32V1; version: string; issuedAt: TimestampMsV1 }>;
  readonly rows: number;
  readonly root: PagedInventoryRoot | null;
}

/**
 * An author's paged private inventory in one graph, as one capability. The
 * store plans, stages, checks and commits; the producer signs every head, so
 * nothing here takes a signer. A signed head is stored only as the exact
 * successor of what the store planned or staged.
 */
export interface PagedSwmInventoryCapabilityV1 {
  state(inventoryScopeDigest: Digest32V1, authorAddress: EvmAddressV1): PagedInventoryStateV1;
  catalogEvidence(inventoryScopeDigest: Digest32V1, authorAddress: EvmAddressV1): PagedCatalogEvidence | null;
  /** One read: the head and the root after `mutation`, or 'flat' while the rows are still in the flat inventory. */
  planMutation(scope: SwmAuthorInventoryScopeV1, mutation: PagedSwmInventoryMutationV1): PagedSwmInventoryPlanV1 | 'flat';
  /** Commits `signed` over the planned head, or answers 'moved' when another write got there first. */
  commitMutation(plan: PagedSwmInventoryPlanV1, signed: SignedPagedInventoryHead): 'committed' | 'moved';
  /** Stages the signed flat inventory as pages, resumably, and checks every row: null when there is none or pages rule. */
  stageConversion(scope: SwmAuthorInventoryScopeV1): Promise<PagedSwmInventoryConversionV1 | null>;
  /** Makes the staged pages authoritative under `signed` and drops the flat copy, in one transaction. */
  activateConversion(conversion: PagedSwmInventoryConversionV1, signed: SignedPagedInventoryHead): void;
  /** After a conversion failed one of its checks, drops what it staged, so it starts once more from the flat inventory. */
  discardFailedConversion(scope: SwmAuthorInventoryScopeV1, cause: unknown): boolean;
}

export function guardPagedSwmInventoryCapabilityV1(
  capability: PagedSwmInventoryCapabilityV1, requireOpen: () => void,
): PagedSwmInventoryCapabilityV1 {
  // Like the flat operations, a closed owner refuses before any work starts.
  return Object.freeze({
    state: (scope: Digest32V1, author: EvmAddressV1) => { requireOpen(); return capability.state(scope, author); },
    catalogEvidence: (scope: Digest32V1, author: EvmAddressV1) => { requireOpen(); return capability.catalogEvidence(scope, author); },
    planMutation: (scope: SwmAuthorInventoryScopeV1, mutation: PagedSwmInventoryMutationV1) => {
      requireOpen(); return capability.planMutation(scope, mutation);
    },
    commitMutation: (plan: PagedSwmInventoryPlanV1, signed: SignedPagedInventoryHead) => {
      requireOpen(); return capability.commitMutation(plan, signed);
    },
    stageConversion: (scope: SwmAuthorInventoryScopeV1) => { requireOpen(); return capability.stageConversion(scope); },
    activateConversion: (conversion: PagedSwmInventoryConversionV1, signed: SignedPagedInventoryHead) => {
      requireOpen(); return capability.activateConversion(conversion, signed);
    },
    discardFailedConversion: (scope: SwmAuthorInventoryScopeV1, cause: unknown) => {
      requireOpen(); return capability.discardFailedConversion(scope, cause);
    },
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
