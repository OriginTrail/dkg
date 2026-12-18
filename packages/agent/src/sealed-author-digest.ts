import { buildAuthorAttestationTypedData, type AssertionSeal } from '@origintrail-official/dkg-core';
import { ethers } from 'ethers';

export function authorCommitment(input: Parameters<typeof buildAuthorAttestationTypedData>[0]) {
  const typedData = buildAuthorAttestationTypedData(input);
  const digest = ethers.TypedDataEncoder.hash(typedData.domain, typedData.types, typedData.message);
  return { typedData, digest };
}

export function sealedAuthorCommitment(seal: AssertionSeal, reservedKaId: bigint) {
  const attestation = {
    expectedMerkleRoot: seal.merkleRoot,
    authorAddress: seal.authorAddress,
    signature: { r: seal.authorAttestationR, vs: seal.authorAttestationVS },
    schemeVersion: seal.authorSchemeVersion,
    reservedKaId,
  };
  return {
    attestation,
    // An unpinned publish doesn't need to compute the EIP-712 hash.
    get digest() {
      return authorCommitment({
        chainId: seal.chainId,
        kav10Address: seal.kav10Address,
        merkleRoot: attestation.expectedMerkleRoot,
        authorAddress: attestation.authorAddress,
        reservedKaId,
        schemeVersion: attestation.schemeVersion,
      }).digest;
    },
  };
}
