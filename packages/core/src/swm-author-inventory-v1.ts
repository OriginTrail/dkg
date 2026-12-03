import { sha256 } from '@noble/hashes/sha2.js';

import {
  assertAssertionCoordinateV1,
  type AssertionCoordinateV1,
} from './author-catalog-codec.js';
import {
  AUTHOR_LANE_SCOPE_KEYS_V1,
  assertAuthorLaneScopeV1,
  snapshotAuthorLaneScopeV1,
  type AuthorLaneScopeV1,
} from './author-lane-scope-v1.js';
import {
  MAX_SEAL_TRIPLE_COUNT_V1,
} from './canonical-graph-scoped-author-seal.js';
import {
  assertCanonicalJsonValue,
  canonicalizeJson,
  parseCanonicalJson,
  type CanonicalJsonValue,
  type StrictJsonParseOptions,
} from './canonical-json.js';
import {
  assertCanonicalDeterministicUalV1,
  type CanonicalDeterministicUalV1,
} from './ka-content-scope.js';
import {
  assertUnsignedControlEnvelope,
  assertSignedControlEnvelope,
  canonicalizeUnsignedControlEnvelopeBytes,
  canonicalizeSignedControlEnvelopeBytes,
  computeControlObjectDigestHex,
  parseCanonicalSignedControlEnvelope,
  type SignedControlEnvelopeV1,
  type UnsignedControlEnvelopeV1,
} from './sync-control-object.js';
import {
  assertCanonicalDigest,
  assertCanonicalTimestampMs,
  parseCanonicalDecimalU64,
  type CountV1,
  type DecimalU64V1,
  type Digest32V1,
  type TimestampMsV1,
} from './sync-wire-scalars.js';
import {
  assertExactKeys, isPlainRecord, snapshotDenseDataArray, snapshotExactDataRecord,
} from './sync-wire-objects.js';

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

const ROW_KEYS = [
  'assertionCoordinate',
  'assertionVersion',
  'kaUal',
  'shareOperationId',
  'projectionDigest',
  'publicTripleCount',
  'privateTripleCount',
  'sealDigest',
  'sharedAt',
  'expiresAt',
] as const;
const ownedRows = new WeakSet<object>();
const ownedRowSets = new WeakSet<object>();
// Cache only derived data for owned scalar records, never database results.
let rowEncodingCache = new WeakMap<SwmAuthorInventoryRowV1, {
  text: string; bytes: number; identity: ReturnType<typeof assertCanonicalDeterministicUalV1>;
}>();

function isOwnedRow(value: unknown): value is SwmAuthorInventoryRowV1 {
  return typeof value === 'object' && value !== null && ownedRows.has(value);
}

function isOwnedRowSet(value: unknown): value is readonly SwmAuthorInventoryRowV1[] {
  return typeof value === 'object' && value !== null && ownedRowSets.has(value);
}

const UTF8 = new TextEncoder();
const UTF8_FATAL = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const SCOPE_DOMAIN_BYTES = UTF8.encode(SWM_AUTHOR_INVENTORY_SCOPE_DIGEST_DOMAIN_V1);
const ROWS_DOMAIN_BYTES = UTF8.encode(SWM_AUTHOR_INVENTORY_ROWS_DIGEST_DOMAIN_V1);
const SWM_AUTHOR_INVENTORY_SCOPE_KEYS = AUTHOR_LANE_SCOPE_KEYS_V1;
const SWM_AUTHOR_INVENTORY_HEAD_ONLY_KEYS = Object.freeze([
  'version',
  'previousHeadDigest',
  'totalRows',
  'rowsDigest',
  'issuedAt',
] as const);
const SWM_AUTHOR_INVENTORY_HEAD_KEYS = Object.freeze([
  ...SWM_AUTHOR_INVENTORY_SCOPE_KEYS,
  ...SWM_AUTHOR_INVENTORY_HEAD_ONLY_KEYS,
] as const);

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

// A signed head may validate and digest the same parsed row set several times.
// Keep the derived bytes private: callers still receive an independent buffer.
const MAX_CACHED_ROWS_BYTES_V1 = 2 * MAX_SWM_AUTHOR_INVENTORY_ROWS_BYTES_V1;
let immutableRowsBytesV1 = new WeakMap<readonly SwmAuthorInventoryRowV1[], Uint8Array>();
let allocatedRowsBytesV1 = 0;
let immutableRowsDigestsV1 = new WeakMap<readonly SwmAuthorInventoryRowV1[], Digest32V1>();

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

