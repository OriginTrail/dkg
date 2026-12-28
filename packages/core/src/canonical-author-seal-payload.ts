// SPDX-License-Identifier: Apache-2.0

import {
  sha256,
} from '@noble/hashes/sha2.js';
import {
  type AssertionSeal,
} from './assertion-seal.js';
import {
  canonicalizeJson,
  parseCanonicalJson,
  type CanonicalJsonValue,
  type StrictJsonParseOptions,
} from './canonical-json.js';
import {
  GRAPH_KA_CONTENT_SCOPE_VERSION,
  assertCanonicalDeterministicUalV1 as assertSharedCanonicalDeterministicUalV1,
  type CanonicalDeterministicUalV1,
} from './ka-content-scope.js';
import {
  assertCanonicalChainId,
  assertCanonicalDigest,
  assertCanonicalEvmAddress,
  parseCanonicalDecimalU64,
  parseCanonicalDecimalU256,
  type Digest32V1,
  type EvmAddressV1,
} from './sync-wire-scalars.js';
import {
  isPlainRecord,
  snapshotExactDataRecord,
} from './sync-wire-objects.js';
import {
  assertCanonicalIsoUtcMillisV1 as assertSharedCanonicalIsoUtcMillisV1,
  type CanonicalIsoUtcMillisV1,
} from './xsd-date-time.js';
import {
  type CanonicalGraphScopedAuthorSealV1,
  fail,
  bytesToLowerHex32,
  bytesToDigest,
  CanonicalGraphScopedAuthorSealError,
  type Hex32V1,
} from './canonical-author-seal-model.js';

export const CANONICAL_GRAPH_SCOPED_AUTHOR_SEAL_DIGEST_DOMAIN_V1 =
  'dkg-ka-author-seal-v1\n' as const;

export const MAX_CANONICAL_GRAPH_SCOPED_AUTHOR_SEAL_BYTES_V1 = 16 * 1024;

export const MAX_SEAL_TRIPLE_COUNT_V1 = 9_007_199_254_740_991n;

const UTF8 = new TextEncoder();

const SEAL_DIGEST_DOMAIN_BYTES = UTF8.encode(
  CANONICAL_GRAPH_SCOPED_AUTHOR_SEAL_DIGEST_DOMAIN_V1,
);

/**
 * Convert the normal publication seal into the exact RFC-64 wire payload.
 * Keeping this at the protocol boundary prevents catalog bridges from owning
 * a second, cast-heavy encoding of the signed graph-scoped seal.
 */
export function canonicalGraphScopedAuthorSealFromAssertionSealV1(
  seal: AssertionSeal,
): Readonly<CanonicalGraphScopedAuthorSealV1> {
  if (
    seal.contentScopeVersion !== GRAPH_KA_CONTENT_SCOPE_VERSION
    || seal.kaUal === undefined
    || seal.assertionVersion === undefined
    || seal.publicTripleCount === undefined
    || seal.privateTripleCount === undefined
    || seal.reservedKaId === undefined
    || seal.authorSchemeVersion !== 1
  ) {
    fail('canonical-seal-schema', 'conversion requires a complete graph-scoped v2 author seal');
  }
  const canonical: unknown = {
    assertionMerkleRoot: bytesToLowerHex32(seal.merkleRoot, 'assertionMerkleRoot'),
    authorAddress: seal.authorAddress.toLowerCase(),
    authorAttestationR: bytesToLowerHex32(seal.authorAttestationR, 'authorAttestationR'),
    authorAttestationVS: bytesToLowerHex32(seal.authorAttestationVS, 'authorAttestationVS'),
    authorSchemeVersion: '1',
    assertedAtChainId: seal.chainId.toString(),
    assertedAtKav10Address: seal.kav10Address.toLowerCase(),
    reservedKaId: seal.reservedKaId.toString(),
    assertionFinalizedAt: seal.finalizedAtIso,
    contentScopeVersion: '2',
    kaUal: seal.kaUal,
    assertionVersion: seal.assertionVersion,
    publicTripleCount: seal.publicTripleCount.toString(),
    privateTripleCount: seal.privateTripleCount.toString(),
    privateMerkleRoot: seal.privateMerkleRoot === undefined
      ? null
      : bytesToLowerHex32(seal.privateMerkleRoot, 'privateMerkleRoot'),
  };
  assertCanonicalGraphScopedAuthorSealV1(canonical);
  return Object.freeze(canonical);
}

