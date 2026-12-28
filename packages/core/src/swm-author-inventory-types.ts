import type { AssertionCoordinateV1 } from './author-catalog-codec.js';
import type { AuthorLaneScopeV1 } from './author-lane-scope-v1.js';
import type { CanonicalDeterministicUalV1 } from './ka-content-scope.js';
import type { SignedControlEnvelopeV1, UnsignedControlEnvelopeV1 } from './sync-control-object.js';
import type { CountV1, DecimalU64V1, Digest32V1, TimestampMsV1 } from './sync-wire-scalars.js';

export const SWM_AUTHOR_INVENTORY_HEAD_OBJECT_TYPE_V1 =
  'SwmAuthorInventoryHeadV1' as const;
// A larger local row set is stored as individual SQL records. It must never be
// advertised as a v1 wire blob, including to a reader opened after a downgrade.
export const LOCAL_SWM_AUTHOR_INVENTORY_HEAD_OBJECT_TYPE_V2 = 'SwmAuthorInventoryHeadV2' as const;
export const MAX_LOCAL_SWM_AUTHOR_INVENTORY_BYTES = 64 * 1024 * 1024;
export const SWM_AUTHOR_INVENTORY_SCOPE_DIGEST_DOMAIN_V1 =
  'dkg-swm-author-inventory-scope-v1\n' as const;
export const SWM_AUTHOR_INVENTORY_ROWS_DIGEST_DOMAIN_V1 =
  'dkg-swm-author-inventory-rows-v1\n' as const;
export const MAX_SWM_AUTHOR_INVENTORY_HEAD_BYTES_V1 = 4 * 1024;
export const MAX_SWM_AUTHOR_INVENTORY_ROWS_BYTES_V1 = 8 * 1024 * 1024;
export const MAX_SWM_AUTHOR_INVENTORY_ROWS_V1 = 100_000;
export const MAX_SWM_AUTHOR_INVENTORY_SHARE_OPERATION_ID_BYTES_V1 = 256;

declare const SWM_AUTHOR_INVENTORY_SHARE_OPERATION_ID_V1_BRAND: unique symbol;

/** Canonical publisher-minted operation identity committed by an SWM inventory row. */
export type SwmAuthorInventoryShareOperationIdV1 = string & {
  readonly [SWM_AUTHOR_INVENTORY_SHARE_OPERATION_ID_V1_BRAND]: true;
};

/**
 * Exact public-CG lane whose active, author-sealed SWM-only set is attested.
 * The separate object type and digest domain deliberately prevent this
 * pre-finalization claim from being mistaken for a finalized-VM catalog.
 */
export interface SwmAuthorInventoryScopeV1 extends AuthorLaneScopeV1 {}

/** One active, completely committed SWM assertion. */
export interface SwmAuthorInventoryRowV1 {
  readonly assertionCoordinate: AssertionCoordinateV1;
  readonly assertionVersion: DecimalU64V1;
  readonly kaUal: CanonicalDeterministicUalV1;
  readonly shareOperationId: SwmAuthorInventoryShareOperationIdV1;
  readonly projectionDigest: Digest32V1;
  readonly publicTripleCount: CountV1;
  readonly privateTripleCount: CountV1;
  readonly sealDigest: Digest32V1;
  readonly sharedAt: TimestampMsV1;
  readonly expiresAt: TimestampMsV1 | null;
}

/** Constant-size signed exact-set commitment. The rows remain a separate blob. */
export interface SwmAuthorInventoryHeadV1 extends SwmAuthorInventoryScopeV1 {
  readonly version: DecimalU64V1;
  readonly previousHeadDigest: Digest32V1 | null;
  readonly totalRows: CountV1;
  readonly rowsDigest: Digest32V1;
  readonly issuedAt: TimestampMsV1;
}

export type UnsignedSwmAuthorInventoryHeadEnvelopeV1 = UnsignedControlEnvelopeV1 & {
  readonly objectType: typeof SWM_AUTHOR_INVENTORY_HEAD_OBJECT_TYPE_V1;
  readonly payload: SwmAuthorInventoryHeadV1;
};

export type SignedSwmAuthorInventoryHeadEnvelopeV1 = SignedControlEnvelopeV1 & {
  readonly objectType: typeof SWM_AUTHOR_INVENTORY_HEAD_OBJECT_TYPE_V1;
  readonly payload: SwmAuthorInventoryHeadV1;
};

export interface SwmAuthorInventorySnapshotV1 {
  readonly head: SignedSwmAuthorInventoryHeadEnvelopeV1;
  readonly rows: readonly SwmAuthorInventoryRowV1[];
}

type LocalInventoryObjectType = typeof SWM_AUTHOR_INVENTORY_HEAD_OBJECT_TYPE_V1
  | typeof LOCAL_SWM_AUTHOR_INVENTORY_HEAD_OBJECT_TYPE_V2;
export type UnsignedLocalSwmInventoryHead = UnsignedControlEnvelopeV1 & {
  readonly objectType: LocalInventoryObjectType;
  readonly payload: SwmAuthorInventoryHeadV1;
};
export type SignedLocalSwmInventoryHead = SignedControlEnvelopeV1 & {
  readonly objectType: LocalInventoryObjectType;
  readonly payload: SwmAuthorInventoryHeadV1;
};
export interface LocalSwmInventorySnapshot {
  readonly head: SignedLocalSwmInventoryHead;
  readonly rows: readonly SwmAuthorInventoryRowV1[];
}

export type SwmAuthorInventoryCodecErrorCodeV1 =
  | 'swm-inventory-schema'
  | 'swm-inventory-scalar'
  | 'swm-inventory-order'
  | 'swm-inventory-duplicate'
  | 'swm-inventory-binding'
  | 'swm-inventory-too-large';

export class SwmAuthorInventoryCodecErrorV1 extends Error {
  constructor(
    readonly code: SwmAuthorInventoryCodecErrorCodeV1,
    message: string,
    options: ErrorOptions = {},
  ) {
    super(`[${code}] ${message}`, options);
    this.name = 'SwmAuthorInventoryCodecErrorV1';
  }
}
