// SPDX-License-Identifier: Apache-2.0
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import yaml from 'js-yaml';

export function loadStructuredFile(filePath: string): unknown {
  const content = readFileSync(filePath, 'utf8');
  if (filePath.endsWith('.json')) return JSON.parse(content);
  return yaml.load(content);
}

function signatureWord(raw: unknown): string {
  if (typeof raw === 'string' && /^(?:0x)?[0-9a-fA-F]{64}$/.test(raw)) return raw;
  if (Array.isArray(raw) && raw.length === 32 && raw.every(n => Number.isInteger(n) && n >= 0 && n <= 255)) {
    return '0x' + Buffer.from(raw).toString('hex');
  }
  throw new Error('Expected a 32-byte author attestation signature word');
}

export function parsePreSignedAuthorAttestation(
  raw: unknown, cwd = process.cwd(),
) {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || !raw.trim()) throw new Error('Empty author attestation');
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    value = loadStructuredFile(resolve(cwd, raw));
  }
  const { address, reservedKaId, signature } = (value ?? {}) as Record<string, unknown>;
  const id = typeof reservedKaId === 'string' ? reservedKaId.trim()
    : Number.isSafeInteger(reservedKaId) ? String(reservedKaId) : '';
  if (typeof address !== 'string' || !/^0x[0-9a-fA-F]{40}$/.test(address)
    || !/^\d+$/.test(id) || BigInt(id) >= (1n << 256n)) {
    throw new Error('Expected an author attestation with address and reservedKaId');
  }
  const { r, vs } = (signature ?? {}) as Record<string, unknown>;
  return { address, reservedKaId: id, signature: { r: signatureWord(r), vs: signatureWord(vs) } };
}