/** Validate the closed 15-key subjectless and graphless author-seal payload. */
export function assertCanonicalGraphScopedAuthorSealV1(
  payload: unknown,
): asserts payload is CanonicalGraphScopedAuthorSealV1 {
  if (!isPlainRecord(payload)) {
    fail('canonical-seal-schema', 'canonical author seal must be a plain JSON object');
  }
  const sealedPayload = snapshotClosedKeys(payload, [
    'assertedAtChainId',
    'assertedAtKav10Address',
    'assertionFinalizedAt',
    'assertionMerkleRoot',
    'assertionVersion',
    'authorAddress',
    'authorAttestationR',
    'authorAttestationVS',
    'authorSchemeVersion',
    'contentScopeVersion',
    'kaUal',
    'privateMerkleRoot',
    'privateTripleCount',
    'publicTripleCount',
    'reservedKaId',
  ], 'canonical graph-scoped author seal');

  // Preserve the outer wire-envelope limit as the first failure for hostile
  // oversized scalar input. The snapshot above guarantees this scan cannot
  // invoke accessors or observe a field twice.
  rejectOversizedPayloadScalars(sealedPayload);

  assertSealScalar(() => assertCanonicalDigest(
    sealedPayload.assertionMerkleRoot,
    'assertionMerkleRoot',
  ));
  assertSealScalar(() => assertCanonicalEvmAddress(sealedPayload.authorAddress, 'authorAddress'));
  assertHex32V1(sealedPayload.authorAttestationR, 'authorAttestationR');
  assertHex32V1(sealedPayload.authorAttestationVS, 'authorAttestationVS');
  if (sealedPayload.authorSchemeVersion !== '1') {
    fail('canonical-seal-schema', 'authorSchemeVersion must be the exact string "1"');
  }
  assertSealScalar(() => assertCanonicalChainId(
    sealedPayload.assertedAtChainId,
    'assertedAtChainId',
  ));
  assertSealScalar(() => assertCanonicalEvmAddress(
    sealedPayload.assertedAtKav10Address,
    'assertedAtKav10Address',
  ));
  const reservedKaId = assertSealU256(sealedPayload.reservedKaId, 'reservedKaId');
  assertCanonicalIsoUtcMillisV1(sealedPayload.assertionFinalizedAt);
  if (sealedPayload.contentScopeVersion !== '2') {
    fail('canonical-seal-schema', 'contentScopeVersion must be the exact string "2"');
  }
  const ual = assertCanonicalSealDeterministicUalV1(sealedPayload.kaUal);
  const assertionVersion = assertSealU64(sealedPayload.assertionVersion, 'assertionVersion');
  if (assertionVersion < 1n) {
    fail('canonical-seal-scalar', 'assertionVersion must be in 1..2^64-1');
  }
  const publicCount = assertSealTripleCountV1(
    sealedPayload.publicTripleCount,
    'publicTripleCount',
  );
  const privateCount = assertSealTripleCountV1(
    sealedPayload.privateTripleCount,
    'privateTripleCount',
  );
  if (publicCount + privateCount < 1n) {
    fail('canonical-seal-count', 'publicTripleCount + privateTripleCount must be positive');
  }
  if (sealedPayload.privateMerkleRoot === null) {
    if (privateCount !== 0n) {
      fail(
        'canonical-seal-private-root',
        'positive privateTripleCount requires privateMerkleRoot',
      );
    }
  } else {
    assertSealScalar(() => assertCanonicalDigest(
      sealedPayload.privateMerkleRoot,
      'privateMerkleRoot',
    ));
    if (privateCount === 0n) {
      fail(
        'canonical-seal-private-root',
        'privateMerkleRoot requires positive privateTripleCount',
      );
    }
  }

  if (ual.agentAddress !== sealedPayload.authorAddress) {
    fail('canonical-seal-binding', 'kaUal author must equal authorAddress');
  }
  const packedKaId = (BigInt(ual.agentAddress) << 96n) | BigInt(ual.kaNumber);
  if (reservedKaId !== packedKaId) {
    fail('canonical-seal-binding', 'reservedKaId must equal the packed kaUal identity');
  }

  // The structural domain is intentionally capped even though the frozen field
  // widths currently keep every valid payload well below it.
  canonicalizePayloadAfterValidation(
    sealedPayload as unknown as CanonicalGraphScopedAuthorSealV1,
  );
}

export function canonicalizeCanonicalGraphScopedAuthorSealV1(
  payload: CanonicalGraphScopedAuthorSealV1,
): string {
  assertCanonicalGraphScopedAuthorSealV1(payload);
  return canonicalizePayloadAfterValidation(payload);
}

export function canonicalizeCanonicalGraphScopedAuthorSealBytesV1(
  payload: CanonicalGraphScopedAuthorSealV1,
): Uint8Array {
  return UTF8.encode(canonicalizeCanonicalGraphScopedAuthorSealV1(payload));
}

export function parseCanonicalGraphScopedAuthorSealV1(
  input: string | Uint8Array,
  options: StrictJsonParseOptions = {},
): CanonicalGraphScopedAuthorSealV1 {
  rejectOversizedInput(input);
  let parsed: CanonicalJsonValue;
  try {
    parsed = parseCanonicalJson(input, {
      ...options,
      maxBytes: Math.min(
        options.maxBytes ?? MAX_CANONICAL_GRAPH_SCOPED_AUTHOR_SEAL_BYTES_V1,
        MAX_CANONICAL_GRAPH_SCOPED_AUTHOR_SEAL_BYTES_V1,
      ),
      maxDepth: Math.min(options.maxDepth ?? 1, 1),
    });
  } catch (cause) {
    fail('canonical-seal-schema', 'author-seal bytes are not strict canonical JCS', cause);
  }
  assertCanonicalGraphScopedAuthorSealV1(parsed);
  return parsed;
}