export function assertSwmAuthorInventoryScopeV1(
  value: unknown,
): asserts value is SwmAuthorInventoryScopeV1 {
  if (!isPlainRecord(value)) fail('swm-inventory-schema', 'scope must be a plain object');
  assertExactKeysAdapted(value, SWM_AUTHOR_INVENTORY_SCOPE_KEYS, 'scope');
  adaptScalars(() => assertAuthorLaneScopeV1(value));
}

export function canonicalizeSwmAuthorInventoryScopeV1(
  scope: SwmAuthorInventoryScopeV1,
): string {
  assertSwmAuthorInventoryScopeV1(scope);
  return canonicalizeJson(scope as unknown as CanonicalJsonValue, {
    maxBytes: MAX_SWM_AUTHOR_INVENTORY_HEAD_BYTES_V1,
    maxDepth: 1,
  });
}

export function computeSwmAuthorInventoryScopeDigestV1(
  scope: SwmAuthorInventoryScopeV1,
): Digest32V1 {
  return digestWithDomain(
    SCOPE_DOMAIN_BYTES,
    UTF8.encode(canonicalizeSwmAuthorInventoryScopeV1(scope)),
  );
}

export function assertSwmAuthorInventoryRowV1(
  value: unknown,
): asserts value is SwmAuthorInventoryRowV1 {
  if (isOwnedRow(value)) return;
  if (!isPlainRecord(value)) fail('swm-inventory-schema', 'row must be a plain object');
  assertExactKeysAdapted(value, ROW_KEYS, 'row');
  adaptScalars(() => {
    assertAssertionCoordinateV1(value.assertionCoordinate);
    const assertionVersion = parseCanonicalDecimalU64(value.assertionVersion, 'assertionVersion');
    if (assertionVersion < 1n) throw new Error('assertionVersion must be positive');
    assertCanonicalDeterministicUalV1(value.kaUal);
    assertSwmAuthorInventoryShareOperationIdV1(value.shareOperationId);
    assertCanonicalDigest(value.projectionDigest, 'projectionDigest');
    const publicTripleCount = parseCanonicalDecimalU64(
      value.publicTripleCount,
    'publicTripleCount',
    );
    const privateTripleCount = parseCanonicalDecimalU64(
      value.privateTripleCount,
    'privateTripleCount',
    );
    if (
      publicTripleCount > MAX_SEAL_TRIPLE_COUNT_V1
      || privateTripleCount > MAX_SEAL_TRIPLE_COUNT_V1
    ) {
      throw new Error('triple counts must fit the canonical author seal bounds');
    }
    if (publicTripleCount + privateTripleCount === 0n) {
      throw new Error('inventory row must commit at least one triple');
    }
    assertCanonicalDigest(value.sealDigest, 'sealDigest');
    assertCanonicalTimestampMs(value.sharedAt, 'sharedAt');
    if (value.expiresAt !== null) {
      assertCanonicalTimestampMs(value.expiresAt, 'expiresAt');
      if (BigInt(value.expiresAt) <= BigInt(value.sharedAt)) {
        throw new Error('expiresAt must be later than sharedAt');
      }
    }
  });
}

export function assertSwmAuthorInventoryShareOperationIdV1(
  value: unknown,
): asserts value is SwmAuthorInventoryShareOperationIdV1 {
  assertBoundedIdentifier(value, 'shareOperationId');
}

export function compareSwmAuthorInventoryRowsV1(
  left: SwmAuthorInventoryRowV1,
  right: SwmAuthorInventoryRowV1,
): number {
  const leftIdentity = rowIdentity(left);
  const rightIdentity = rowIdentity(right);
  if (leftIdentity.chainId !== rightIdentity.chainId) {
    return leftIdentity.chainId < rightIdentity.chainId ? -1 : 1;
  }
  if (leftIdentity.agentAddress !== rightIdentity.agentAddress) {
    return leftIdentity.agentAddress < rightIdentity.agentAddress ? -1 : 1;
  }
  const leftNumber = BigInt(leftIdentity.kaNumber);
  const rightNumber = BigInt(rightIdentity.kaNumber);
  return leftNumber < rightNumber ? -1 : leftNumber > rightNumber ? 1 : 0;
}

