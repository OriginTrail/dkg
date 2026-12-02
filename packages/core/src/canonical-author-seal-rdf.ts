// SPDX-License-Identifier: Apache-2.0
import { bindGraphScopedSealAuthorCoordinate, hasGraphScopedSealAuthorIdentity } from './graph-scoped-author-seal-classification.js';

import {
  ASSERTION_SEAL_PREDICATES,
  buildAssertionSealQuads,
  type AssertionSeal,
} from './assertion-seal.js';
import {
  assertAssertionCoordinateV1,
  assertContextGraphIdV1,
  assertSubGraphNameV1,
  buildCatalogAssertionScopeV1,
  buildCatalogAssertionSubjectV1,
} from './author-catalog-codec.js';
import {
  GRAPH_KA_CONTENT_SCOPE_VERSION,
} from './ka-content-scope.js';
import {
  isSafeIri,
} from './sparql-safe.js';
import {
  assertCanonicalEvmAddress,
} from './sync-wire-scalars.js';
import {
  assertExactKeys,
  isPlainRecord,
} from './sync-wire-objects.js';
import {
  canonicalizeAuthorSealStoreXsdDateTimeValue,
} from './xsd-date-time.js';
import {
  TypedRdfStoreRowErrorV1,
  renderTypedRdfStoreRowV1,
  snapshotDenseRenderedRdfStoreRowsV1,
  snapshotDenseTypedRdfStoreRowsV1,
  typedRdfLiteralV1,
  type TypedRdfStoreRowV1,
} from './typed-rdf-store-row-v1.js';
import {
  type CanonicalGraphScopedAuthorSealCoordinateV1,
  fail,
  type CanonicalGraphScopedAuthorSealPlacementV1,
  type CanonicalGraphScopedAuthorSealV1,
  type CanonicalGraphScopedAuthorSealRowV1,
  hex32ToBytes,
  type CanonicalAuthorSealStoreRowV1,
  type CanonicalAuthorSealStoreObjectV1,
  type DecodedCanonicalGraphScopedAuthorSealRowsV1,
  CanonicalGraphScopedAuthorSealError,
  type CanonicalGraphScopedAuthorSealErrorCode,
  type ClassifiedCanonicalGraphScopedAuthorSealRowsV1,
} from './canonical-author-seal-model.js';
import {
  assertCanonicalGraphScopedAuthorSealV1,
  canonicalizeCanonicalGraphScopedAuthorSealBytesV1,
  computeCanonicalGraphScopedAuthorSealDigestV1,
} from './canonical-author-seal-payload.js';

const XSD_STRING_IRI = 'http://www.w3.org/2001/XMLSchema#string';

const XSD_HEX_BINARY_IRI = 'http://www.w3.org/2001/XMLSchema#hexBinary';

const XSD_INTEGER_IRI = 'http://www.w3.org/2001/XMLSchema#integer';

const XSD_DATE_TIME_IRI = 'http://www.w3.org/2001/XMLSchema#dateTime';

const XSD_HEX_BINARY = `<${XSD_HEX_BINARY_IRI}>`;

const XSD_INTEGER = `<${XSD_INTEGER_IRI}>`;

const XSD_DATE_TIME = `<${XSD_DATE_TIME_IRI}>`;

const REQUIRED_PREDICATES = [
  ASSERTION_SEAL_PREDICATES.ASSERTION_MERKLE_ROOT,
  ASSERTION_SEAL_PREDICATES.AUTHOR_ADDRESS,
  ASSERTION_SEAL_PREDICATES.AUTHOR_ATTESTATION_R,
  ASSERTION_SEAL_PREDICATES.AUTHOR_ATTESTATION_VS,
  ASSERTION_SEAL_PREDICATES.AUTHOR_SCHEME_VERSION,
  ASSERTION_SEAL_PREDICATES.ASSERTED_AT_CHAIN_ID,
  ASSERTION_SEAL_PREDICATES.ASSERTED_AT_KAV10_ADDRESS,
  ASSERTION_SEAL_PREDICATES.RESERVED_KA_ID,
  ASSERTION_SEAL_PREDICATES.ASSERTION_FINALIZED_AT,
  ASSERTION_SEAL_PREDICATES.CONTENT_SCOPE_VERSION,
  ASSERTION_SEAL_PREDICATES.KA_UAL,
  ASSERTION_SEAL_PREDICATES.ASSERTION_VERSION,
  ASSERTION_SEAL_PREDICATES.PUBLIC_TRIPLE_COUNT,
  ASSERTION_SEAL_PREDICATES.PRIVATE_TRIPLE_COUNT,
] as const;

