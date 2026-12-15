// SPDX-License-Identifier: Apache-2.0
import { ethers } from 'ethers';
import { agentKeyWallet } from './author-signer.js';
import {
  decodeWorkspaceEncryptionKey,
  encodeWorkspaceEncryptionKey, deriveWorkspaceEncryptionPublicKey, workspaceAgentEncryptionKeyId,
} from '@origintrail-official/dkg-core';
import {
  createCustodialAgentRecord, ensureWorkspaceEncryptionKey, migrateLegacyWorkspaceEncryptionFields,
  refreshDefaultEncryptionKeyView, verifyWorkspaceEncryptionKeyBinding, assertWorkspaceEncryptionKeyRevocation,
  type AgentKeyRecord, type KeystoreEntry,
} from './agent-keystore.js';

const KEEP_THE_FILE = 'Do not delete the file: the node would then run without the keys and tokens it holds.';

/**
 * Start refuses a keystore that holds agents but none for the first
 * operational wallet while the store lists no agents, rather than register a
 * new default agent in place of the saved one.
 */
export function preservedKeystoreWalletMismatch(keystorePath: string, operationalAddress: string, entries: number): Error {
  return new Error(
    `Preserved default-agent keystore does not match operational wallet: ${keystorePath} holds ${entries} agent `
    + `${entries === 1 ? 'entry' : 'entries'} but none for the first operational wallet ${operationalAddress}, and the `
    + "node's store lists no agents, so starting would create a new default agent instead of restoring the saved one. "
    + 'Make the wallet the default agent was created from the first operational wallet again (for the dkg daemon, '
    + 'the first wallet in wallets.json in the same directory), then start the node again. ' + KEEP_THE_FILE,
  );
}