export function canonicalizeSwmAuthorInventoryRowsBytesV1(
  rows: readonly SwmAuthorInventoryRowV1[],
): Uint8Array {
  // Only fresh immutable row sets constructed by this module enter the cache.
  const cached = immutableRowsBytesV1.get(rows);
  if (cached !== undefined) return cached.slice();
  assertSwmAuthorInventoryRowsV1(rows);
  try {
    if (ownedRowSets.has(rows)) {
      const bytes = composeOwnedRowsBytes(rows);
      rememberRowsBytes(rows, bytes);
      return bytes.slice();
    }
    return UTF8.encode(canonicalizeJson(rows as unknown as CanonicalJsonValue, {
      maxBytes: MAX_SWM_AUTHOR_INVENTORY_ROWS_BYTES_V1,
      maxDepth: 2,
    }));
  } catch (cause) {
    fail('swm-inventory-too-large', 'row set exceeds the canonical v1 byte limit', cause);
  }
}

/** Complete singleton wire validation without allocating canonical output bytes. */
export function assertEncodableSwmAuthorInventoryRowV1(
  value: unknown,
): asserts value is SwmAuthorInventoryRowV1 {
  const rows = [value];
  assertSwmAuthorInventoryRowsV1(rows);
  try {
    assertCanonicalJsonValue(rows as unknown as CanonicalJsonValue, {
      maxBytes: MAX_SWM_AUTHOR_INVENTORY_ROWS_BYTES_V1,
      maxDepth: 2,
    });
  } catch (cause) {
    fail('swm-inventory-too-large', 'row set exceeds the canonical v1 byte limit', cause);
  }
}

/** Copy caller data once; only codec-owned scalar records can be reused. */
export function snapshotSwmAuthorInventoryRowV1(
  input: unknown,
): SwmAuthorInventoryRowV1 {
  if (isOwnedRow(input)) return input;
  const row = snapshotExactDataRecord(
    input, ROW_KEYS, 'SWM inventory row',
  );
  assertSwmAuthorInventoryRowV1(row);
  // Preserve the singleton wire codec's rejection contract as well as its bytes.
  try {
    ownedRowEncoding(row);
  } catch (cause) {
    fail('swm-inventory-too-large', 'row set exceeds the canonical v1 byte limit', cause);
  }
  ownedRows.add(row);
  return row;
}

function rowIdentity(row: SwmAuthorInventoryRowV1) {
  return rowEncodingCache.get(row)?.identity ?? assertCanonicalDeterministicUalV1(row.kaUal);
}

function ownedRowEncoding(row: SwmAuthorInventoryRowV1) {
  const cached = rowEncodingCache.get(row);
  if (cached) return cached;
  const text = canonicalizeJson([row] as unknown as CanonicalJsonValue, {
    maxBytes: MAX_SWM_AUTHOR_INVENTORY_ROWS_BYTES_V1, maxDepth: 2,
  }).slice(1, -1);
  const bytes = UTF8.encode(text).byteLength;
  const encoded = { text, bytes, identity: assertCanonicalDeterministicUalV1(row.kaUal) };
  reserveRowsCacheBytes(bytes);
  rowEncodingCache.set(row, encoded);
  return encoded;
}

/** Validate an exact set without serializing it into the wire parser again. */
export function snapshotSwmAuthorInventoryRowsV1(
  input: unknown,
): readonly SwmAuthorInventoryRowV1[] {
  if (isOwnedRowSet(input)) return input;
  const rows = ownValidatedInventoryRows(input);
  let bytes: Uint8Array;
  try {
    bytes = composeOwnedRowsBytes(rows);
  } catch (cause) {
    fail('swm-inventory-too-large', 'row set exceeds the canonical v1 byte limit', cause);
  }
  // Ownership records validation, independently of optional cached derivations.
  ownedRowSets.add(rows);
  rememberRowsBytes(rows, bytes);
  return rows;
}

function ownValidatedInventoryRows(input: unknown): readonly SwmAuthorInventoryRowV1[] {
  if (!Array.isArray(input) || input.length > MAX_SWM_AUTHOR_INVENTORY_ROWS_V1) {
    fail('swm-inventory-too-large', 'row set exceeds the v1 row limit');
  }
  const rows = Object.freeze(snapshotDenseDataArray(input, 'SWM inventory rows')
    .map((row) => snapshotSwmAuthorInventoryRowV1(row)));
  assertSwmAuthorInventoryRowsV1(rows);
  return rows;
}

