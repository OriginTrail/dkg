// SPDX-License-Identifier: Apache-2.0
import { readFile } from 'node:fs/promises';
import { WORKSPACE_AGENT_ENCRYPTION_KEY_ALGORITHM_X25519 } from '@origintrail-official/dkg-core';
import type { KeystoreEntry } from './agent-keystore.js';

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const optionalStrings = (value: Record<string, unknown>, fields: readonly string[]): boolean =>
  fields.every(field => value[field] === undefined || typeof value[field] === 'string');

function entryShape(value: unknown): value is KeystoreEntry {
  if (!object(value) || !optionalStrings(value, [
    'authToken', 'privateKey', 'encryptionKeyAlgorithm', 'publicEncryptionKey',
    'privateEncryptionKey', 'encryptionKeyProof',
  ])) return false;
  if (value.encryptionKeyAlgorithm !== undefined
    && value.encryptionKeyAlgorithm !== WORKSPACE_AGENT_ENCRYPTION_KEY_ALGORITHM_X25519) return false;
  const keys = value.workspaceEncryptionKeys;
  return keys === undefined || (Array.isArray(keys) && keys.every(key =>
    object(key) && key.encryptionKeyAlgorithm === WORKSPACE_AGENT_ENCRYPTION_KEY_ALGORITHM_X25519
    && ['encryptionKeyAlgorithm', 'encryptionKeyId', 'publicEncryptionKey', 'encryptionKeyProof', 'createdAt']
      .every(field => typeof key[field] === 'string')
    && optionalStrings(key, ['privateEncryptionKey', 'revokedAt', 'revocationProof'])
    && (key.custodyAuthorization === undefined || validCustodyAuthorization(key.custodyAuthorization)),
  ));
}

function validCustodyAuthorization(value: unknown): boolean {
  if (!object(value) || typeof value.custodyProof !== 'string' || !object(value.enrollment)) return false;
  const e = value.enrollment;
  return e.version === 1 && e.encryptionKeyAlgorithm === WORKSPACE_AGENT_ENCRYPTION_KEY_ALGORITHM_X25519
    && ['enrollmentId', 'agentAddress', 'targetPeerId', 'encryptionKeyId', 'publicEncryptionKey']
      .every(field => typeof e[field] === 'string')
    && typeof e.expiresAt === 'number' && Number.isFinite(e.expiresAt);
}

/** One structural parser for load, read-modify-write and empty-store recovery. */
export async function readAgentKeystoreFile(path: string): Promise<Record<string, KeystoreEntry>> {
  let raw: string;
  try { raw = await readFile(path, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return {};
    throw new AgentKeystoreReadError('read');
  }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); }
  catch { throw new AgentKeystoreReadError('syntax'); }
  if (!object(parsed) || !Object.values(parsed).every(entryShape)) throw new AgentKeystoreReadError('shape');
  const entries: Record<string, KeystoreEntry> = Object.create(null);
  for (const [address, entry] of Object.entries(parsed)) {
    const canonical = address.toLowerCase();
    if (Object.hasOwn(entries, canonical)) throw new AgentKeystoreReadError('shape');
    entries[canonical] = entry as KeystoreEntry;
  }
  return entries;
}

export class AgentKeystoreReadError extends Error {
  constructor(readonly reason: 'read' | 'syntax' | 'shape') {
    super(`Cannot load agent keystore: ${reason} failure`);
    this.name = 'AgentKeystoreReadError';
  }
}
