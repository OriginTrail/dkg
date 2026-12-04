import {
  assertCanonicalDigest,
  assertCanonicalTimestampMs,
  assertSwmAuthorInventoryScopeV1,
  computeControlObjectDigestHex,
  computeSwmAuthorInventoryScopeDigestV1,
  parseCanonicalDecimalU64,
  type Digest32V1,
  type SignedControlEnvelopeV1,
  type SwmAuthorInventoryScopeV1,
  type TimestampMsV1,
} from '@origintrail-official/dkg-core';
import { verifyEip191ControlEnvelopeIssuerSignatureV1 } from '@origintrail-official/dkg-chain';
import { signAndVerifyRfc64ControlEnvelopeV1, type Rfc64ControlEnvelopeEip191SignerV1 } from '../control-envelope-signer-v1.js';
import { swmInventorySignerFailureV1 } from '../swm-author-inventory-input-v1.js';
import type { PagedInventoryRoot } from './paged-inventory.js';

/** A local-only object type; peer v1 control objects retain their original validator. */
const objectType = 'SwmAuthorInventoryHeadV3';
type Payload = {
  readonly namespace: string;
  readonly scope: Readonly<{ [K in keyof SwmAuthorInventoryScopeV1]: SwmAuthorInventoryScopeV1[K] }>;
  readonly version: string;
  readonly previousHeadDigest: string | null;
  readonly issuedAt: string;
  readonly root: { readonly id: string; readonly count: number; readonly digest: string } | null;
};
export type SignedPagedInventoryHead = SignedControlEnvelopeV1<Payload>;

export function pagedInventoryNamespace(scope: SwmAuthorInventoryScopeV1): Digest32V1 {
  assertSwmAuthorInventoryScopeV1(scope);
  return computeSwmAuthorInventoryScopeDigestV1(scope);
}

export function verifyPagedInventoryHead(
  envelope: SignedPagedInventoryHead,
  namespace: Digest32V1,
  issuer: string,
): void {
  if (envelope.objectType !== objectType || envelope.issuer !== issuer
    || envelope.signatureSuite !== 'eip191-personal-sign-digest-v1'
    || envelope.payload.namespace !== namespace) throw new Error('Paged inventory head authority mismatch');
  const payload = envelope.payload;
  if (pagedInventoryNamespace(payload.scope) !== namespace || payload.scope.authorAddress !== issuer) throw new Error('Invalid signed paged inventory scope');
  if (Object.keys(payload).sort().join(',') !== 'issuedAt,namespace,previousHeadDigest,root,scope,version') {
    throw new Error('Invalid paged inventory head fields');
  }
  const version = parseCanonicalDecimalU64(payload.version, 'inventory head version');
  assertCanonicalTimestampMs(payload.issuedAt, 'inventory head issuance');
  if ((version === 0n) !== (payload.previousHeadDigest === null)) throw new Error('Invalid paged inventory predecessor');
  if (payload.previousHeadDigest !== null) assertCanonicalDigest(payload.previousHeadDigest, 'inventory predecessor');
  if (payload.root !== null) {
    const root = payload.root;
    if (Object.keys(root).sort().join(',') !== 'count,digest,id' || !Number.isSafeInteger(root.count) || root.count < 1
      || typeof root.id !== 'string' || !/^[0-9a-f]{0,64}$/.test(root.id)) throw new Error('Invalid paged inventory root');
    // The index verifier authenticates each page against this signed root digest.
    if (typeof root.digest !== 'string' || !/^[0-9a-f]{64}$/.test(root.digest)) throw new Error('Invalid paged inventory root digest');
  }
  verifyEip191ControlEnvelopeIssuerSignatureV1(envelope);
}

export async function signPagedInventoryHead(input: {
  readonly namespace: Digest32V1;
  readonly scope: SwmAuthorInventoryScopeV1;
  readonly issuer: string;
  readonly root: PagedInventoryRoot | null;
  readonly previous: { readonly objectDigest: string; readonly version: string } | null;
  readonly issuedAt: TimestampMsV1;
  readonly signer: Rfc64ControlEnvelopeEip191SignerV1;
}): Promise<SignedPagedInventoryHead> {
  if (input.signer.issuer !== input.issuer) throw new Error('Paged inventory signer does not own scope');
  const version = input.previous === null ? 0n : 1n + parseCanonicalDecimalU64(input.previous.version, 'predecessor version');
  const payload: Payload = {
    scope: { ...input.scope }, namespace: input.namespace, version: String(version), previousHeadDigest: input.previous?.objectDigest ?? null,
    issuedAt: input.issuedAt, root: input.root && { id: input.root.id, digest: input.root.digest, count: input.root.count },
  };
  parseCanonicalDecimalU64(payload.version, 'successor version');
  const unsigned = { objectType, issuer: input.issuer, signatureSuite: 'eip191-personal-sign-digest-v1',
    signatureEvidence: { kind: 'none' }, payload } as const;
  const digest = computeControlObjectDigestHex(unsigned) as Digest32V1;
  try {
    const { envelope } = await signAndVerifyRfc64ControlEnvelopeV1(unsigned, digest, input.signer);
    return envelope as SignedPagedInventoryHead;
  } catch (cause) {
    // The flat writer's signer contract: a transient signer outage stays retryable.
    throw swmInventorySignerFailureV1(cause);
  }
}
