import {
  assertCanonicalDecimalU64,
  assertCanonicalDigest,
  assertCanonicalTimestampMs,
  assertSwmAuthorInventoryScopeV1,
  computeControlObjectDigestHex,
  computeSwmAuthorInventoryScopeDigestV1,
  parseCanonicalDecimalU64,
  type DecimalU64V1,
  type Digest32V1,
  type SignedControlEnvelopeV1,
  type SwmAuthorInventoryScopeV1,
  type TimestampMsV1,
} from '@origintrail-official/dkg-core';
import { verifyEip191ControlEnvelopeIssuerSignatureV1 } from '@origintrail-official/dkg-chain';
import { signAndVerifyRfc64ControlEnvelopeV1, type Rfc64ControlEnvelopeEip191SignerV1 } from '../control-envelope-signer-v1.js';
import { swmInventorySignerFailureV1 } from '../swm-author-inventory-input-v1.js';
import { parsePagedInventoryRoot, type PagedInventoryRoot } from './paged-inventory.js';

/** A local-only object type; peer v1 control objects retain their original validator. */
const objectType = 'SwmAuthorInventoryHeadV3';
/** A stored head is JSON text of at most this many characters. */
const MAX_STORED_HEAD_CHARS = 8192;
type Payload = {
  readonly namespace: Digest32V1;
  readonly scope: Readonly<{ [K in keyof SwmAuthorInventoryScopeV1]: SwmAuthorInventoryScopeV1[K] }>;
  readonly version: DecimalU64V1;
  readonly previousHeadDigest: Digest32V1 | null;
  readonly issuedAt: TimestampMsV1;
  readonly root: Readonly<{ [K in keyof PagedInventoryRoot]: PagedInventoryRoot[K] }> | null;
};
/**
 * A checked paged head. Only `signPagedInventoryHead` and the two parsers below
 * make one, and all three hold its payload to `assertPagedInventoryHeadPayload`.
 */
export type SignedPagedInventoryHead = SignedControlEnvelopeV1<Payload> & { readonly objectDigest: Digest32V1 };
/** What a reader requires of a head: the scope digest it is stored under and its author. */
export interface PagedInventoryHeadExpectation {
  readonly namespace?: string;
  readonly issuer?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function pagedInventoryNamespace(scope: SwmAuthorInventoryScopeV1): Digest32V1 {
  assertSwmAuthorInventoryScopeV1(scope);
  return computeSwmAuthorInventoryScopeDigestV1(scope);
}

/**
 * The rules every checked head's payload meets, whether it came from outside or
 * is about to be signed here: its namespace is its scope's digest, its issuer
 * the scope's author, and its root follows the page rules.
 */
function assertPagedInventoryHeadPayload(payload: Payload, namespace: string, issuer: string): void {
  if (payload.namespace !== namespace) throw new Error('Paged inventory head authority mismatch');
  if (pagedInventoryNamespace(payload.scope) !== namespace || payload.scope.authorAddress !== issuer) throw new Error('Invalid signed paged inventory scope');
  if (Object.keys(payload).sort().join(',') !== 'issuedAt,namespace,previousHeadDigest,root,scope,version') {
    throw new Error('Invalid paged inventory head fields');
  }
  assertCanonicalDecimalU64(payload.version, 'inventory head version');
  assertCanonicalTimestampMs(payload.issuedAt, 'inventory head issuance');
  if ((payload.version === '0') !== (payload.previousHeadDigest === null)) throw new Error('Invalid paged inventory predecessor');
  if (payload.previousHeadDigest !== null) assertCanonicalDigest(payload.previousHeadDigest, 'inventory predecessor');
  if (payload.root === null) return;
  // The index verifier authenticates each page against this signed root digest.
  try {
    parsePagedInventoryRoot(payload.root);
  } catch {
    throw new Error('Invalid paged inventory root');
  }
}

/**
 * The one check of a paged head that comes from outside this module: an
 * untrusted value in, a checked head out. Its namespace must be its scope's
 * digest and its issuer the scope's author; `expected` pins either one.
 */
export function parsePagedInventoryHead(value: unknown, expected: PagedInventoryHeadExpectation = {}): SignedPagedInventoryHead {
  // Every field is checked below; the signature check at the end covers the rest.
  const head = value as SignedPagedInventoryHead;
  if (!isRecord(value) || !isRecord(head.payload)) throw new Error('Invalid paged inventory head');
  const issuer = expected.issuer ?? head.issuer;
  if (head.objectType !== objectType || head.issuer !== issuer
    || head.signatureSuite !== 'eip191-personal-sign-digest-v1') throw new Error('Paged inventory head authority mismatch');
  assertPagedInventoryHeadPayload(head.payload, expected.namespace ?? head.payload.namespace, issuer);
  assertCanonicalDigest(head.objectDigest, 'inventory head digest');
  verifyEip191ControlEnvelopeIssuerSignatureV1(head);
  return head;
}

/** A head as the store keeps it: JSON text of at most 8,192 characters. */
export function decodeStoredPagedInventoryHead(text: unknown, expected: PagedInventoryHeadExpectation = {}): SignedPagedInventoryHead {
  if (typeof text !== 'string' || text.length > MAX_STORED_HEAD_CHARS) throw new Error('Invalid stored paged inventory head');
  return parsePagedInventoryHead(JSON.parse(text), expected);
}

export async function signPagedInventoryHead(input: {
  readonly namespace: Digest32V1;
  readonly scope: SwmAuthorInventoryScopeV1;
  readonly issuer: string;
  readonly root: Readonly<{ [K in keyof PagedInventoryRoot]: PagedInventoryRoot[K] }> | null;
  readonly previous: { readonly objectDigest: Digest32V1; readonly version: string } | null;
  readonly issuedAt: TimestampMsV1;
  readonly signer: Rfc64ControlEnvelopeEip191SignerV1;
}): Promise<SignedPagedInventoryHead> {
  if (input.signer.issuer !== input.issuer) throw new Error('Paged inventory signer does not own scope');
  const version = String(input.previous === null ? 0n : 1n + parseCanonicalDecimalU64(input.previous.version, 'predecessor version'));
  assertCanonicalDecimalU64(version, 'successor version');
  const payload: Payload = {
    scope: { ...input.scope }, namespace: input.namespace, version, previousHeadDigest: input.previous?.objectDigest ?? null,
    issuedAt: input.issuedAt, root: input.root && { id: input.root.id, digest: input.root.digest, count: input.root.count },
  };
  // Nothing the parser would refuse is ever signed; the signer is not asked.
  assertPagedInventoryHeadPayload(payload, input.namespace, input.issuer);
  const unsigned = { objectType, issuer: input.issuer, signatureSuite: 'eip191-personal-sign-digest-v1',
    signatureEvidence: { kind: 'none' }, payload } as const;
  const digest = computeControlObjectDigestHex(unsigned) as Digest32V1;
  try {
    const { envelope } = await signAndVerifyRfc64ControlEnvelopeV1(unsigned, digest, input.signer);
    // Its payload passed the parser's rules above and its issuer signature was just verified.
    return envelope as SignedPagedInventoryHead;
  } catch (cause) {
    // The flat writer's signer contract: a transient signer outage stays retryable.
    throw swmInventorySignerFailureV1(cause);
  }
}
