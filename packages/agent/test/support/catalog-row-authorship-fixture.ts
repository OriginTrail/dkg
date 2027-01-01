import { ethers } from 'ethers';
import {
  AUTHOR_CATALOG_BUCKET_OBJECT_TYPE_V1,
  AUTHOR_CATALOG_DIRECTORY_NODE_OBJECT_TYPE_V1,
  AUTHOR_CATALOG_HEAD_OBJECT_TYPE_V1,
  AUTHOR_CATALOG_ISSUER_DELEGATION_OBJECT_TYPE_V1,
  computeAuthorCatalogScopeDigestV1,
  computeControlObjectDigestHex,
  verifyAuthorCatalogDirectoryPathV1,
  type AuthorCatalogRowV1,
  type AuthorCatalogScopeV1,
  type KaIdV1,
  type SignedAuthorCatalogBucketEnvelopeV1,
  type SignedAuthorCatalogDirectoryNodeEnvelopeV1,
  type SignedAuthorCatalogHeadEnvelopeV1,
  type SignedAuthorCatalogIssuerDelegationEnvelopeV1,
  type SignedControlEnvelopeV1,
  type UnsignedControlEnvelopeV1,
} from '@origintrail-official/dkg-core';
import { verifyControlEnvelopeIssuerSignatureV1 } from '@origintrail-official/dkg-chain';
import { computeDelegationDigest } from '../../src/auth/agent-delegation.js';
import {
  buildAuthorCatalogAgentScopeV1,
  computeAuthorAgentDelegationEvidenceDigestV1,
  type AuthorAgentDelegationEvidenceV1,
  type AuthorCatalogAgentScopeV1,
  type VerifyAuthorCatalogRowAuthorshipInputV1,
} from '../../src/rfc64/catalog-row-authorship.js';

const AUTHOR_PRIVATE_KEY = `0x${'11'.repeat(32)}`;
const CATALOG_PRIVATE_KEY = `0x${'22'.repeat(32)}`;
const AUTHOR = '0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a';
const CATALOG_ISSUER = '0x1563915e194d8cfba1943570603f7606a3115508';
const CONTEXT_GRAPH_ID = '0x1111111111111111111111111111111111111111/catalog-fixture';
const GOVERNANCE_CONTRACT = '0x2222222222222222222222222222222222222222';
const ZERO_DIGEST = `0x${'00'.repeat(32)}`;
const BLOB_DIGEST = `0x${'11'.repeat(32)}`;
const CHUNK_ROOT = `0x${'22'.repeat(32)}`;
const SEAL_DIGEST = `0x${'44'.repeat(32)}`;
const TARGET_KA_ID =
  '11717532788646872703907650691873846707067843023881409494733446432351458426881';

const authorWallet = new ethers.Wallet(AUTHOR_PRIVATE_KEY);
const catalogWallet = new ethers.Wallet(CATALOG_PRIVATE_KEY);

interface FixtureOptions {
  readonly mode?: 'direct' | 'delegated';
  readonly contextGraphId?: string;
  readonly subGraphName?: string | null;
  readonly effectiveAt?: string;
  readonly delegationExpiresAt?: string;
  readonly headIssuedAt?: string;
  readonly parentIssuedAt?: string;
  readonly parentExpiresAt?: string;
  readonly parentEvidence?: AuthorAgentDelegationEvidenceV1;
  readonly evidenceDigestOverride?: string | null;
  readonly delegationSigner?: ethers.Wallet;
  readonly catalogIssuerKey?: string;
  readonly headSigner?: ethers.Wallet;
  readonly directorySigner?: ethers.Wallet;
  readonly bucketSigner?: ethers.Wallet;
  readonly kaId?: string;
  readonly targetKaId?: string;
  readonly assertionCoordinate?: string;
  readonly duplicateTarget?: boolean;
  /** Sign a bucket of this many rows, the target first; one row by default. */
  readonly laterBlobDigest?: typeof BLOB_DIGEST | `0x${string}`;
  readonly blobDigest?: typeof BLOB_DIGEST | `0x${string}`;
  readonly rowCount?: number;
  /** The kaId of the bucket's last row, when the bucket has more than one. */
  readonly lastRowKaId?: string;
  readonly bucketIdOverride?: string;
  readonly delegationPayloadOverride?: Record<string, unknown>;
  readonly headPayloadOverride?: Record<string, unknown>;
}