interface LocalRowsCommitment {
  readonly objectType: LocalInventoryObjectType;
  readonly digest: Digest32V1;
}

const localCommitments = new WeakMap<readonly SwmAuthorInventoryRowV1[], LocalRowsCommitment>();

/** Authenticate the same canonical bytes as v1, with bounded serialization buffers. */
function hashLocalInventoryRows(rows: readonly SwmAuthorInventoryRowV1[]): LocalRowsCommitment {
  const hasher = sha256.create();
  hasher.update(ROWS_DOMAIN_BYTES);
  let batch = '[';
  let size = 2; // brackets
  let batchBytes = 1;
  for (const [index, row] of rows.entries()) {
    const encoded = ownedRowEncoding(row);
    const extra = encoded.bytes + (index === 0 ? 0 : 1);
    size += extra;
    if (size > MAX_LOCAL_SWM_AUTHOR_INVENTORY_BYTES) {
      fail('swm-inventory-too-large', 'local inventory exceeds the canonical byte limit');
    }
    if (batchBytes + extra > 64 * 1024) {
      hasher.update(UTF8.encode(batch));
      batch = '';
      batchBytes = 0;
    }
    batch += (index === 0 ? '' : ',') + encoded.text;
    batchBytes += extra;
  }
  hasher.update(UTF8.encode(batch + ']'));
  return Object.freeze({
    objectType: size <= MAX_SWM_AUTHOR_INVENTORY_ROWS_BYTES_V1
      ? SWM_AUTHOR_INVENTORY_HEAD_OBJECT_TYPE_V1 : LOCAL_SWM_AUTHOR_INVENTORY_HEAD_OBJECT_TYPE_V2,
    digest: toDigest(hasher.digest()),
  });
}

/** Local writers, verifiers and SQL readers share this exact ownership boundary. */
export function snapshotLocalSwmInventoryRows(input: unknown): readonly SwmAuthorInventoryRowV1[] {
  if (Array.isArray(input) && localCommitments.has(input)) return input;
  const rows = isOwnedRowSet(input) ? input : ownValidatedInventoryRows(input);
  const commitment = hashLocalInventoryRows(rows);
  localCommitments.set(rows, commitment);
  // Only wire-sized snapshots may acquire the v1 codec's ownership marker.
  if (commitment.objectType === SWM_AUTHOR_INVENTORY_HEAD_OBJECT_TYPE_V1) ownedRowSets.add(rows);
  return rows;
}

export function localSwmInventoryCommitment(rows: readonly SwmAuthorInventoryRowV1[]): LocalRowsCommitment {
  return localCommitments.get(snapshotLocalSwmInventoryRows(rows))!;
}

/** Only called after full set validation on codec-owned immutable rows. */
function composeOwnedRowsBytes(rows: readonly SwmAuthorInventoryRowV1[]): Uint8Array {
  const parts: string[] = [];
  let bytes = 2;
  for (const row of rows) {
    const encoded = ownedRowEncoding(row);
    bytes += encoded.bytes + (parts.length ? 1 : 0);
    if (bytes > MAX_SWM_AUTHOR_INVENTORY_ROWS_BYTES_V1) throw new Error('row bytes exceed limit');
    parts.push(encoded.text);
  }
  return UTF8.encode(`[${parts.join(',')}]`);
}

/** Detach caller-owned input at a wire boundary. Codec-owned immutable rows already meet this contract. */
export function detachSwmAuthorInventoryRowsV1(
  rows: readonly SwmAuthorInventoryRowV1[],
): readonly SwmAuthorInventoryRowV1[] {
  if (isOwnedRowSet(rows)) return rows;
  return parseCanonicalSwmAuthorInventoryRowsV1(canonicalizeSwmAuthorInventoryRowsBytesV1(rows));
}

