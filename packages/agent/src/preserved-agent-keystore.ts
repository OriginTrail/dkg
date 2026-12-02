// SPDX-License-Identifier: Apache-2.0
import { ethers } from 'ethers';
import { agentKeyWallet } from './author-signer.js';
import {
  computeWorkspaceAgentEncryptionKeyRevocationPayload, decodeWorkspaceEncryptionKey,
  encodeWorkspaceEncryptionKey, generateWorkspaceRecipientEncryptionKey, workspaceAgentEncryptionKeyId,
} from '@origintrail-official/dkg-core';
import {
  createCustodialAgentRecord, ensureWorkspaceEncryptionKey, migrateLegacyWorkspaceEncryptionFields,
  refreshDefaultEncryptionKeyView, verifyWorkspaceEncryptionKeyBinding,
  type AgentKeyRecord, type KeystoreEntry,
} from './agent-keystore.js';

/** Rehydrate a custodial default agent when its RDF store was deliberately reset. */
export function agentFromPreservedKeystore(
  operationalPrivateKey: string,
  name: string,
  framework: string | undefined,
  entry: KeystoreEntry,
): { record: AgentKeyRecord; needsKeystoreWrite: boolean } {
  const invalid = () => new Error('Preserved default-agent keystore is invalid');
  try {
    const operational = agentKeyWallet(operationalPrivateKey);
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
    } else {
      refreshDefaultEncryptionKeyView(record);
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
        // Re-verify historical revocations rather than reviving or discarding them.
        const payload = computeWorkspaceAgentEncryptionKeyRevocationPayload({
          agentAddress: record.agentAddress, encryptionKeyAlgorithm: key.encryptionKeyAlgorithm,
          publicKeyBytes: decodeWorkspaceEncryptionKey(key.publicEncryptionKey), revokedAt: key.revokedAt,
        });
        if (ethers.verifyMessage(payload, key.revocationProof).toLowerCase() !== record.agentAddress.toLowerCase()) throw invalid();
      }
      const publicBytes = decodeWorkspaceEncryptionKey(key.publicEncryptionKey);
      if (key.encryptionKeyId !== workspaceAgentEncryptionKeyId(record.agentAddress, publicBytes)) throw invalid();
      if (key.privateEncryptionKey !== undefined) {
        if (typeof key.privateEncryptionKey !== 'string') throw invalid();
        const privateBytes = decodeWorkspaceEncryptionKey(key.privateEncryptionKey);
        const derived = generateWorkspaceRecipientEncryptionKey(
          `did:dkg:agent:${record.agentAddress}`, key.encryptionKeyId,
          () => privateBytes,
        );
        if (encodeWorkspaceEncryptionKey(derived.publicKeyBytes!) !== key.publicEncryptionKey) throw invalid();
        if (!key.revokedAt) activePrivateKeys++;
      }
    }
    if (activePrivateKeys === 0) throw invalid();
    for (const field of ['encryptionKeyAlgorithm', 'publicEncryptionKey', 'privateEncryptionKey', 'encryptionKeyProof'] as const) {
      if (entry[field] !== undefined && entry[field] !== record[field]) throw invalid();
    }
    return { record, needsKeystoreWrite };
  } catch {
    throw invalid();
  }
}