const PRIVATE_ROOT_PREDICATE = ASSERTION_SEAL_PREDICATES.PRIVATE_MERKLE_ROOT;

const ALLOWED_PREDICATES = new Set<string>([
  ...REQUIRED_PREDICATES,
  PRIVATE_ROOT_PREDICATE,
]);

/**
 * Store-row predicates whose object is a bare EVM address string literal. The
 * deployed finalizer (`buildAssertionSealQuads`) persists `ethers.getAddress`
 * output verbatim, so honest seal rows can carry EIP-55 checksummed addresses;
 * these are canonicalized to the lowercase wire form at the store boundary.
 */
const ADDRESS_PREDICATES = new Set<string>([
  ASSERTION_SEAL_PREDICATES.AUTHOR_ADDRESS,
  ASSERTION_SEAL_PREDICATES.ASSERTED_AT_KAV10_ADDRESS,
]);

export function assertCanonicalGraphScopedAuthorSealCoordinateV1(
  coordinate: unknown,
): asserts coordinate is CanonicalGraphScopedAuthorSealCoordinateV1 {
  if (!isPlainRecord(coordinate)) {
    fail('canonical-seal-coordinate', 'catalog assertion coordinate must be a plain object');
  }
  assertClosedCoordinateKeys(coordinate);
  try {
    assertContextGraphIdV1(coordinate.contextGraphId);
    if (coordinate.subGraphName !== null) assertSubGraphNameV1(coordinate.subGraphName);
    assertCanonicalEvmAddress(coordinate.authorAddress, 'coordinate authorAddress');
    assertAssertionCoordinateV1(coordinate.assertionCoordinate);
  } catch (cause) {
    fail('canonical-seal-coordinate', 'catalog assertion coordinate is not canonical', cause);
  }
}

/** Derive the only subject and tagged physical metadata graph accepted for this seal. */
export function deriveCanonicalGraphScopedAuthorSealPlacementV1(
  coordinate: CanonicalGraphScopedAuthorSealCoordinateV1,
): CanonicalGraphScopedAuthorSealPlacementV1 {
  assertCanonicalGraphScopedAuthorSealCoordinateV1(coordinate);
  const catalogAssertionScope = buildCatalogAssertionScopeV1(coordinate);
  return {
    subject: buildCatalogAssertionSubjectV1(
      coordinate,
      coordinate.authorAddress,
      coordinate.assertionCoordinate,
    ),
    metaGraph: `did:dkg:context-graph:${catalogAssertionScope}/_meta`,
  };
}

