// SPDX-License-Identifier: Apache-2.0

import {
  type GraphScopedAssertionSealCandidate,
} from './assertion-seal.js';
import {
  type AssertionCoordinateV1,
  type CatalogLaneV1,
  type ContextGraphIdV1,
  type SubGraphNameV1,
} from './author-catalog-codec.js';
import {
  type CanonicalDeterministicUalV1,
} from './ka-content-scope.js';
import {
  assertCanonicalDigest,
  type ChainIdV1,
  type DecimalU64V1,
  type Digest32V1,
  type EvmAddressV1,
  type KaIdV1,
} from './sync-wire-scalars.js';
import {
  type CanonicalIsoUtcMillisV1,
} from './xsd-date-time.js';
import {
  type TypedRdfStoreObjectV1,
  type TypedRdfStoreRowV1,
} from './typed-rdf-store-row-v1.js';

declare const HEX_32_V1_BRAND: unique symbol;

declare const POSITIVE_DECIMAL_U64_V1_BRAND: unique symbol;

declare const SEAL_TRIPLE_COUNT_V1_BRAND: unique symbol;

export type Hex32V1 = string & { readonly [HEX_32_V1_BRAND]: true };

export type PositiveDecimalU64V1 = DecimalU64V1 & {
  readonly [POSITIVE_DECIMAL_U64_V1_BRAND]: true;
};

export type SealTripleCountV1 = DecimalU64V1 & {
  readonly [SEAL_TRIPLE_COUNT_V1_BRAND]: true;
};

export type { CanonicalIsoUtcMillisV1 } from './xsd-date-time.js';

export type { CanonicalDeterministicUalV1 } from './ka-content-scope.js';

export interface CanonicalGraphScopedAuthorSealV1 {
  readonly assertionMerkleRoot: Digest32V1;
  readonly authorAddress: EvmAddressV1;
  readonly authorAttestationR: Hex32V1;
  readonly authorAttestationVS: Hex32V1;
  readonly authorSchemeVersion: '1';
  readonly assertedAtChainId: ChainIdV1;
  readonly assertedAtKav10Address: EvmAddressV1;
  readonly reservedKaId: KaIdV1;
  readonly assertionFinalizedAt: CanonicalIsoUtcMillisV1;
  readonly contentScopeVersion: '2';
  readonly kaUal: CanonicalDeterministicUalV1;
  readonly assertionVersion: PositiveDecimalU64V1;
  readonly publicTripleCount: SealTripleCountV1;
  readonly privateTripleCount: SealTripleCountV1;
  readonly privateMerkleRoot: Digest32V1 | null;
}

/** Authenticated catalog coordinate used to derive subject and physical metadata graph. */
export interface CanonicalGraphScopedAuthorSealCoordinateV1 extends CatalogLaneV1 {
  readonly contextGraphId: ContextGraphIdV1;
  readonly subGraphName: SubGraphNameV1 | null;
  readonly authorAddress: EvmAddressV1;
  readonly assertionCoordinate: AssertionCoordinateV1;
}

export interface CanonicalGraphScopedAuthorSealRowV1 {
  readonly subject: string;
  readonly predicate: string;
  readonly object: string;
  readonly graph: string;
}

export type CanonicalAuthorSealStoreObjectV1 = TypedRdfStoreObjectV1;

/** Backend-neutral typed adapter row accepted by the strict inverse decoder. */
export type CanonicalAuthorSealStoreRowV1 = TypedRdfStoreRowV1;

export interface CanonicalGraphScopedAuthorSealPlacementV1 {
  readonly subject: string;
  readonly metaGraph: string;
}

export interface DecodedCanonicalGraphScopedAuthorSealRowsV1 {
  readonly payload: CanonicalGraphScopedAuthorSealV1;
  readonly canonicalSealBytes: Uint8Array;
  readonly sealDigest: Digest32V1;
  readonly placement: CanonicalGraphScopedAuthorSealPlacementV1;
  readonly rows: readonly CanonicalGraphScopedAuthorSealRowV1[];
}

export interface ClassifiedCanonicalGraphScopedAuthorSealRowsV1
  extends DecodedCanonicalGraphScopedAuthorSealRowsV1 {
  readonly candidate: GraphScopedAssertionSealCandidate;
}

export type CanonicalGraphScopedAuthorSealErrorCode =
  | 'canonical-seal-schema'
  | 'canonical-seal-scalar'
  | 'canonical-seal-timestamp'
  | 'canonical-seal-ual'
  | 'canonical-seal-binding'
  | 'canonical-seal-count'
  | 'canonical-seal-private-root'
  | 'canonical-seal-too-large'
  | 'canonical-seal-coordinate'
  | 'canonical-seal-row-schema'
  | 'canonical-seal-row-cardinality'
  | 'canonical-seal-row-term'
  | 'canonical-seal-projection'
  | 'canonical-seal-candidate-rejected';

export class CanonicalGraphScopedAuthorSealError extends Error {
  constructor(
    readonly code: CanonicalGraphScopedAuthorSealErrorCode,
    message: string,
    options: ErrorOptions = {},
  ) {
    super(`[${code}] ${message}`, options);
    this.name = 'CanonicalGraphScopedAuthorSealError';
  }
}

export function hex32ToBytes(value: string): Uint8Array {
  const bytes = new Uint8Array(32);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(value.slice(2 + (index * 2), 4 + (index * 2)), 16);
  }
  return bytes;
}

export function bytesToLowerHex32(bytes: Uint8Array, label: string): string {
  if (bytes.byteLength !== 32) {
    fail('canonical-seal-scalar', `${label} must contain exactly 32 bytes`);
  }
  let result = '0x';
  for (const byte of bytes) result += byte.toString(16).padStart(2, '0');
  return result;
}

export function bytesToDigest(bytes: Uint8Array): Digest32V1 {
  let result = '0x';
  for (const byte of bytes) result += byte.toString(16).padStart(2, '0');
  assertCanonicalDigest(result, 'computed canonical author-seal digest');
  return result;
}

export function fail(
  code: CanonicalGraphScopedAuthorSealErrorCode,
  message: string,
  cause?: unknown,
): never {
  throw new CanonicalGraphScopedAuthorSealError(
    code,
    message,
    cause === undefined ? {} : { cause },
  );
}