export function computeCanonicalGraphScopedAuthorSealDigestV1(
  payload: CanonicalGraphScopedAuthorSealV1,
): Digest32V1 {
  const bytes = canonicalizeCanonicalGraphScopedAuthorSealBytesV1(payload);
  const hasher = sha256.create();
  hasher.update(SEAL_DIGEST_DOMAIN_BYTES);
  hasher.update(bytes);
  return bytesToDigest(hasher.digest());
}

function canonicalizePayloadAfterValidation(payload: CanonicalGraphScopedAuthorSealV1): string {
  try {
    return canonicalizeJson(payload as unknown as CanonicalJsonValue, {
      maxBytes: MAX_CANONICAL_GRAPH_SCOPED_AUTHOR_SEAL_BYTES_V1,
      maxDepth: 1,
    });
  } catch (cause) {
    fail('canonical-seal-too-large', 'canonical author-seal payload exceeds its v1 bounds', cause);
  }
}

function assertCanonicalIsoUtcMillisV1(
  value: unknown,
): asserts value is CanonicalIsoUtcMillisV1 {
  try {
    assertSharedCanonicalIsoUtcMillisV1(value);
  } catch (cause) {
    fail(
      'canonical-seal-timestamp',
      'assertionFinalizedAt must use exact YYYY-MM-DDTHH:mm:ss.sssZ form',
      cause,
    );
  }
}

function assertCanonicalSealDeterministicUalV1(value: unknown): {
  ual: CanonicalDeterministicUalV1;
  agentAddress: EvmAddressV1;
  kaNumber: string;
} {
  try {
    const parsed = assertSharedCanonicalDeterministicUalV1(value);
    return {
      ual: parsed.ual,
      agentAddress: parsed.agentAddress,
      kaNumber: parsed.kaNumber,
    };
  } catch (cause) {
    if (cause instanceof CanonicalGraphScopedAuthorSealError) throw cause;
    fail('canonical-seal-ual', 'kaUal is not a canonical deterministic v10 UAL', cause);
  }
}

function assertSealTripleCountV1(value: unknown, label: string): bigint {
  const count = assertSealU64(value, label);
  if (count > MAX_SEAL_TRIPLE_COUNT_V1) {
    fail('canonical-seal-count', `${label} exceeds 2^53-1`);
  }
  return count;
}

function assertHex32V1(value: unknown, label: string): asserts value is Hex32V1 {
  assertSealScalar(() => assertCanonicalDigest(value, label));
}

function assertSealU64(value: unknown, label: string): bigint {
  try {
    return parseCanonicalDecimalU64(value, label);
  } catch (cause) {
    fail('canonical-seal-scalar', `${label} is not a canonical DecimalU64V1`, cause);
  }
}

function assertSealU256(value: unknown, label: string): bigint {
  try {
    return parseCanonicalDecimalU256(value, label);
  } catch (cause) {
    fail('canonical-seal-scalar', `${label} is not a canonical DecimalU256V1`, cause);
  }
}

function assertSealScalar(operation: () => void): void {
  try {
    operation();
  } catch (cause) {
    fail('canonical-seal-scalar', 'author-seal scalar is not canonical', cause);
  }
}

function snapshotClosedKeys<const Keys extends readonly string[]>(
  record: Record<string, unknown>,
  keys: Keys,
  label: string,
): Readonly<Record<Keys[number], unknown>> {
  try {
    return snapshotExactDataRecord(record, keys, label);
  } catch (cause) {
    fail('canonical-seal-schema', `${label} has an invalid field set`, cause);
  }
}

function rejectOversizedPayloadScalars(record: Readonly<Record<string, unknown>>): void {
  let scalarBytes = 0;
  for (const value of Object.values(record)) {
    if (typeof value !== 'string') continue;
    scalarBytes += UTF8.encode(value).byteLength;
    if (scalarBytes > MAX_CANONICAL_GRAPH_SCOPED_AUTHOR_SEAL_BYTES_V1) {
      fail('canonical-seal-too-large', 'canonical author-seal payload exceeds its v1 bounds');
    }
  }
}

function rejectOversizedInput(input: string | Uint8Array): void {
  if (typeof input !== 'string') {
    if (input.byteLength > MAX_CANONICAL_GRAPH_SCOPED_AUTHOR_SEAL_BYTES_V1) {
      fail('canonical-seal-too-large', 'canonical author-seal input exceeds 16384 bytes');
    }
    return;
  }
  if (
    input.length > MAX_CANONICAL_GRAPH_SCOPED_AUTHOR_SEAL_BYTES_V1
    || UTF8.encode(input).byteLength > MAX_CANONICAL_GRAPH_SCOPED_AUTHOR_SEAL_BYTES_V1
  ) {
    fail('canonical-seal-too-large', 'canonical author-seal input exceeds 16384 bytes');
  }
}
