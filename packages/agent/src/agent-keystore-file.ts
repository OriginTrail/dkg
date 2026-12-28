// SPDX-License-Identifier: Apache-2.0
import { constants } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { WORKSPACE_AGENT_ENCRYPTION_KEY_ALGORITHM_X25519 } from '@origintrail-official/dkg-core';
import type { KeystoreEntry } from './agent-keystore.js';

const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const optionalStrings = (value: Record<string, unknown>, fields: readonly string[]): boolean =>
  fields.every(field => value[field] === undefined || typeof value[field] === 'string');

export function validKeystoreEntry(value: unknown): value is KeystoreEntry {
  if (!object(value) || !optionalStrings(value, [
    'authToken', 'privateKey', 'encryptionKeyAlgorithm', 'publicEncryptionKey',
    'privateEncryptionKey', 'encryptionKeyProof',
  ])) return false;
  if (value.encryptionKeyAlgorithm !== undefined
    && value.encryptionKeyAlgorithm !== WORKSPACE_AGENT_ENCRYPTION_KEY_ALGORITHM_X25519) return false;
  const registration = value.pendingRegistration;
  if (registration !== undefined && (!object(registration)
    || !['name', 'createdAt', 'publicKey'].every(field => typeof registration[field] === 'string')
    || !optionalStrings(registration, ['framework'])
    || (registration.mode !== 'custodial' && registration.mode !== 'self-sovereign'))) return false;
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

/** Names an entry by its key only when that key is an address: errors never echo other file content. */
const entryName = (key: string) => (/^0x[0-9a-fA-F]{40}$/.test(key) ? `the entry for ${key}` : 'an entry');

const KEPT = "It holds the agents' private keys and tokens, so the node will not use or overwrite it in this state.";
const DO_NOT_DELETE = 'Do not delete it: the node would then run without the keys and tokens it holds.';
/** What the operator can do about a keystore that does not load. */
const ADVICE = {
  unreadable: `${KEPT} Make it a regular file that the user running the node can read, then start the node again. ${DO_NOT_DELETE}`,
  malformed: `${KEPT} Repair it in place, keeping every entry, then start the node again. ${DO_NOT_DELETE}`,
  // A save cut short by an earlier in-place write can leave the file truncated or zero-filled.
  blank: 'It holds no keys or tokens. Put back a copy of it if you have one; otherwise remove it and start the node '
    + 'again, which then runs without the keys and tokens the file held before.',
};

/** One structural parser for load, read-modify-write and empty-store recovery. */
export async function readAgentKeystoreFile(path: string): Promise<Record<string, KeystoreEntry>> {
  let raw: string;
  try { raw = await readFile(path, 'utf8'); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') return {};
    throw new AgentKeystoreReadError('read', path, `the file cannot be read (${code ?? 'unknown error'})`, ADVICE.unreadable);
  }
  if (raw.replaceAll('\0', '').trim() === '') throw new AgentKeystoreReadError('syntax', path, 'the file holds no data', ADVICE.blank);
  let parsed: unknown;
  try { parsed = JSON.parse(raw); }
  catch { throw new AgentKeystoreReadError('syntax', path, 'the file is not valid JSON', ADVICE.malformed); }
  const malformed = (problem: string) => new AgentKeystoreReadError('shape', path, problem, ADVICE.malformed);
  if (!object(parsed)) throw malformed('the file is not one JSON object keyed by agent address');
  const entries: Record<string, KeystoreEntry> = Object.create(null);
  for (const [address, entry] of Object.entries(parsed)) {
    if (!validKeystoreEntry(entry)) throw malformed(`${entryName(address)} is not in the expected format`);
    const canonical = address.toLowerCase();
    if (Object.hasOwn(entries, canonical)) {
      throw malformed(`${entryName(canonical)} appears twice, under spellings that differ only in letter case`);
    }
    entries[canonical] = entry;
  }
  return entries;
}

/**
 * The node does not load, change or replace agent credentials from a keystore
 * it cannot read: the message names the file and the way out, never its bytes.
 */
export class AgentKeystoreReadError extends Error {
  constructor(readonly reason: 'read' | 'syntax' | 'shape', path: string, problem: string, advice: string) {
    super(`Cannot load agent keystore: ${reason} failure at ${path}: ${problem}. ${advice}`);
    this.name = 'AgentKeystoreReadError';
  }
}

const UNSECURED = {
  owner: 'it must be a regular file owned by the user the node runs as. Give that user ownership of the file, then start the node again.',
  mode: 'the file system did not keep mode 0600. Move the data directory to a file system that keeps POSIX modes, then start the node again.',
};

/** Backup tools may restore a valid keystore with overly permissive POSIX modes. */
export async function secureAgentKeystore(path: string): Promise<void> {
  if (process.platform === 'win32') return;
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.uid !== process.getuid?.()) throw new Error(`Cannot secure agent keystore ${path}: ${UNSECURED.owner}`);
    if ((info.mode & 0o777) !== 0o600) await file.chmod(0o600);
    if (((await file.stat()).mode & 0o777) !== 0o600) throw new Error(`Cannot secure agent keystore ${path}: ${UNSECURED.mode}`);
  } finally {
    await file.close();
  }
}