/** Project the typed payload to the exact ordered 14/15-row graph-scoped v2 seal. */
export function projectCanonicalGraphScopedAuthorSealRowsV1(
  payload: CanonicalGraphScopedAuthorSealV1,
  coordinate: CanonicalGraphScopedAuthorSealCoordinateV1,
): readonly CanonicalGraphScopedAuthorSealRowV1[] {
  assertCanonicalGraphScopedAuthorSealV1(payload);
  assertCanonicalGraphScopedAuthorSealCoordinateV1(coordinate);
  if (payload.authorAddress !== coordinate.authorAddress) {
    fail('canonical-seal-binding', 'payload authorAddress must equal coordinate authorAddress');
  }
  const placement = deriveCanonicalGraphScopedAuthorSealPlacementV1(coordinate);
  const row = (predicate: string, object: string): CanonicalGraphScopedAuthorSealRowV1 => ({
    subject: placement.subject,
    predicate,
    object,
    graph: placement.metaGraph,
  });
  const exactRows = [
    row(
      ASSERTION_SEAL_PREDICATES.ASSERTION_MERKLE_ROOT,
      hexBinaryObject(payload.assertionMerkleRoot),
    ),
    row(ASSERTION_SEAL_PREDICATES.AUTHOR_ADDRESS, JSON.stringify(payload.authorAddress)),
    row(
      ASSERTION_SEAL_PREDICATES.AUTHOR_ATTESTATION_R,
      hexBinaryObject(payload.authorAttestationR),
    ),
    row(
      ASSERTION_SEAL_PREDICATES.AUTHOR_ATTESTATION_VS,
      hexBinaryObject(payload.authorAttestationVS),
    ),
    row(ASSERTION_SEAL_PREDICATES.AUTHOR_SCHEME_VERSION, integerObject('1')),
    row(ASSERTION_SEAL_PREDICATES.ASSERTED_AT_CHAIN_ID, integerObject(payload.assertedAtChainId)),
    row(
      ASSERTION_SEAL_PREDICATES.ASSERTED_AT_KAV10_ADDRESS,
      JSON.stringify(payload.assertedAtKav10Address),
    ),
    row(ASSERTION_SEAL_PREDICATES.RESERVED_KA_ID, integerObject(payload.reservedKaId)),
    row(
      ASSERTION_SEAL_PREDICATES.ASSERTION_FINALIZED_AT,
      `${JSON.stringify(payload.assertionFinalizedAt)}^^${XSD_DATE_TIME}`,
    ),
    row(ASSERTION_SEAL_PREDICATES.CONTENT_SCOPE_VERSION, integerObject('2')),
    row(ASSERTION_SEAL_PREDICATES.KA_UAL, `<${payload.kaUal}>`),
    row(ASSERTION_SEAL_PREDICATES.ASSERTION_VERSION, integerObject(payload.assertionVersion)),
    row(ASSERTION_SEAL_PREDICATES.PUBLIC_TRIPLE_COUNT, integerObject(payload.publicTripleCount)),
    row(ASSERTION_SEAL_PREDICATES.PRIVATE_TRIPLE_COUNT, integerObject(payload.privateTripleCount)),
    ...(payload.privateMerkleRoot === null ? [] : [row(
      ASSERTION_SEAL_PREDICATES.PRIVATE_MERKLE_ROOT,
      hexBinaryObject(payload.privateMerkleRoot),
    )]),
  ];

  // Freeze equivalence with the mandatory deployed builder while returning the
  // RFC's independently specified exact lexical projection.
  const builderRows = buildAssertionSealQuads({
    assertionUri: placement.subject,
    metaGraph: placement.metaGraph,
    merkleRoot: hex32ToBytes(payload.assertionMerkleRoot),
    authorAddress: payload.authorAddress,
    authorAttestationR: hex32ToBytes(payload.authorAttestationR),
    authorAttestationVS: hex32ToBytes(payload.authorAttestationVS),
    authorSchemeVersion: 1,
    chainId: BigInt(payload.assertedAtChainId),
    kav10Address: payload.assertedAtKav10Address,
    reservedKaId: BigInt(payload.reservedKaId),
    finalizedAtIso: payload.assertionFinalizedAt,
    contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION,
    kaUal: payload.kaUal,
    assertionVersion: payload.assertionVersion,
    publicTripleCount: Number(payload.publicTripleCount),
    privateTripleCount: Number(payload.privateTripleCount),
    ...(payload.privateMerkleRoot === null
      ? {}
      : { privateMerkleRoot: hex32ToBytes(payload.privateMerkleRoot) }),
  });
  if (!sameOrderedRows(exactRows, builderRows)) {
    fail(
      'canonical-seal-projection',
      'canonical author-seal projection disagrees with buildAssertionSealQuads',
    );
  }
  return exactRows;
}