export function parseCanonicalSwmAuthorInventoryRowsV1(
  input: string | Uint8Array,
  options: StrictJsonParseOptions = {},
): readonly SwmAuthorInventoryRowV1[] {
  let parsed: CanonicalJsonValue;
  let text: string;
  try {
    // Decode binary input once into immutable text. Never cache the caller's
    // buffer or read it again after validation, including Buffer slice views.
    if (typeof input !== 'string' && input.byteLength > Math.min(
      options.maxBytes ?? MAX_SWM_AUTHOR_INVENTORY_ROWS_BYTES_V1,
      MAX_SWM_AUTHOR_INVENTORY_ROWS_BYTES_V1,
    )) throw new Error('row set exceeds the canonical v1 byte limit');
    text = typeof input === 'string' ? input : UTF8_FATAL.decode(input);
    parsed = parseCanonicalJson(text, {
      ...options,
      maxBytes: Math.min(
        options.maxBytes ?? MAX_SWM_AUTHOR_INVENTORY_ROWS_BYTES_V1,
        MAX_SWM_AUTHOR_INVENTORY_ROWS_BYTES_V1,
      ),
      maxDepth: Math.min(options.maxDepth ?? 2, 2),
    });
  } catch (cause) {
    fail('swm-inventory-schema', 'rows are not strict canonical JSON', cause);
  }
  assertSwmAuthorInventoryRowsV1(parsed);
  const rows = Object.freeze(parsed.map((row) => Object.freeze({ ...row })));
  rows.forEach((row) => ownedRows.add(row));
  ownedRowSets.add(rows);
  rememberRowsBytes(rows, UTF8.encode(text));
  return rows;
}

function rememberRowsBytes(rows: readonly SwmAuthorInventoryRowV1[], bytes: Uint8Array): void {
  reserveRowsCacheBytes(bytes.byteLength);
  immutableRowsBytesV1.set(rows, bytes);
}

function reserveRowsCacheBytes(bytes: number): void {
  // One conservative allocation budget covers row strings and full-set bytes.
  // Weak keys do not retain dead snapshots; reset all derived data at the bound.
  if (allocatedRowsBytesV1 + bytes > MAX_CACHED_ROWS_BYTES_V1) {
    immutableRowsBytesV1 = new WeakMap();
    immutableRowsDigestsV1 = new WeakMap();
    rowEncodingCache = new WeakMap();
    allocatedRowsBytesV1 = 0;
  }
  allocatedRowsBytesV1 += bytes;
}

export function computeSwmAuthorInventoryRowsDigestV1(
  rows: readonly SwmAuthorInventoryRowV1[],
): Digest32V1 {
  const cached = immutableRowsDigestsV1.get(rows);
  if (cached) return cached;
  const digest = digestWithDomain(ROWS_DOMAIN_BYTES, canonicalizeSwmAuthorInventoryRowsBytesV1(rows));
  if (immutableRowsBytesV1.has(rows)) immutableRowsDigestsV1.set(rows, digest);
  return digest;
}

export function assertSwmAuthorInventoryHeadV1(
  value: unknown,
): asserts value is SwmAuthorInventoryHeadV1 {
  if (!isPlainRecord(value)) fail('swm-inventory-schema', 'head must be a plain object');
  assertExactKeysAdapted(value, SWM_AUTHOR_INVENTORY_HEAD_KEYS, 'head');
  const scope = scopeCandidateFromHead(value);
  assertSwmAuthorInventoryScopeV1(scope);
  adaptScalars(() => {
    const version = parseCanonicalDecimalU64(value.version, 'version');
    if (value.previousHeadDigest !== null) {
      assertCanonicalDigest(value.previousHeadDigest, 'previousHeadDigest');
    }
    if ((version === 0n) !== (value.previousHeadDigest === null)) {
      throw new Error('only version 0 may have a null previousHeadDigest');
    }
    const totalRows = parseCanonicalDecimalU64(value.totalRows, 'totalRows');
    if (totalRows > BigInt(MAX_SWM_AUTHOR_INVENTORY_ROWS_V1)) {
      throw new Error(`totalRows must not exceed ${MAX_SWM_AUTHOR_INVENTORY_ROWS_V1}`);
    }
    assertCanonicalDigest(value.rowsDigest, 'rowsDigest');
    assertCanonicalTimestampMs(value.issuedAt, 'issuedAt');
  });
  try {
    canonicalizeJson(value as unknown as CanonicalJsonValue, {
      maxBytes: MAX_SWM_AUTHOR_INVENTORY_HEAD_BYTES_V1,
      maxDepth: 1,
    });
  } catch (cause) {
    fail('swm-inventory-too-large', 'head exceeds the canonical v1 byte limit', cause);
  }
}

export function deriveSwmAuthorInventoryScopeFromHeadV1(
  head: SwmAuthorInventoryHeadV1,
): SwmAuthorInventoryScopeV1 {
  assertSwmAuthorInventoryHeadV1(head);
  return snapshotAuthorLaneScopeV1(head);
}