interface Fixture {
  readonly input: VerifyAuthorCatalogRowAuthorshipInputV1;
  readonly parentEvidence: AuthorAgentDelegationEvidenceV1 | null;
  readonly delegation: SignedAuthorCatalogIssuerDelegationEnvelopeV1;
  readonly head: SignedAuthorCatalogHeadEnvelopeV1;
  readonly directory: SignedAuthorCatalogDirectoryNodeEnvelopeV1;
  readonly bucket: SignedAuthorCatalogBucketEnvelopeV1;
}

async function buildFixture(options: FixtureOptions = {}): Promise<Fixture> {
  const mode = options.mode ?? 'delegated';
  const contextGraphId = options.contextGraphId ?? CONTEXT_GRAPH_ID;
  const subGraphName = options.subGraphName ?? null;
  const effectiveAt = options.effectiveAt ?? '1700000000000';
  const delegationExpiresAt = options.delegationExpiresAt ?? '1700000120000';
  const headIssuedAt = options.headIssuedAt ?? '1700000000123';
  const delegationSigner = options.delegationSigner
    ?? (mode === 'direct' ? authorWallet : catalogWallet);
  const catalogIssuerKey = (options.catalogIssuerKey ?? CATALOG_ISSUER).toLowerCase();

  const agentScope = defaultAgentScope({ contextGraphId, subGraphName });
  let parentEvidence: AuthorAgentDelegationEvidenceV1 | null = null;
  if (mode === 'delegated') {
    parentEvidence = options.parentEvidence ?? await signParentEvidence({
      authorAddress: AUTHOR,
      delegateeOpKey: delegationSigner.address.toLowerCase(),
      delegateePeerId: null,
      expiresAt: options.parentExpiresAt ?? '1700000121000',
      issuedAt: options.parentIssuedAt ?? '1700000000000',
      scope: buildAuthorCatalogAgentScopeV1(agentScope),
    }, authorWallet);
  }
  const evidenceDigest = options.evidenceDigestOverride !== undefined
    ? options.evidenceDigestOverride
    : parentEvidence === null
      ? null
      : computeAuthorAgentDelegationEvidenceDigestV1(parentEvidence);

  const delegationPayload = {
    authorAddress: AUTHOR,
    authorAuthorityEvidenceDigest: evidenceDigest,
    catalogEra: '0',
    catalogIssuerKey,
    contextGraphId,
    effectiveAt,
    expiresAt: delegationExpiresAt,
    governanceChainId: '20430',
    governanceContractAddress: GOVERNANCE_CONTRACT,
    networkId: 'otp:20430',
    ownershipTransitionDigest: null,
    previousDelegationDigest: null,
    subGraphName,
    ...options.delegationPayloadOverride,
  };
  const delegation = await signControlEnvelope({
    issuer: delegationSigner.address.toLowerCase(),
    objectType: AUTHOR_CATALOG_ISSUER_DELEGATION_OBJECT_TYPE_V1,
    payload: delegationPayload,
    signatureEvidence: { kind: 'none' },
    signatureSuite: 'eip191-personal-sign-digest-v1',
  }, delegationSigner) as SignedAuthorCatalogIssuerDelegationEnvelopeV1;

  const scope = {
    authorAddress: AUTHOR,
    bucketCount: '1',
    contextGraphId,
    era: '0',
    governanceChainId: '20430',
    governanceContractAddress: GOVERNANCE_CONTRACT,
    networkId: 'otp:20430',
    ownershipTransitionDigest: null,
    subGraphName,
  } as AuthorCatalogScopeV1;
  const scopeDigest = computeAuthorCatalogScopeDigestV1(scope);
  const kaId = (options.kaId ?? TARGET_KA_ID) as KaIdV1;
  const row: AuthorCatalogRowV1 = {
    assertionCoordinate: (options.assertionCoordinate ?? 'fixture') as AuthorCatalogRowV1['assertionCoordinate'],
    assertionVersion: '1',
    kaId,
    projectionDigest: ZERO_DIGEST,
    projectionId: 'cg-shared-v1',
    sealDigest: SEAL_DIGEST,
    transfer: {
      blobDigest: options.blobDigest ?? BLOB_DIGEST,
      byteLength: '16',
      chunkCount: '1',
      chunkSize: '262144',
      chunkTreeRoot: CHUNK_ROOT,
      codec: 'dkg-ka-bundle-v1',
      projectionDigest: ZERO_DIGEST,
      projectionId: 'cg-shared-v1',
    },
  };
  const extraRowCount = Math.max(0, (options.rowCount ?? 1) - 1);
  const extraRows = Array.from({ length: extraRowCount }, (_, index) => ({
    ...structuredClone(row),
    ...(options.laterBlobDigest ? { transfer: { ...row.transfer, blobDigest: options.laterBlobDigest } } : {}),
    assertionCoordinate: `fixture-${index + 1}` as AuthorCatalogRowV1['assertionCoordinate'],
    kaId: (index === extraRowCount - 1 && options.lastRowKaId !== undefined
      ? options.lastRowKaId
      : (BigInt(kaId) + BigInt(index + 1)).toString()) as KaIdV1,
  }));
  const rows = options.duplicateTarget ? [row, structuredClone(row)] : [row, ...extraRows];
  const bucketPayload = {
    bucketCount: '1',
    bucketId: options.bucketIdOverride ?? '0',
    catalogScopeDigest: scopeDigest,
    era: '0',
    rows,
  };
  const bucketSigner = options.bucketSigner ?? catalogWallet;
  const bucket = await signControlEnvelope({
    issuer: bucketSigner.address.toLowerCase(),
    objectType: AUTHOR_CATALOG_BUCKET_OBJECT_TYPE_V1,
    payload: bucketPayload,
    signatureEvidence: { kind: 'none' },
    signatureSuite: 'eip191-personal-sign-digest-v1',
  }, bucketSigner) as SignedAuthorCatalogBucketEnvelopeV1;

  const bucketPayloadBytes = canonicalPayloadBytes(bucketPayload);
  const directoryPayload = {
    catalogScopeDigest: scopeDigest,
    entries: [{
      bucketDigest: bucket.objectDigest,
      bucketId: '0',
      byteLength: String(bucketPayloadBytes.byteLength),
      rowCount: String(rows.length),
    }],
    era: '0',
    firstBucketId: '0',
    level: '0',
  };
  const directorySigner = options.directorySigner ?? catalogWallet;
  const directory = await signControlEnvelope({
    issuer: directorySigner.address.toLowerCase(),
    objectType: AUTHOR_CATALOG_DIRECTORY_NODE_OBJECT_TYPE_V1,
    payload: directoryPayload,
    signatureEvidence: { kind: 'none' },
    signatureSuite: 'eip191-personal-sign-digest-v1',
  }, directorySigner) as SignedAuthorCatalogDirectoryNodeEnvelopeV1;

  const headPayload = {
    authorAddress: AUTHOR,
    bucketCount: '1',
    catalogIssuerDelegationDigest: delegation.objectDigest,
    contextGraphId,
    directoryHeight: '0',
    directoryRootDigest: directory.objectDigest,
    era: '0',
    governanceChainId: '20430',
    governanceContractAddress: GOVERNANCE_CONTRACT,
    issuedAt: headIssuedAt,
    networkId: 'otp:20430',
    ownershipTransitionDigest: null,
    previousHeadDigest: null,
    subGraphName,
    totalRows: String(rows.length),
    version: '0',
    ...options.headPayloadOverride,
  };
  const headSigner = options.headSigner ?? catalogWallet;
  const head = await signControlEnvelope({
    issuer: headSigner.address.toLowerCase(),
    objectType: AUTHOR_CATALOG_HEAD_OBJECT_TYPE_V1,
    payload: headPayload,
    signatureEvidence: { kind: 'none' },
    signatureSuite: 'eip191-personal-sign-digest-v1',
  }, headSigner) as SignedAuthorCatalogHeadEnvelopeV1;

  const delegationProof = await verifyControlEnvelopeIssuerSignatureV1(delegation);
  const headProof = await verifyControlEnvelopeIssuerSignatureV1(head);
  const directoryProof = await verifyControlEnvelopeIssuerSignatureV1(directory);
  const bucketProof = await verifyControlEnvelopeIssuerSignatureV1(bucket);
  let pathProof: ReturnType<typeof verifyAuthorCatalogDirectoryPathV1>;
  try {
    pathProof = verifyAuthorCatalogDirectoryPathV1(head, [directory], '0');
  } catch {
    // Some negative fixtures are intentionally structurally invalid before the
    // authorship verifier maps their closed error. Borrow a valid opaque proof;
    // verification will fail before it can grant authority.
    const valid = await buildFixture();
    pathProof = valid.input.directoryPathProof;
  }

  return {
    parentEvidence,
    delegation,
    head,
    directory,
    bucket,
    input: {
      catalogBucket: bucket,
      catalogBucketSignature: bucketProof,
      catalogHead: head,
      catalogHeadSignature: headProof,
      catalogIssuerDelegation: delegation,
      catalogIssuerDelegationSignature: delegationProof,
      directoryPathEnvelopes: [directory],
      directoryPathProof: pathProof,
      directoryPathSignatures: [directoryProof],
      parentAuthorAgentEvidence: parentEvidence,
      targetKaId: (options.targetKaId ?? kaId) as KaIdV1,
    },
  };
}