/**
 * Project transferred canonical seal bytes into the backend-neutral typed RDF
 * rows consumed by the strict inverse decoder and the PR #1780 classifier.
 *
 * This is an in-memory projection only. It performs no triple-store read or
 * write and gives callers no authority to treat the seal as semantically
 * admitted.
 */
export function projectCanonicalGraphScopedAuthorSealStoreRowsV1(
  payload: CanonicalGraphScopedAuthorSealV1,
  coordinate: CanonicalGraphScopedAuthorSealCoordinateV1,
): readonly CanonicalAuthorSealStoreRowV1[] {
  const rows = projectCanonicalGraphScopedAuthorSealRowsV1(payload, coordinate);
  const literal = typedRdfLiteralV1;
  const objects: readonly CanonicalAuthorSealStoreObjectV1[] = [
    literal(payload.assertionMerkleRoot.slice(2), XSD_HEX_BINARY_IRI),
    literal(payload.authorAddress, XSD_STRING_IRI),
    literal(payload.authorAttestationR.slice(2), XSD_HEX_BINARY_IRI),
    literal(payload.authorAttestationVS.slice(2), XSD_HEX_BINARY_IRI),
    literal('1', XSD_INTEGER_IRI),
    literal(payload.assertedAtChainId, XSD_INTEGER_IRI),
    literal(payload.assertedAtKav10Address, XSD_STRING_IRI),
    literal(payload.reservedKaId, XSD_INTEGER_IRI),
    literal(payload.assertionFinalizedAt, XSD_DATE_TIME_IRI),
    literal('2', XSD_INTEGER_IRI),
    Object.freeze({ kind: 'named-node' as const, value: payload.kaUal }),
    literal(payload.assertionVersion, XSD_INTEGER_IRI),
    literal(payload.publicTripleCount, XSD_INTEGER_IRI),
    literal(payload.privateTripleCount, XSD_INTEGER_IRI),
    ...(payload.privateMerkleRoot === null
      ? []
      : [literal(payload.privateMerkleRoot.slice(2), XSD_HEX_BINARY_IRI)]),
  ];
  if (objects.length !== rows.length) {
    fail('canonical-seal-row-cardinality', 'typed projection cardinality is inconsistent');
  }
  return Object.freeze(rows.map((row, index) => Object.freeze({
    subjectIri: row.subject,
    predicateIri: row.predicate,
    graphIri: row.graph,
    object: objects[index],
  })));
}

/** Render one typed store row to the exact canonical parser-row representation. */
export function renderCanonicalAuthorSealStoreRowV1(
  row: CanonicalAuthorSealStoreRowV1,
): CanonicalGraphScopedAuthorSealRowV1 {
  try {
    return renderTypedRdfStoreRowV1(row, new Set([
      XSD_STRING_IRI,
      XSD_INTEGER_IRI,
      XSD_HEX_BINARY_IRI,
      XSD_DATE_TIME_IRI,
    ]));
  } catch (cause) {
    const translated = translateTypedAuthorSealRowFailure(
      cause,
      'invalid canonical author-seal typed RDF row',
    );
    fail(translated.code, translated.message, cause);
  }
}

/**
 * Canonicalize the two RDF renderings that supported triple-store adapters
 * may normalize on read: named-node UALs can be returned as bare IRIs and
 * xsd:dateTime literals can be returned as an equivalent UTC lexical form.
 * All other terms remain byte-exact, so this is not a general RDF-equivalence
 * escape hatch.
 */
export function canonicalizeAuthorSealStoreRoundTripRowV1(
  row: CanonicalGraphScopedAuthorSealRowV1,
): CanonicalGraphScopedAuthorSealRowV1 {
  let object = row.object;
  if (
    row.predicate === ASSERTION_SEAL_PREDICATES.KA_UAL
    && !object.startsWith('<')
    && isSafeIri(object)
  ) {
    object = `<${object}>`;
  } else if (row.predicate === ASSERTION_SEAL_PREDICATES.ASSERTION_FINALIZED_AT) {
    const match = /^"([^"]+)"\^\^<http:\/\/www\.w3\.org\/2001\/XMLSchema#dateTime>$/.exec(object);
    const canonicalInstant = match === null
      ? null
      : canonicalizeAuthorSealStoreXsdDateTimeValue(match[1]!);
    if (canonicalInstant !== null) {
      object = `${JSON.stringify(canonicalInstant)}^^${XSD_DATE_TIME}`;
    }
  }
  return Object.freeze({ ...row, object });
}

