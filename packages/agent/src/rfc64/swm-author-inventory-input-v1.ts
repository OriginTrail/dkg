import {
  MAX_SWM_AUTHOR_INVENTORY_ROWS_BYTES_V1,
  assertCanonicalDigest,
  assertCanonicalDeterministicUalV1,
  assertSwmAuthorInventoryScopeV1,
  parseCanonicalDecimalU64,
  parseDeterministicKnowledgeAssetUal,
  snapshotSwmAuthorInventoryRowV1,
  type SwmAuthorInventoryRowV1,
  type SwmAuthorInventoryScopeV1,
  type TimestampMsV1,
} from '@origintrail-official/dkg-core';
import {
  Rfc64ControlEnvelopeSigningErrorV1,
  type Rfc64ControlEnvelopeEip191SignerV1,
} from './control-envelope-signer-v1.js';

/**
 * Inputs and errors shared by the flat inventory producer and the paged
 * private inventory. Neither store layer imports the other's writer.
 */
export const RFC64_SWM_AUTHOR_INVENTORY_PRODUCER_MAX_CAS_ATTEMPTS_V1 = 4;

export type Rfc64SwmAuthorInventoryProducerErrorCodeV1 =
  | 'swm-inventory-producer-input'
  | 'swm-inventory-producer-history'
  | 'swm-inventory-producer-signer'
  | 'swm-inventory-producer-conflict'
  /** Not a failure: the successor no longer fits the flat head, so the caller moves the inventory to pages. */
  | 'swm-inventory-producer-paging-required';

export class Rfc64SwmAuthorInventoryProducerErrorV1 extends Error {
  constructor(
    readonly code: Rfc64SwmAuthorInventoryProducerErrorCodeV1,
    message: string,
    options: ErrorOptions = {},
  ) {
    super(`[${code}] ${message}`, options);
    this.name = 'Rfc64SwmAuthorInventoryProducerErrorV1';
  }
}

/** The signer error every inventory writer reports, so a signer outage stays retryable. */
export function swmInventorySignerFailureV1(cause: unknown): Rfc64SwmAuthorInventoryProducerErrorV1 {
  return new Rfc64SwmAuthorInventoryProducerErrorV1(
    'swm-inventory-producer-signer',
    cause instanceof Rfc64ControlEnvelopeSigningErrorV1 && cause.phase === 'callback'
      ? 'SWM inventory signer callback failed'
      : 'SWM inventory signer did not produce a canonical author signature',
    { cause },
  );
}

export interface MaintainRfc64SwmAuthorInventoryInputV1 {
  readonly scope: SwmAuthorInventoryScopeV1;
  readonly row: SwmAuthorInventoryRowV1;
  readonly issuedAt: TimestampMsV1;
  readonly signer: Rfc64ControlEnvelopeEip191SignerV1;
  readonly maxCasAttempts?: number;
  /**
   * Flat writer only. A successor whose canonical rows exceed this many bytes is
   * refused with `swm-inventory-producer-paging-required` before it is signed.
   */
  readonly pageAboveBytes?: number;
}

export interface RemoveRfc64SwmAuthorInventoryInputV1 {
  readonly scope: SwmAuthorInventoryScopeV1;
  /** Exact SWM row identity that reached VM; a newer row for the UAL is preserved. */
  readonly expectedRow: Readonly<Rfc64ConfirmedSwmAuthorInventoryRowIdentityV1>;
  /** Flat inventories only: further rows, each of another asset, that go in the same signed successor. */
  readonly moreRows?: readonly Readonly<Rfc64ConfirmedSwmAuthorInventoryRowIdentityV1>[];
  readonly issuedAt: TimestampMsV1;
  readonly signer: Rfc64ControlEnvelopeEip191SignerV1;
  readonly maxCasAttempts?: number;
}

/**
 * Canonical identity required to remove exactly one confirmed SWM row. The same content shared again
 * has the same version and seal; with `shareOperationId` only the row of that one share goes.
 */
export type Rfc64ConfirmedSwmAuthorInventoryRowIdentityV1 = Pick<
  SwmAuthorInventoryRowV1,
  'kaUal' | 'assertionVersion' | 'sealDigest'
> & Partial<Pick<SwmAuthorInventoryRowV1, 'shareOperationId'>>;

/** Whether the inventory's current row is the one that `expected` names. */
export function isExpectedSwmInventoryRowV1(
  row: Readonly<SwmAuthorInventoryRowV1> | null | undefined,
  expected: Readonly<Rfc64ConfirmedSwmAuthorInventoryRowIdentityV1>,
): row is Readonly<SwmAuthorInventoryRowV1> {
  return !!row
    && row.assertionVersion === expected.assertionVersion
    && row.sealDigest === expected.sealDigest
    && (expected.shareOperationId === undefined || row.shareOperationId === expected.shareOperationId);
}

