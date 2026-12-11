import { assertSwmAuthorInventoryRowV1, assertAssertionCoordinateV1, buildAssertionSealQuads, buildAuthorAttestationTypedData, computeCanonicalGraphScopedAuthorSealDigestV1, computeKaProjectionDigestV1, contextGraphAssertionUri, contextGraphMetaUri, createGraphKnowledgeAssetScope, encodeCanonicalCgSharedPublicRootProjectionV1, knowledgeAssetLayerGraphUri, MemoryLayer, type CanonicalGraphScopedAuthorSealV1, type ContextGraphIdV1, type Digest32V1, type EvmAddressV1, type SwmAuthorInventoryRowV1 } from '@origintrail-official/dkg-core';
import { computeFlatKCRootV10, generateGraphKnowledgeAssetMetadata } from '@origintrail-official/dkg-publisher';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';

export const AUTHOR_WALLET = new ethers.Wallet(`0x${'73'.repeat(32)}`);
export const AUTHOR = AUTHOR_WALLET.address.toLowerCase() as EvmAddressV1;
export const CONTEXT_GRAPH_ID =
  '0x1111111111111111111111111111111111111111/durable-vm-fallback' as ContextGraphIdV1;
const assertionCoordinate = 'retained-finalized-private-row';
assertAssertionCoordinateV1(assertionCoordinate);
export const ASSERTION_COORDINATE = assertionCoordinate;
export const KAV10 = '0x4444444444444444444444444444444444444444' as EvmAddressV1;
export const KA_NUMBER = 17n;
export const PROJECTION_QUADS: readonly Quad[] = Object.freeze([
  Object.freeze({
    subject: 'https://example.org/alice',
    predicate: 'https://schema.org/name',
    object: '"Alice"',
    graph: '',
  }),
]);
export const PROJECTION_BYTES = encodeCanonicalCgSharedPublicRootProjectionV1(PROJECTION_QUADS);

export function createInventoryRow(
  canonicalSeal: CanonicalGraphScopedAuthorSealV1,
): SwmAuthorInventoryRowV1 {
  const row = Object.freeze({
    assertionCoordinate: ASSERTION_COORDINATE,
    assertionVersion: canonicalSeal.assertionVersion,
    kaUal: canonicalSeal.kaUal,
    shareOperationId: 'retired-workspace-operation',
    projectionDigest: computeKaProjectionDigestV1(PROJECTION_BYTES),
    publicTripleCount: canonicalSeal.publicTripleCount,
    privateTripleCount: canonicalSeal.privateTripleCount,
    sealDigest: computeCanonicalGraphScopedAuthorSealDigestV1(canonicalSeal),
    sharedAt: '1788192000000',
    expiresAt: null,
  });
  assertSwmAuthorInventoryRowV1(row);
  return row;
}

export async function createSeal(options: Readonly<{
  assertionVersion?: string;
  privateMerkleRoot?: Digest32V1;
}> = {}): Promise<CanonicalGraphScopedAuthorSealV1> {
  const privateMerkleRoot = options.privateMerkleRoot ?? null;
  const assertionMerkleRoot = ethers.hexlify(
    computeFlatKCRootV10(
      [...PROJECTION_QUADS],
      privateMerkleRoot === null ? [] : [ethers.getBytes(privateMerkleRoot)],
    ),
  ) as Digest32V1;
  const reservedKaId = ((BigInt(AUTHOR) << 96n) | KA_NUMBER).toString();
  const typedData = buildAuthorAttestationTypedData({
    chainId: 20430n,
    kav10Address: KAV10,
    merkleRoot: ethers.getBytes(assertionMerkleRoot),
    authorAddress: AUTHOR,
    reservedKaId: BigInt(reservedKaId),
  });
  const signature = ethers.Signature.from(await AUTHOR_WALLET.signTypedData(
    typedData.domain,
    typedData.types,
    typedData.message,
  ));
  return Object.freeze({
    assertionMerkleRoot,
    authorAddress: AUTHOR,
    authorAttestationR: signature.r,
    authorAttestationVS: signature.yParityAndS,
    authorSchemeVersion: '1',
    assertedAtChainId: '20430',
    assertedAtKav10Address: KAV10,
    reservedKaId,
    assertionFinalizedAt: '2026-09-01T00:00:00.000Z',
    contentScopeVersion: '2',
    kaUal: `did:dkg:otp:20430/${AUTHOR}/${KA_NUMBER}`,
    assertionVersion: options.assertionVersion ?? '1',
    publicTripleCount: String(PROJECTION_QUADS.length),
    privateTripleCount: privateMerkleRoot === null ? '0' : '1',
    privateMerkleRoot,
  }) as CanonicalGraphScopedAuthorSealV1;
}