/**
 * Strict order-independent inverse over one fixed subject and graph. Every
 * predicate is cardinality-checked before the typed payload is materialized.
 * The store adapter must enforce RFC-64's 64 KiB query-response cap before it
 * constructs these typed rows; this codec intentionally does not invent a
 * backend-independent byte serialization for already-materialized bindings.
 */
export function decodeCanonicalGraphScopedAuthorSealRowsV1(
  rows: readonly CanonicalAuthorSealStoreRowV1[],
  coordinate: CanonicalGraphScopedAuthorSealCoordinateV1,
): DecodedCanonicalGraphScopedAuthorSealRowsV1 {
  assertCanonicalGraphScopedAuthorSealCoordinateV1(coordinate);
  let typedRows: readonly TypedRdfStoreRowV1[];
  try {
    typedRows = snapshotDenseTypedRdfStoreRowsV1(rows, { allowedLengths: [14, 15] });
  } catch (cause) {
    const translated = translateTypedAuthorSealRowFailure(
      cause,
      'invalid canonical author-seal row collection',
    );
    fail(translated.code, translated.message, cause);
  }
  const placement = deriveCanonicalGraphScopedAuthorSealPlacementV1(coordinate);
  const byPredicate = new Map<string, CanonicalGraphScopedAuthorSealRowV1>();
  for (const row of typedRows) {
    const rendered = renderCanonicalAuthorSealStoreRowV1(row);
    // Canonicalize EVM address literals (the only field the deployed producer
    // writes non-canonically) to lowercase before parsing and the byte-exact
    // round-trip; every other RDF term is compared unchanged.
    const current = ADDRESS_PREDICATES.has(rendered.predicate)
      ? { ...rendered, object: canonicalizeStoreAddressLiteral(rendered.object) }
      : rendered;
    if (current.subject !== placement.subject || current.graph !== placement.metaGraph) {
      fail('canonical-seal-row-term', 'author-seal row has the wrong subject or graph');
    }
    if (!ALLOWED_PREDICATES.has(current.predicate)) {
      fail('canonical-seal-row-cardinality', `unknown author-seal predicate ${current.predicate}`);
    }
    if (byPredicate.has(current.predicate)) {
      fail(
        'canonical-seal-row-cardinality',
        `duplicate author-seal predicate ${current.predicate}`,
      );
    }
    byPredicate.set(current.predicate, current);
  }
  for (const predicate of REQUIRED_PREDICATES) {
    if (!byPredicate.has(predicate)) {
      fail('canonical-seal-row-cardinality', `missing author-seal predicate ${predicate}`);
    }
  }

  const objectFor = (predicate: string): string => byPredicate.get(predicate)!.object;
  const payload = {
    assertionMerkleRoot: parseHexBinaryObject(
      objectFor(ASSERTION_SEAL_PREDICATES.ASSERTION_MERKLE_ROOT),
      'assertionMerkleRoot',
    ),
    authorAddress: parsePlainAddressObject(
      objectFor(ASSERTION_SEAL_PREDICATES.AUTHOR_ADDRESS),
      'authorAddress',
    ),
    authorAttestationR: parseHexBinaryObject(
      objectFor(ASSERTION_SEAL_PREDICATES.AUTHOR_ATTESTATION_R),
      'authorAttestationR',
    ),
    authorAttestationVS: parseHexBinaryObject(
      objectFor(ASSERTION_SEAL_PREDICATES.AUTHOR_ATTESTATION_VS),
      'authorAttestationVS',
    ),
    authorSchemeVersion: parseIntegerObject(
      objectFor(ASSERTION_SEAL_PREDICATES.AUTHOR_SCHEME_VERSION),
      'authorSchemeVersion',
    ),
    assertedAtChainId: parseIntegerObject(
      objectFor(ASSERTION_SEAL_PREDICATES.ASSERTED_AT_CHAIN_ID),
      'assertedAtChainId',
    ),
    assertedAtKav10Address: parsePlainAddressObject(
      objectFor(ASSERTION_SEAL_PREDICATES.ASSERTED_AT_KAV10_ADDRESS),
      'assertedAtKav10Address',
    ),
    reservedKaId: parseIntegerObject(
      objectFor(ASSERTION_SEAL_PREDICATES.RESERVED_KA_ID),
      'reservedKaId',
    ),
    assertionFinalizedAt: parseDateTimeObject(
      objectFor(ASSERTION_SEAL_PREDICATES.ASSERTION_FINALIZED_AT),
    ),
    contentScopeVersion: parseIntegerObject(
      objectFor(ASSERTION_SEAL_PREDICATES.CONTENT_SCOPE_VERSION),
      'contentScopeVersion',
    ),
    kaUal: parseIriObject(objectFor(ASSERTION_SEAL_PREDICATES.KA_UAL)),
    assertionVersion: parseIntegerObject(
      objectFor(ASSERTION_SEAL_PREDICATES.ASSERTION_VERSION),
      'assertionVersion',
    ),
    publicTripleCount: parseIntegerObject(
      objectFor(ASSERTION_SEAL_PREDICATES.PUBLIC_TRIPLE_COUNT),
      'publicTripleCount',
    ),
    privateTripleCount: parseIntegerObject(
      objectFor(ASSERTION_SEAL_PREDICATES.PRIVATE_TRIPLE_COUNT),
      'privateTripleCount',
    ),
    privateMerkleRoot: byPredicate.has(PRIVATE_ROOT_PREDICATE)
      ? parseHexBinaryObject(objectFor(PRIVATE_ROOT_PREDICATE), 'privateMerkleRoot')
      : null,
  };
  assertCanonicalGraphScopedAuthorSealV1(payload);
  if (payload.authorAddress !== coordinate.authorAddress) {
    fail('canonical-seal-binding', 'decoded payload author differs from catalog coordinate');
  }

  const projectedRows = projectCanonicalGraphScopedAuthorSealRowsV1(payload, coordinate);
  if (projectedRows.length !== typedRows.length) {
    fail('canonical-seal-row-cardinality', 'private-root row cardinality is inconsistent');
  }
  for (const expected of projectedRows) {
    const actual = byPredicate.get(expected.predicate);
    if (!actual || !sameRow(expected, actual)) {
      fail(
        'canonical-seal-row-term',
        `noncanonical RDF term for predicate ${expected.predicate}`,
      );
    }
  }
  const canonicalSealBytes = canonicalizeCanonicalGraphScopedAuthorSealBytesV1(payload);
  return {
    payload,
    canonicalSealBytes,
    sealDigest: computeCanonicalGraphScopedAuthorSealDigestV1(payload),
    placement,
    rows: projectedRows,
  };
}