/** Rehydrate a custodial default agent when its RDF store was deliberately reset. */
export function agentFromPreservedKeystore(
  operationalPrivateKey: string,
  name: string,
  framework: string | undefined,
  entry: KeystoreEntry,
  keystorePath: string,
): { record: AgentKeyRecord; needsKeystoreWrite: boolean } {
  const operational = agentKeyWallet(operationalPrivateKey);
  const refuse = (problem: string, remedy: string) => new Error(
    `Preserved default-agent keystore is invalid: the entry for ${operational.address} in ${keystorePath} ${problem}. `
    + `${remedy}, then start the node again. ${KEEP_THE_FILE}`,
  );
  const invalid = () => refuse(
    'fails its checks of the signing key, token, encryption keys, proofs or revocations',
    'Repair that entry in place, keeping its keys',
  );
  let unowned: Error | undefined;
  try {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)
      || typeof entry.privateKey !== 'string'
      || agentKeyWallet(entry.privateKey).address !== operational.address
      || typeof entry.authToken !== 'string' || entry.authToken.trim().length === 0) {
      throw invalid();
    }
    if (entry.workspaceEncryptionKeys !== undefined && !Array.isArray(entry.workspaceEncryptionKeys)) {
      throw invalid();
    }
    const record = createCustodialAgentRecord(entry.privateKey, name, framework, entry.authToken);
    record.workspaceEncryptionKeys = structuredClone(entry.workspaceEncryptionKeys ?? []);
    record.encryptionKeyAlgorithm = entry.encryptionKeyAlgorithm;
    record.publicEncryptionKey = entry.publicEncryptionKey;
    record.privateEncryptionKey = entry.privateEncryptionKey;
    record.encryptionKeyProof = entry.encryptionKeyProof;
    if (!entry.workspaceEncryptionKeys?.length) {
      migrateLegacyWorkspaceEncryptionFields(record);
    }
    let needsKeystoreWrite = false;
    if (record.workspaceEncryptionKeys.length === 0) {
      if (entry.encryptionKeyAlgorithm || entry.publicEncryptionKey
        || entry.privateEncryptionKey || entry.encryptionKeyProof) throw invalid();
      needsKeystoreWrite = ensureWorkspaceEncryptionKey(record);
    }
    let activePrivateKeys = 0;
    const seen = new Set<string>();
    for (const key of record.workspaceEncryptionKeys) {
      if (!key || typeof key !== 'object'
        || typeof key.encryptionKeyId !== 'string'
        || typeof key.publicEncryptionKey !== 'string'
        || typeof key.encryptionKeyProof !== 'string'
        || !verifyWorkspaceEncryptionKeyBinding(
          record.agentAddress, key.encryptionKeyAlgorithm,
          key.publicEncryptionKey, key.encryptionKeyProof,
        )) throw invalid();
      if (seen.has(key.encryptionKeyId)) throw invalid();
      seen.add(key.encryptionKeyId);
      if (key.revokedAt !== undefined || key.revocationProof !== undefined) {
        if (!key.revokedAt || !key.revocationProof) throw invalid();
        assertWorkspaceEncryptionKeyRevocation(record.agentAddress, key, key.revokedAt, key.revocationProof);
      }
      const publicBytes = decodeWorkspaceEncryptionKey(key.publicEncryptionKey);
      if (key.encryptionKeyId !== workspaceAgentEncryptionKeyId(record.agentAddress, publicBytes)) throw invalid();
      if (key.privateEncryptionKey !== undefined) {
        if (typeof key.privateEncryptionKey !== 'string') throw invalid();
        const privateBytes = decodeWorkspaceEncryptionKey(key.privateEncryptionKey);
        const publicKeyBytes = deriveWorkspaceEncryptionPublicKey(privateBytes);
        if (encodeWorkspaceEncryptionKey(publicKeyBytes) !== key.publicEncryptionKey) throw invalid();
        if (!key.revokedAt) activePrivateKeys++;
      }
    }
    if (activePrivateKeys === 0) {
      unowned = refuse(
        'has no active encryption key whose private half is in the file, so the agent could not decrypt what '
        + 'peers encrypt to it',
        'Put the private half (privateEncryptionKey) of one of its active keys back into that entry, for example '
        + 'from a copy of this file that still has it',
      );
      throw unowned;
    }
    refreshDefaultEncryptionKeyView(record);
    for (const field of ['encryptionKeyAlgorithm', 'publicEncryptionKey', 'privateEncryptionKey', 'encryptionKeyProof'] as const) {
      if (entry[field] !== undefined && entry[field] !== record[field]) throw invalid();
    }
    return { record, needsKeystoreWrite };
  } catch {
    throw unowned ?? invalid();
  }
}

/** Only an explicit, still-pending registration can bypass default-wallet recovery. */
export function pendingAgentRegistrations(entries: Record<string, KeystoreEntry>, path: string): AgentKeyRecord[] {
  const records: AgentKeyRecord[] = [];
  for (const [address, entry] of Object.entries(entries)) {
    const pending = entry.pendingRegistration;
    if (!pending) continue;
    const { name, framework, mode, createdAt, publicKey } = pending;
    try {
      if (!entry.authToken?.trim() || new Date(createdAt).toISOString() !== createdAt) throw new Error();
      const agentAddress = ethers.computeAddress(publicKey);
      if (agentAddress.toLowerCase() !== address) throw new Error();
      if (mode === 'custodial') {
        if (!entry.privateKey || !entry.workspaceEncryptionKeys?.length) throw new Error();
        const { record } = agentFromPreservedKeystore(entry.privateKey, name, framework, entry, path);
        if (record.publicKey !== publicKey) throw new Error();
        records.push({ ...record, createdAt });
      } else {
        const keys = entry.workspaceEncryptionKeys ?? [];
        if (entry.privateKey || keys.some(k => !verifyWorkspaceEncryptionKeyBinding(
          agentAddress, k.encryptionKeyAlgorithm, k.publicEncryptionKey, k.encryptionKeyProof,
        ))) throw new Error();
        records.push({ name, framework, mode, publicKey, createdAt, agentAddress,
          authToken: entry.authToken, workspaceEncryptionKeys: keys });
      }
    } catch {
      throw new Error('Invalid pending agent registration in keystore. Restore the original credentials before starting.');
    }
  }
  return records;
}