export async function seedDurableSeal(
  target: OxigraphStore,
  canonicalSeal: CanonicalGraphScopedAuthorSealV1,
): Promise<void> {
  const assertionUri = contextGraphAssertionUri(
    CONTEXT_GRAPH_ID,
    AUTHOR,
    ASSERTION_COORDINATE,
  );
  await target.insert(buildAssertionSealQuads({
    assertionUri,
    metaGraph: contextGraphMetaUri(CONTEXT_GRAPH_ID),
    merkleRoot: ethers.getBytes(canonicalSeal.assertionMerkleRoot),
    authorAddress: canonicalSeal.authorAddress,
    authorAttestationR: ethers.getBytes(canonicalSeal.authorAttestationR),
    authorAttestationVS: ethers.getBytes(canonicalSeal.authorAttestationVS),
    authorSchemeVersion: 1,
    chainId: BigInt(canonicalSeal.assertedAtChainId),
    kav10Address: canonicalSeal.assertedAtKav10Address,
    reservedKaId: BigInt(canonicalSeal.reservedKaId),
    finalizedAtIso: canonicalSeal.assertionFinalizedAt,
    contentScopeVersion: 2,
    kaUal: canonicalSeal.kaUal,
    assertionVersion: canonicalSeal.assertionVersion,
    publicTripleCount: Number(canonicalSeal.publicTripleCount),
    ...(canonicalSeal.privateMerkleRoot === null
      ? {}
      : { privateMerkleRoot: ethers.getBytes(canonicalSeal.privateMerkleRoot) }),
    privateTripleCount: Number(canonicalSeal.privateTripleCount),
  }));
}

export async function seedVmProjection(
  target: OxigraphStore,
  canonicalSeal: CanonicalGraphScopedAuthorSealV1,
  quads: readonly Quad[],
): Promise<void> {
  const vmGraph = knowledgeAssetLayerGraphUri(
    CONTEXT_GRAPH_ID,
    MemoryLayer.VerifiableMemory,
    createGraphKnowledgeAssetScope(
      canonicalSeal.kaUal,
      canonicalSeal.assertionVersion,
    ),
  );
  await target.insert([
    ...quads.map((quad) => ({ ...quad, graph: vmGraph })),
    ...generateGraphKnowledgeAssetMetadata({
      contextGraphId: CONTEXT_GRAPH_ID,
      ual: canonicalSeal.kaUal,
      merkleRoot: ethers.getBytes(canonicalSeal.assertionMerkleRoot),
      publisherPeerId: 'rfc64-finalized-catalog-test',
      authorAddress: canonicalSeal.authorAddress,
      accessPolicy: 'ownerOnly',
      allowedPeers: [],
      timestamp: new Date(canonicalSeal.assertionFinalizedAt),
      assertionVersion: canonicalSeal.assertionVersion,
      publicTripleCount: Number(canonicalSeal.publicTripleCount),
      privateTripleCount: Number(canonicalSeal.privateTripleCount),
      ...(canonicalSeal.privateMerkleRoot === null
        ? {}
        : { privateMerkleRoot: ethers.getBytes(canonicalSeal.privateMerkleRoot) }),
      assertionGraph: vmGraph,
    }, {
      status: 'confirmed',
      confirmation: {
        kind: 'finalized-materialization',
        provenance: {
          batchId: BigInt(canonicalSeal.reservedKaId),
          materializedVersion: { blockNumber: 1, txIndex: 0 },
        },
      },
    }),
  ]);
}