/**
 * Decode the flattened RDF rows returned by storage adapters through the same
 * strict typed-row boundary as transferred catalog seals. This keeps RDF-term
 * parsing, canonical projection, coordinate binding, and exact row-set checks
 * in the protocol codec instead of duplicating them in storage callers.
 */
export function decodeCanonicalGraphScopedAuthorSealRenderedRowsV1(
  rows: unknown,
  coordinate: CanonicalGraphScopedAuthorSealCoordinateV1,
): DecodedCanonicalGraphScopedAuthorSealRowsV1 {
  let typedRows: readonly CanonicalAuthorSealStoreRowV1[];
  try {
    typedRows = snapshotDenseRenderedRdfStoreRowsV1(rows, {
      allowedLengths: [14, 15],
    }) as readonly CanonicalAuthorSealStoreRowV1[];
  } catch (cause) {
    if (cause instanceof CanonicalGraphScopedAuthorSealError) throw cause;
    const translated = translateTypedAuthorSealRowFailure(
      cause,
      'invalid rendered canonical author-seal row collection',
    );
    fail(translated.code, translated.message, cause);
  }
  return decodeCanonicalGraphScopedAuthorSealRowsV1(typedRows, coordinate);
}

/** The inverse of canonicalGraphScopedAuthorSealFromAssertionSealV1 for a validated payload. */
function assertionSealFromCanonicalPayload(payload: CanonicalGraphScopedAuthorSealV1): AssertionSeal {
  return {
    merkleRoot: hex32ToBytes(payload.assertionMerkleRoot),
    authorAddress: payload.authorAddress,
    authorAttestationR: hex32ToBytes(payload.authorAttestationR),
    authorAttestationVS: hex32ToBytes(payload.authorAttestationVS),
    authorSchemeVersion: 1,
    chainId: BigInt(payload.assertedAtChainId),
    kav10Address: payload.assertedAtKav10Address,
    reservedKaId: BigInt(payload.reservedKaId),
    finalizedAtIso: payload.assertionFinalizedAt,
    contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION,
    kaUal: payload.kaUal,
    assertionVersion: payload.assertionVersion,
    publicTripleCount: Number(payload.publicTripleCount),
    privateTripleCount: Number(payload.privateTripleCount),
    ...(payload.privateMerkleRoot === null ? {} : { privateMerkleRoot: hex32ToBytes(payload.privateMerkleRoot) }),
    rootEntities: [],
  };
}

