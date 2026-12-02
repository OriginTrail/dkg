// SPDX-License-Identifier: Apache-2.0
import { readFile } from 'node:fs/promises';
import { WORKSPACE_AGENT_ENCRYPTION_KEY_ALGORITHM_X25519 } from '@origintrail-official/dkg-core';
import type { KeystoreEntry } from './agent-keystore.js';

export type AgentKeystoreRead =
  | { kind: 'missing' }
  | { kind: 'loaded'; entries: Record<string, KeystoreEntry> }
  | { kind: 'invalid'; reason: 'read' | 'syntax' | 'shape' };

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
    && (key.custodyAuthorization === undefined || (object(key.custodyAuthorization)
      && object(key.custodyAuthorization.enrollment) && typeof key.custodyAuthorization.custodyProof === 'string')),
  ));
}

/** One structural parser for load, read-modify-write and empty-store recovery. */
export async function readAgentKeystoreFile(path: string): Promise<AgentKeystoreRead> {
  let raw: string;
  try { raw = await readFile(path, 'utf8'); }
  catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'ENOENT'
      ? { kind: 'missing' } : { kind: 'invalid', reason: 'read' };
  }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); }
  catch { return { kind: 'invalid', reason: 'syntax' }; }
  if (!object(parsed) || !Object.values(parsed).every(entryShape)) return { kind: 'invalid', reason: 'shape' };
  const entries: Record<string, KeystoreEntry> = Object.create(null);
  for (const [address, entry] of Object.entries(parsed)) {
    const canonical = address.toLowerCase();
    if (Object.hasOwn(entries, canonical)) return { kind: 'invalid', reason: 'shape' };
    entries[canonical] = entry as KeystoreEntry;
  }
  return { kind: 'loaded', entries };
}

export class AgentKeystoreReadError extends Error {
  constructor(readonly reason: 'read' | 'syntax' | 'shape') {
    super(`Cannot load agent keystore: ${reason} failure`);
    this.name = 'AgentKeystoreReadError';
  }
}

/** Invalid bytes are not an empty keystore. Do not expose JSON fragments or key material. */
export function keystoreEntries(result: AgentKeystoreRead): Record<string, KeystoreEntry> {
  if (result.kind === 'invalid') throw new AgentKeystoreReadError(result.reason);
  return result.kind === 'loaded' ? result.entries : {};
}