export function assertUnsignedSwmAuthorInventoryHeadEnvelopeV1(
  value: unknown,
): asserts value is UnsignedSwmAuthorInventoryHeadEnvelopeV1 {
  assertUnsignedInventoryHead(value, false);
}

function assertUnsignedInventoryHead(value: unknown, allowLocal: boolean): asserts value is UnsignedLocalSwmInventoryHead {
  try {
    assertUnsignedControlEnvelope(value as UnsignedControlEnvelopeV1);
  } catch (cause) {
    fail('swm-inventory-schema', 'head envelope is not an unsigned control object', cause);
  }
  const envelope = value as UnsignedControlEnvelopeV1;
  assertSwmAuthorInventoryEnvelopeBinding(envelope, allowLocal);
  try {
    const bytes = canonicalizeUnsignedControlEnvelopeBytes(envelope);
    if (bytes.length > MAX_SWM_AUTHOR_INVENTORY_HEAD_BYTES_V1) {
      fail('swm-inventory-too-large', 'unsigned head exceeds the v1 byte limit');
    }
  } catch (cause) {
    if (cause instanceof SwmAuthorInventoryCodecErrorV1) throw cause;
    fail('swm-inventory-too-large', 'unsigned head exceeds control-object bounds', cause);
  }
}

export function canonicalizeUnsignedSwmAuthorInventoryHeadEnvelopeBytesV1(
  envelope: UnsignedSwmAuthorInventoryHeadEnvelopeV1,
): Uint8Array {
  assertUnsignedSwmAuthorInventoryHeadEnvelopeV1(envelope);
  return canonicalizeUnsignedControlEnvelopeBytes(envelope);
}

export function computeSwmAuthorInventoryHeadObjectDigestV1(
  envelope: UnsignedSwmAuthorInventoryHeadEnvelopeV1,
): Digest32V1 {
  assertUnsignedSwmAuthorInventoryHeadEnvelopeV1(envelope);
  const digest = computeControlObjectDigestHex(envelope);
  assertCanonicalDigest(digest, 'SWM author inventory head objectDigest');
  return digest;
}

export function assertSignedSwmAuthorInventoryHeadEnvelopeV1(
  value: unknown,
): asserts value is SignedSwmAuthorInventoryHeadEnvelopeV1 {
  assertSignedInventoryHead(value, false);
}

function assertSignedInventoryHead(value: unknown, allowLocal: boolean): asserts value is SignedLocalSwmInventoryHead {
  try {
    assertSignedControlEnvelope(value as SignedControlEnvelopeV1);
  } catch (cause) {
    fail('swm-inventory-schema', 'head envelope is not a signed control object', cause);
  }
  const envelope = value as SignedControlEnvelopeV1;
  assertSwmAuthorInventoryEnvelopeBinding(envelope, allowLocal);
  try {
    const bytes = canonicalizeSignedControlEnvelopeBytes(envelope);
    if (bytes.length > MAX_SWM_AUTHOR_INVENTORY_HEAD_BYTES_V1) {
      fail('swm-inventory-too-large', 'signed head exceeds the v1 byte limit');
    }
  } catch (cause) {
    if (cause instanceof SwmAuthorInventoryCodecErrorV1) throw cause;
    fail('swm-inventory-too-large', 'signed head exceeds control-object bounds', cause);
  }
}

export function canonicalizeSignedSwmAuthorInventoryHeadEnvelopeBytesV1(
  envelope: SignedSwmAuthorInventoryHeadEnvelopeV1,
): Uint8Array {
  assertSignedSwmAuthorInventoryHeadEnvelopeV1(envelope);
  return encodeBoundedInventoryHead(envelope);
}

function encodeBoundedInventoryHead(envelope: SignedLocalSwmInventoryHead): Uint8Array {
  const bytes = canonicalizeSignedControlEnvelopeBytes(envelope);
  if (bytes.length > MAX_SWM_AUTHOR_INVENTORY_HEAD_BYTES_V1) {
    fail('swm-inventory-too-large', 'signed head exceeds the v1 byte limit');
  }
  return bytes;
}

export function parseCanonicalSignedSwmAuthorInventoryHeadEnvelopeV1(
  input: string | Uint8Array,
): SignedSwmAuthorInventoryHeadEnvelopeV1 {
  let parsed: SignedControlEnvelopeV1;
  try {
    parsed = parseCanonicalSignedControlEnvelope(input, {
      maxBytes: MAX_SWM_AUTHOR_INVENTORY_HEAD_BYTES_V1,
      maxDepth: 3,
    });
  } catch (cause) {
    fail('swm-inventory-schema', 'signed head is not strict canonical JSON', cause);
  }
  assertSignedSwmAuthorInventoryHeadEnvelopeV1(parsed);
  return parsed;
}

