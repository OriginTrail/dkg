// SPDX-License-Identifier: Apache-2.0
function signatureWord(raw: unknown): string {
  if (typeof raw === 'string' && /^(?:0x)?[0-9a-fA-F]{64}$/.test(raw)) return raw.startsWith('0x') ? raw : '0x' + raw;
  if (Array.isArray(raw) && raw.length === 32 && Array.from(raw).every(n => Number.isInteger(n) && n >= 0 && n <= 255))
    return '0x' + Buffer.from(raw).toString('hex');
  throw new Error('Invalid author attestation. "preSignedAuthorAttestation.signature.r" and ".vs" must each be a 32-byte word');
}

export function decodeAuthorAttestation(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid author attestation. "preSignedAuthorAttestation" must be an object');
  const { address, reservedKaId, signature } = value as Record<string, unknown>;
  if (typeof address !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(address) || !signature || typeof signature !== 'object')
    throw new Error('Invalid author attestation. "preSignedAuthorAttestation" requires address and signature');
  const { r, vs } = signature as Record<string, unknown>;
  const words = { r: signatureWord(r), vs: signatureWord(vs) };
  const id = typeof reservedKaId === 'string' ? reservedKaId.trim()
    : Number.isSafeInteger(reservedKaId) ? String(reservedKaId) : '';
  if (!/^\d+$/.test(id) || BigInt(id) >= (1n << 256n))
    throw new Error('Invalid author attestation. "preSignedAuthorAttestation.reservedKaId" must be a non-negative decimal string');
  return { address, reservedKaId: id, signature: words };
}

/** Convert validated wire values to the agent's compact attestation. */
export function decodeAuthorAttestationBytes(raw: unknown) {
  const { address, reservedKaId, signature } = decodeAuthorAttestation(raw);
  const bytes = (hex: string) => Uint8Array.from(Buffer.from(hex.slice(2), 'hex'));
  return { address, reservedKaId: BigInt(reservedKaId), signature: { r: bytes(signature.r), vs: bytes(signature.vs) } };
}