function translateTypedAuthorSealRowFailure(
  cause: unknown,
  fallbackMessage: string,
): Readonly<{
  readonly code: Extract<
    CanonicalGraphScopedAuthorSealErrorCode,
    'canonical-seal-row-schema' | 'canonical-seal-row-cardinality' | 'canonical-seal-row-term'
  >;
  readonly message: string;
}> {
  if (!(cause instanceof TypedRdfStoreRowErrorV1)) {
    return Object.freeze({ code: 'canonical-seal-row-schema', message: fallbackMessage });
  }
  const code = cause.code === 'row-cardinality'
    ? 'canonical-seal-row-cardinality'
    : cause.code === 'row-term'
      ? 'canonical-seal-row-term'
      : 'canonical-seal-row-schema';
  let message = cause.message;
  switch (cause.reason.kind) {
    case 'invalid-iri':
      message = `${cause.reason.field} must contain one bare safe IRI`;
      break;
    case 'unsupported-literal-datatype':
      message = `unsupported author-seal literal datatype ${cause.reason.datatypeIri}`;
      break;
    case 'invalid-field-set':
      if (cause.reason.context === 'typed RDF literal') {
        message = 'literal object has invalid fields';
      }
      break;
    case 'non-data-property':
      if (cause.reason.field === 'kind') message = 'kind must be a data property';
      break;
    case 'other':
      break;
  }
  return Object.freeze({ code, message });
}

/**
 * Strictly decode once, then apply the shared graph-scoped identity classification. This returns only a structural publishable-seal candidate; it performs
 * no catalog-row, signature/root, deployment, or chain-authority admission.
 */
export function classifyCanonicalGraphScopedAuthorSealRowsV1(
  rows: readonly CanonicalAuthorSealStoreRowV1[],
  coordinate: CanonicalGraphScopedAuthorSealCoordinateV1,
): ClassifiedCanonicalGraphScopedAuthorSealRowsV1 {
  const decoded = decodeCanonicalGraphScopedAuthorSealRowsV1(rows, coordinate);
  const seal = assertionSealFromCanonicalPayload(decoded.payload);
  const candidate = hasGraphScopedSealAuthorIdentity(seal)
    ? bindGraphScopedSealAuthorCoordinate(seal, decoded.placement.subject) : undefined;
  if (!candidate) {
    fail(
      'canonical-seal-candidate-rejected',
      'PR #1780 rejected the strictly reconstructed graph-scoped author seal',
    );
  }
  return { ...decoded, candidate };
}