export function computeLocalSwmInventoryHeadDigest(envelope: UnsignedLocalSwmInventoryHead): Digest32V1 {
  assertUnsignedInventoryHead(envelope, true);
  return computeControlObjectDigestHex(envelope) as Digest32V1;
}

export function encodeSignedLocalSwmInventoryHead(envelope: unknown): Uint8Array {
  assertSignedInventoryHead(envelope, true);
  return encodeBoundedInventoryHead(envelope);
}

export function parseSignedLocalSwmInventoryHead(input: string | Uint8Array): SignedLocalSwmInventoryHead {
  const envelope = parseCanonicalSignedControlEnvelope(input, {
    maxBytes: MAX_SWM_AUTHOR_INVENTORY_HEAD_BYTES_V1, maxDepth: 3,
  });
  assertSignedInventoryHead(envelope, true);
  return envelope;
}

export function assertLocalSwmInventoryBinding(snapshot: LocalSwmInventorySnapshot): void {
  assertSignedInventoryHead(snapshot.head, true);
  const rows = snapshotLocalSwmInventoryRows(snapshot.rows);
  const commitment = localSwmInventoryCommitment(rows);
  if (snapshot.head.objectType !== commitment.objectType) {
    fail('swm-inventory-binding', 'head object type differs from the row storage format');
  }
  assertInventoryRowBindings({ head: snapshot.head, rows }, commitment.digest);
}

export function assertSwmAuthorInventorySnapshotBindingV1(
  snapshot: SwmAuthorInventorySnapshotV1,
): void {
  assertSignedSwmAuthorInventoryHeadEnvelopeV1(snapshot.head);
  assertSwmAuthorInventoryRowsV1(snapshot.rows);
  assertInventoryRowBindings(snapshot, computeSwmAuthorInventoryRowsDigestV1(snapshot.rows));
}

function assertInventoryRowBindings(snapshot: LocalSwmInventorySnapshot, expectedRowsDigest: Digest32V1): void {
  const expectedCount = BigInt(snapshot.rows.length);
  if (BigInt(snapshot.head.payload.totalRows) !== expectedCount) {
    fail('swm-inventory-binding', 'head totalRows does not equal the exact row set');
  }
  if (snapshot.head.payload.rowsDigest !== expectedRowsDigest) {
    fail('swm-inventory-binding', 'head rowsDigest does not commit to the exact row set');
  }
  for (const row of snapshot.rows) {
    const parsedUal = rowIdentity(row);
    if (parsedUal.chainId !== snapshot.head.payload.networkId) {
      fail('swm-inventory-binding', 'row kaUal network does not equal the scoped networkId');
    }
    if (parsedUal.agentAddress !== snapshot.head.payload.authorAddress) {
      fail('swm-inventory-binding', 'row kaUal author does not equal the scoped authorAddress');
    }
    if (BigInt(row.sharedAt) > BigInt(snapshot.head.payload.issuedAt)) {
      fail('swm-inventory-binding', 'row sharedAt must not be later than head issuedAt');
    }
    if (
      row.expiresAt !== null
      && BigInt(row.expiresAt) <= BigInt(snapshot.head.payload.issuedAt)
    ) {
      fail('swm-inventory-binding', 'row expiresAt must be later than head issuedAt');
    }
  }
}

function assertSwmAuthorInventoryRowsV1(
  value: unknown,
): asserts value is SwmAuthorInventoryRowV1[] {
  if (isOwnedRowSet(value)) return;
  if (!Array.isArray(value)) fail('swm-inventory-schema', 'rows must be an array');
  if (value.length > MAX_SWM_AUTHOR_INVENTORY_ROWS_V1) {
    fail('swm-inventory-too-large', 'row set exceeds the v1 row limit');
  }
  let previous: SwmAuthorInventoryRowV1 | undefined;
  const coordinates = new Set<string>();
  const operations = new Set<string>();
  for (let index = 0; index < value.length; index += 1) {
    const row = value[index];
    assertSwmAuthorInventoryRowV1(row);
    if (previous && compareSwmAuthorInventoryRowsV1(previous, row) >= 0) {
      fail(
        previous.kaUal === row.kaUal ? 'swm-inventory-duplicate' : 'swm-inventory-order',
        `rows must be strictly ordered by canonical kaUal at index ${index}`,
      );
    }
    if (coordinates.has(row.assertionCoordinate)) {
      fail('swm-inventory-duplicate', 'assertionCoordinate must be unique within a row set');
    }
    if (operations.has(row.shareOperationId)) {
      fail('swm-inventory-duplicate', 'shareOperationId must be unique within a row set');
    }
    coordinates.add(row.assertionCoordinate);
    operations.add(row.shareOperationId);
    previous = row;
  }
}

