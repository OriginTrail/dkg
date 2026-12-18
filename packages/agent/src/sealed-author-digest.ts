import { buildAuthorAttestationTypedData, type AssertionSeal } from '@origintrail-official/dkg-core';
import { ethers } from 'ethers';

export function authorCommitment(input: Parameters<typeof buildAuthorAttestationTypedData>[0]) {
  const typedData = buildAuthorAttestationTypedData(input);
  const digest = ethers.TypedDataEncoder.hash(typedData.domain, typedData.types, typedData.message);
  return { typedData, digest };
}

export function sealedAttestation(seal: AssertionSeal, reservedKaId: bigint) {
  return {
    expectedMerkleRoot: seal.merkleRoot,
    authorAddress: seal.authorAddress,
    signature: { r: seal.authorAttestationR, vs: seal.authorAttestationVS },
    schemeVersion: seal.authorSchemeVersion,
    reservedKaId,
  };
}

export function sealedAuthorDigest(seal: AssertionSeal, reservedKaId: bigint) {
  return authorCommitment({
    chainId: seal.chainId, kav10Address: seal.kav10Address, merkleRoot: seal.merkleRoot,
    authorAddress: seal.authorAddress, reservedKaId, schemeVersion: seal.authorSchemeVersion,
  }).digest;
}