/** Validate and freeze one upsert; the flat and paged writers share these checks. */
export function prepareSwmInventoryUpsertInputV1(input: MaintainRfc64SwmAuthorInventoryInputV1): Readonly<{
  scope: Readonly<SwmAuthorInventoryScopeV1>;
  row: Readonly<SwmAuthorInventoryRowV1>;
  issuedAt: TimestampMsV1;
  signer: Rfc64ControlEnvelopeEip191SignerV1;
  maxCasAttempts: number;
  pageAboveBytes: number | undefined;
}> {
  try {
    assertSwmAuthorInventoryScopeV1(input.scope);
    const scope = Object.freeze({ ...input.scope });
    const row = snapshotSwmAuthorInventoryRowV1(input.row);
    const signer = Object.freeze({
      issuer: input.signer.issuer,
      signDigest: input.signer.signDigest,
    });
    if (typeof signer.signDigest !== 'function' || signer.issuer !== scope.authorAddress) {
      throw new Error('inventory signer must be the scoped author');
    }
    parseCanonicalDecimalU64(input.issuedAt, 'issuedAt');
    if (BigInt(input.issuedAt) < BigInt(row.sharedAt)) {
      throw new Error('inventory issuedAt must not precede the shared row');
    }
    const maxCasAttempts = input.maxCasAttempts
      ?? RFC64_SWM_AUTHOR_INVENTORY_PRODUCER_MAX_CAS_ATTEMPTS_V1;
    if (!Number.isSafeInteger(maxCasAttempts) || maxCasAttempts < 1 || maxCasAttempts > 16) {
      throw new Error('maxCasAttempts must be an integer in 1..16');
    }
    const pageAboveBytes = input.pageAboveBytes;
    if (pageAboveBytes !== undefined && (!Number.isSafeInteger(pageAboveBytes) || pageAboveBytes < 1
      || pageAboveBytes > MAX_SWM_AUTHOR_INVENTORY_ROWS_BYTES_V1)) {
      throw new Error('pageAboveBytes must be an integer in 1..the v1 byte limit');
    }
    return Object.freeze({ scope, row, issuedAt: input.issuedAt, signer, maxCasAttempts, pageAboveBytes });
  } catch (cause) {
    throw new Rfc64SwmAuthorInventoryProducerErrorV1(
      'swm-inventory-producer-input',
      'SWM inventory producer input is not canonical or internally bound',
      { cause },
    );
  }
}

function snapshotRemovalRowV1(
  scope: Readonly<SwmAuthorInventoryScopeV1>,
  row: Readonly<Rfc64ConfirmedSwmAuthorInventoryRowIdentityV1>,
): Readonly<Rfc64ConfirmedSwmAuthorInventoryRowIdentityV1> {
  const canonicalUal = assertCanonicalDeterministicUalV1(row.kaUal);
  if (
    canonicalUal.agentAddress !== scope.authorAddress
    || parseDeterministicKnowledgeAssetUal(canonicalUal.ual).chainId !== scope.networkId
  ) throw new Error('removal UAL does not belong to the scoped network and author');
  parseCanonicalDecimalU64(row.assertionVersion, 'expectedRow.assertionVersion');
  if (BigInt(row.assertionVersion) < 1n) {
    throw new Error('removal assertion version must be positive');
  }
  assertCanonicalDigest(row.sealDigest, 'expectedRow.sealDigest');
  return Object.freeze({
    kaUal: canonicalUal.ual,
    assertionVersion: row.assertionVersion,
    sealDigest: row.sealDigest,
    ...(row.shareOperationId === undefined ? {} : { shareOperationId: row.shareOperationId }),
  });
}

/** Validate and freeze one exact removal; the flat and paged writers share these checks. */
export function prepareSwmInventoryRemovalInputV1(input: RemoveRfc64SwmAuthorInventoryInputV1): Readonly<{
  scope: Readonly<SwmAuthorInventoryScopeV1>;
  expectedRow: Readonly<Rfc64ConfirmedSwmAuthorInventoryRowIdentityV1>;
  moreRows: readonly Readonly<Rfc64ConfirmedSwmAuthorInventoryRowIdentityV1>[];
  issuedAt: TimestampMsV1;
  signer: Rfc64ControlEnvelopeEip191SignerV1;
  maxCasAttempts: number;
}> {
  try {
    assertSwmAuthorInventoryScopeV1(input.scope);
    const scope = Object.freeze({ ...input.scope });
    const signer = Object.freeze({
      issuer: input.signer.issuer,
      signDigest: input.signer.signDigest,
    });
    if (typeof signer.signDigest !== 'function' || signer.issuer !== scope.authorAddress) {
      throw new Error('inventory signer must be the scoped author');
    }
    const expectedRow = snapshotRemovalRowV1(scope, input.expectedRow);
    const moreRows = Object.freeze((input.moreRows ?? []).map((row) => snapshotRemovalRowV1(scope, row)));
    parseCanonicalDecimalU64(input.issuedAt, 'issuedAt');
    const maxCasAttempts = input.maxCasAttempts
      ?? RFC64_SWM_AUTHOR_INVENTORY_PRODUCER_MAX_CAS_ATTEMPTS_V1;
    if (!Number.isSafeInteger(maxCasAttempts) || maxCasAttempts < 1 || maxCasAttempts > 16) {
      throw new Error('maxCasAttempts must be an integer in 1..16');
    }
    return Object.freeze({
      scope,
      expectedRow,
      moreRows,
      issuedAt: input.issuedAt,
      signer,
      maxCasAttempts,
    });
  } catch (cause) {
    throw new Rfc64SwmAuthorInventoryProducerErrorV1(
      'swm-inventory-producer-input',
      'SWM inventory removal input is not canonical or internally bound',
      { cause },
    );
  }
}