function assertBoundedIdentifier(value: unknown, label: string): void {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${label} must be a nonempty NFC string`);
  }
  // One UTF-16 code unit always encodes to at least one UTF-8 byte. Reject an
  // oversized hostile scalar before normalization performs proportional work.
  if (value.length > MAX_SWM_AUTHOR_INVENTORY_SHARE_OPERATION_ID_BYTES_V1) {
    throw new Error(`${label} exceeds its v1 byte limit`);
  }
  if (value.normalize('NFC') !== value) {
    throw new Error(`${label} must be a nonempty NFC string`);
  }
  const bytes = UTF8.encode(value);
  if (bytes.length > MAX_SWM_AUTHOR_INVENTORY_SHARE_OPERATION_ID_BYTES_V1) {
    throw new Error(`${label} exceeds its v1 byte limit`);
  }
  for (const codePoint of value) {
    const point = codePoint.codePointAt(0)!;
    if (point <= 0x1f || (point >= 0x7f && point <= 0x9f)) {
      throw new Error(`${label} contains a forbidden control character`);
    }
  }
}

function scopeCandidateFromHead(value: Record<string, unknown>): Record<string, unknown> {
  return {
    authorAddress: value.authorAddress,
    contextGraphId: value.contextGraphId,
    era: value.era,
    governanceChainId: value.governanceChainId,
    governanceContractAddress: value.governanceContractAddress,
    networkId: value.networkId,
    ownershipTransitionDigest: value.ownershipTransitionDigest,
    subGraphName: value.subGraphName,
  };
}

function assertSwmAuthorInventoryEnvelopeBinding(
  envelope: UnsignedControlEnvelopeV1,
  allowLocal = false,
): void {
  if (envelope.objectType !== SWM_AUTHOR_INVENTORY_HEAD_OBJECT_TYPE_V1
    && !(allowLocal && envelope.objectType === LOCAL_SWM_AUTHOR_INVENTORY_HEAD_OBJECT_TYPE_V2)) {
    fail('swm-inventory-schema', 'head envelope has the wrong objectType');
  }
  assertSwmAuthorInventoryHeadV1(envelope.payload);
  if (envelope.issuer !== envelope.payload.authorAddress) {
    fail('swm-inventory-binding', 'head issuer must equal the scoped authorAddress');
  }
}

function adaptScalars(operation: () => void): void {
  try {
    operation();
  } catch (cause) {
    if (cause instanceof SwmAuthorInventoryCodecErrorV1) throw cause;
    const detail = cause instanceof Error ? `: ${cause.message}` : '';
    fail('swm-inventory-scalar', `inventory scalar is not canonical${detail}`, cause);
  }
}

function assertExactKeysAdapted(
  value: Record<string, unknown>,
  keys: readonly string[],
  label: string,
): void {
  try {
    assertExactKeys(value, keys, `SWM author inventory ${label}`);
  } catch (cause) {
    fail('swm-inventory-schema', `${label} has unexpected or missing keys`, cause);
  }
}

function digestWithDomain(domain: Uint8Array, bytes: Uint8Array): Digest32V1 {
  const hasher = sha256.create();
  hasher.update(domain);
  hasher.update(bytes);
  return toDigest(hasher.digest());
}

function toDigest(bytes: Uint8Array): Digest32V1 {
  return `0x${Array.from(
    bytes,
    (byte: number) => byte.toString(16).padStart(2, '0'),
  ).join('')}` as Digest32V1;
}

function fail(
  code: SwmAuthorInventoryCodecErrorCodeV1,
  message: string,
  cause?: unknown,
): never {
  throw new SwmAuthorInventoryCodecErrorV1(
    code,
    message,
    cause === undefined ? {} : { cause },
  );
}