async function signControlEnvelope(
  unsigned: UnsignedControlEnvelopeV1,
  wallet: ethers.Wallet,
): Promise<SignedControlEnvelopeV1> {
  const objectDigest = computeControlObjectDigestHex(unsigned);
  return {
    ...unsigned,
    objectDigest,
    signature: await wallet.signMessage(ethers.getBytes(objectDigest)),
  };
}

async function signParentEvidence(
  unsigned: Omit<AuthorAgentDelegationEvidenceV1, 'signature'>,
  wallet: ethers.Wallet,
): Promise<AuthorAgentDelegationEvidenceV1> {
  const signature = await wallet.signMessage(computeDelegationDigest({
    agentAddress: unsigned.authorAddress,
    scope: unsigned.scope,
    issuedAtMs: Number(unsigned.issuedAt),
    expiresAtMs: Number(unsigned.expiresAt),
    delegateePeerId: unsigned.delegateePeerId ?? undefined,
    delegateeOpKey: unsigned.delegateeOpKey,
  }));
  return { ...unsigned, signature };
}

function defaultAgentScope(
  options: { readonly contextGraphId?: string; readonly subGraphName?: string | null } = {},
): AuthorCatalogAgentScopeV1 {
  return {
    authorAddress: AUTHOR,
    contextGraphId: (options.contextGraphId ?? CONTEXT_GRAPH_ID) as AuthorCatalogAgentScopeV1['contextGraphId'],
    governanceChainId: '20430',
    governanceContractAddress: GOVERNANCE_CONTRACT,
    networkId: 'otp:20430' as AuthorCatalogAgentScopeV1['networkId'],
    ownershipTransitionDigest: null,
    subGraphName: (options.subGraphName ?? null) as AuthorCatalogAgentScopeV1['subGraphName'],
  };
}

