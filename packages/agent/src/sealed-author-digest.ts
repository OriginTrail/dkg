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

/** A retry never replaces the stored signature. A different EOA signature
 * must recover the original signer over the stored commitment. Contract
 * accounts require their original attestation without an ERC-1271 proof. */
export async function verifiesSealRetry(
  stored: ReturnType<typeof sealedAttestation>, supplied: ReturnType<typeof sealedAttestation>['signature'],
  digest: string, chain: { hasContractCode?(address: string): Promise<boolean> },
): Promise<boolean> {
  const r = ethers.hexlify(supplied.r), yParityAndS = ethers.hexlify(supplied.vs);
  if (r === ethers.hexlify(stored.signature.r) && yParityAndS === ethers.hexlify(stored.signature.vs)) return true;
  if (await chain.hasContractCode?.(stored.authorAddress)) return false;
  try {
    return ethers.recoverAddress(digest, { r, yParityAndS }).toLowerCase() === stored.authorAddress.toLowerCase();
  } catch { return false; }
}