function assertClosedCoordinateKeys(record: Record<string, unknown>): void {
  try {
    assertExactKeys(record, [
      'assertionCoordinate',
      'authorAddress',
      'contextGraphId',
      'subGraphName',
    ], 'catalog assertion coordinate');
  } catch (cause) {
    fail('canonical-seal-coordinate', 'catalog assertion coordinate has invalid fields', cause);
  }
}

function parseHexBinaryObject(object: string, label: string): string {
  const match = /^"([0-9a-f]{64})"\^\^<http:\/\/www\.w3\.org\/2001\/XMLSchema#hexBinary>$/.exec(object);
  if (!match) fail('canonical-seal-row-term', `${label} is not the exact xsd:hexBinary term`);
  return `0x${match[1]}`;
}

function parsePlainAddressObject(object: string, label: string): string {
  const match = /^"(0x[0-9a-f]{40})"$/.exec(object);
  if (!match) fail('canonical-seal-row-term', `${label} is not the exact plain address term`);
  return match[1];
}

/**
 * Fold a store-row EVM address string literal to the canonical lowercase form.
 *
 * Honest finalized seals can store EIP-55 checksummed `authorAddress` /
 * `assertedAtKav10Address` literals because the deployed `buildAssertionSealQuads`
 * persists `ethers.getAddress` output verbatim. Lowercasing here lets those
 * existing rows decode to the same canonical payload and seal digest as a
 * lowercase-stored row, without touching the deployed producer or the canonical
 * wire schema (which remains lowercase-only). A literal that is not a 20-byte
 * `0x` address is returned unchanged so the strict term parser still rejects it.
 */
function canonicalizeStoreAddressLiteral(object: string): string {
  const match = /^"0x([0-9a-fA-F]{40})"$/.exec(object);
  return match ? `"0x${match[1].toLowerCase()}"` : object;
}

function parseIntegerObject(object: string, label: string): string {
  const match = /^"(0|[1-9][0-9]*)"\^\^<http:\/\/www\.w3\.org\/2001\/XMLSchema#integer>$/.exec(object);
  if (!match) fail('canonical-seal-row-term', `${label} is not the exact xsd:integer term`);
  return match[1];
}

function parseDateTimeObject(object: string): string {
  const suffix = `^^${XSD_DATE_TIME}`;
  if (!object.endsWith(suffix)) {
    fail('canonical-seal-row-term', 'assertionFinalizedAt is not the exact xsd:dateTime term');
  }
  const literal = object.slice(0, -suffix.length);
  if (!/^"[^"\\]*"$/.test(literal)) {
    fail('canonical-seal-row-term', 'assertionFinalizedAt has a noncanonical string literal');
  }
  return literal.slice(1, -1);
}

function parseIriObject(object: string): string {
  const match = /^<([^<>"{}|\\^`]+)>$/.exec(object);
  if (!match) fail('canonical-seal-row-term', 'kaUal is not the exact IRI object form');
  for (let index = 0; index < match[1].length; index += 1) {
    if (match[1].charCodeAt(index) <= 0x20) {
      fail('canonical-seal-row-term', 'kaUal is not the exact IRI object form');
    }
  }
  return match[1];
}

function integerObject(value: string): string {
  return `${JSON.stringify(value)}^^${XSD_INTEGER}`;
}

function hexBinaryObject(value: string): string {
  return `${JSON.stringify(value.slice(2))}^^${XSD_HEX_BINARY}`;
}

function sameOrderedRows(
  left: readonly CanonicalGraphScopedAuthorSealRowV1[],
  right: readonly CanonicalGraphScopedAuthorSealRowV1[],
): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (!sameRow(left[index], right[index])) return false;
  }
  return true;
}

function sameRow(
  left: CanonicalGraphScopedAuthorSealRowV1,
  right: CanonicalGraphScopedAuthorSealRowV1,
): boolean {
  return left.subject === right.subject
    && left.predicate === right.predicate
    && left.object === right.object
    && left.graph === right.graph;
}