function withoutSignature(
  evidence: AuthorAgentDelegationEvidenceV1,
): Omit<AuthorAgentDelegationEvidenceV1, 'signature'> {
  const { signature: _signature, ...unsigned } = evidence;
  return unsigned;
}

function makeHighS(
  evidence: AuthorAgentDelegationEvidenceV1,
): AuthorAgentDelegationEvidenceV1 {
  const n = BigInt('0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141');
  const r = evidence.signature.slice(2, 66);
  const lowS = BigInt(`0x${evidence.signature.slice(66, 130)}`);
  const highS = (n - lowS).toString(16).padStart(64, '0');
  return {
    ...evidence,
    signature: `0x${r}${highS}${evidence.signature.slice(130)}`,
  };
}

function canonicalPayloadBytes(payload: unknown): Uint8Array {
  // Every fixture payload contains only canonical JSON strings/null/arrays.
  // The production codec independently revalidates the exact JCS byte length.
  return new TextEncoder().encode(canonicalizeFixtureJson(payload));
}

function canonicalizeFixtureJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalizeFixtureJson).join(',')}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) =>
    `${JSON.stringify(key)}:${canonicalizeFixtureJson(record[key])}`).join(',')}}`;
}
export {
  AUTHOR,
  CATALOG_ISSUER,
  TARGET_KA_ID,
  authorWallet,
  buildFixture,
  signParentEvidence,
  defaultAgentScope,
  withoutSignature,
  makeHighS,
  canonicalizeFixtureJson,
};
export type { FixtureOptions, Fixture };
