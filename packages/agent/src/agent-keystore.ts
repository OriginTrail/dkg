/**
 * Agent keystore — secp256k1 key management for DKG agents.
 *
 * Each agent has a secp256k1 keypair. The Ethereum address derived from the
 * public key is the agent's identity at every protocol layer: Working Memory,
 * Shared Working Memory, PUBLISH, VERIFY, and Context Graph membership.
 *
 * Two modes:
 * - **Custodial**: node generates and stores the key. The private key is
 *   returned once at registration and kept encrypted at rest.
 * - **Self-sovereign**: agent provides its public key. The node never sees
 *   the private key.
 */

import { ethers } from 'ethers';
import { randomBytes, createHash } from 'node:crypto';
import { withKeyedLocks } from '@origintrail-official/dkg-publisher';
import {
  WORKSPACE_AGENT_ENCRYPTION_KEY_ALGORITHM_X25519,
  computeWorkspaceAgentEncryptionKeyProofPayload,
  computeWorkspaceAgentEncryptionKeyRevocationPayload,
  decodeWorkspaceEncryptionKey,
  encodeWorkspaceEncryptionKey,
  generateWorkspaceRecipientEncryptionKey,
  workspaceAgentEncryptionKeyId,
} from '@origintrail-official/dkg-core';
import { agentKeyWallet } from './author-signer.js';
import { readAgentKeystoreFile, AgentKeystoreReadError, validKeystoreEntry } from './agent-keystore-file.js';
import { PrivateFileReplacedError, writePrivateJson } from './private-json-file.js';

/**
 * One workspace X25519 encryption key registered to a DKG agent.
 *
 * Each agent MAY hold multiple keys simultaneously. The wire format supports
 * encrypting to all live keys, so a daemon that only owns the private half of
 * one of them can still decrypt SWM gossip. Keys are retired via a wallet-signed
 * revocation (`revokedAt` + `revocationProof`); revoked entries stay in the
 * keystore so we can decrypt historical messages encrypted to them.
 */
export interface WorkspaceEncryptionKeyEntry {
  encryptionKeyAlgorithm: typeof WORKSPACE_AGENT_ENCRYPTION_KEY_ALGORITHM_X25519;
  encryptionKeyId: string;
  publicEncryptionKey: string;
  privateEncryptionKey?: string;
  encryptionKeyProof: string;
  createdAt: string;
  revokedAt?: string;
  revocationProof?: string;
  custodyAuthorization?: {
    enrollment: import('./encryption-key-enrollment.js').EncryptionKeyEnrollment;
    custodyProof: string;
  };
}

/**
 * On-disk per-agent keystore record (v2 shape). v1 records lack
 * `workspaceEncryptionKeys` but still have the legacy singular fields, which the
 * loader folds into the array via {@link migrateLegacyWorkspaceEncryptionFields}.
 * The singular fields stay populated alongside the array on every write so that
 * a daemon binary rolled back to v1 can still read the default key.
 */
export interface KeystoreEntry {
  /** Exists only until the first RDF write is acknowledged. */
  pendingRegistration?: Pick<AgentKeyRecord, 'name' | 'framework' | 'mode' | 'publicKey' | 'createdAt'>;
  authToken?: string;
  privateKey?: string;
  workspaceEncryptionKeys?: WorkspaceEncryptionKeyEntry[];
  encryptionKeyAlgorithm?: typeof WORKSPACE_AGENT_ENCRYPTION_KEY_ALGORITHM_X25519;
  publicEncryptionKey?: string;
  privateEncryptionKey?: string;
  encryptionKeyProof?: string;
}

export interface AgentKeyRecord {
  agentAddress: string;
  publicKey: string;
  privateKey?: string;
  /**
   * Canonical store of all encryption keys this agent has ever registered.
   * Default-key views below (`publicEncryptionKey`, `privateEncryptionKey`,
   * `encryptionKeyProof`, `encryptionKeyId`, `encryptionKeyAlgorithm`) are
   * derived from the first **active** entry and refreshed whenever this list
   * is mutated. Treat the singular fields as a convenience read; treat
   * `workspaceEncryptionKeys` as the source of truth.
   */
  workspaceEncryptionKeys: WorkspaceEncryptionKeyEntry[];
  encryptionKeyAlgorithm?: typeof WORKSPACE_AGENT_ENCRYPTION_KEY_ALGORITHM_X25519;
  publicEncryptionKey?: string;
  privateEncryptionKey?: string;
  encryptionKeyProof?: string;
  encryptionKeyId?: string;
  name: string;
  framework?: string;
  mode: 'custodial' | 'self-sovereign';
  authToken: string;
  createdAt: string;
}

/**
 * Generate a per-agent Bearer token.
 * Prefix `dkg_at_` makes it distinguishable from node-level tokens.
 */
export function generateAgentToken(): string {
  return `dkg_at_${randomBytes(32).toString('base64url')}`;
}

/**
 * One-way SHA-256 hash of an agent token for safe persistence.
 * The raw token is returned to the caller once at registration;
 * only this hash is stored in the triple store so SPARQL queries
 * never reveal bearer credentials.
 */
export function hashAgentToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/** The agent keystore of a node's data directory. */
export function agentKeystorePath(dataDir: string): string {
  return `${dataDir}/agent-keystore.json`;
}

/** Missing files are empty; unreadable or malformed preserved files fail closed. */
export async function readAgentKeystore(path: string): Promise<Record<string, KeystoreEntry>> {
  return readAgentKeystoreFile(path);
}

/**
 * Refuse a keystore that holds the private key of one of `payerAddresses`,
 * the accounts an external signer pays from: a payer never signs as an
 * agent, and a node that signs through an external signer must not sign with
 * a payer key itself. A node that used local wallets keeps its former
 * operational key here as its first agent's key, so turning that wallet into
 * a payer is caught before any agent loads. Entries without a key pass.
 */
export function assertKeystoreHoldsNoPayerKey(
  keystore: Readonly<Record<string, KeystoreEntry>>,
  payerAddresses: readonly string[],
  keystorePath: string,
): void {
  const payers = new Set(payerAddresses.map((address) => address.toLowerCase()));
  for (const [entryAddress, entry] of Object.entries(keystore)) {
    const privateKey = entry?.privateKey;
    if (typeof privateKey !== 'string' || privateKey === '') continue;
    let address = entryAddress;
    try {
      address = agentKeyWallet(privateKey).address;
    } catch {
      // A key that does not parse is checked by the address it is filed under.
    }
    if (!payers.has(address.toLowerCase())) continue;
    throw new Error(
      `${keystorePath} holds the private key of ${address}, which the external signer serves as a payer account, ` +
        'and a payer never signs as an agent. To keep it only as a payer, delete its entry from that file: the agent ' +
        'stays registered without a key, and author work then needs the token of an agent whose author key the ' +
        'external signer holds. To keep it as a local agent instead, stop serving it as a payer (chain.signer.addresses).',
    );
  }
}

/** One lock per keystore file. */
const keystoreWriteLocks = new Map<string, Promise<void>>();

/**
 * Add or replace `address`'s entry in the keystore file at `path`. The writes
 * to one file run one at a time, so concurrent registrations never drop each
 * other's entries in the read-modify-write. Each write replaces the whole file
 * atomically and owner-only ({@link writePrivateJson}), so a failed write or a
 * crash leaves the previous keystore whole, never a torn one that would stop
 * the next start.
 */
export function writeKeystoreEntry(path: string, address: string, entry: KeystoreEntry): Promise<void> {
  return withKeyedLocks(keystoreWriteLocks, [path], async () => {
    const existing = await readAgentKeystore(path);
    const prior = existing[address.toLowerCase()];
    // A rotation or revocation can follow a failed registration before restart.
    if (!entry.pendingRegistration && prior?.pendingRegistration && prior.authToken === entry.authToken) {
      entry = { ...entry, pendingRegistration: prior.pendingRegistration };
    }
    if (!validKeystoreEntry(entry)) throw new Error('Cannot save invalid agent credentials or registration metadata');
    existing[address.toLowerCase()] = entry;
    await writePrivateJson(path, existing);
  });
}

export async function acknowledgeAgentRegistration(path: string, record: AgentKeyRecord): Promise<void> {
  await withKeyedLocks(keystoreWriteLocks, [path], async () => {
    const existing = await readAgentKeystore(path);
    const entry = existing[record.agentAddress.toLowerCase()];
    if (!entry?.pendingRegistration || entry.authToken !== record.authToken) return;
    delete entry.pendingRegistration;
    await writePrivateJson(path, existing);
  });
}

const credentialMutations = new WeakMap<object, Map<string, Promise<void>>>();
/** Protect a single identity through RDF persistence. New registrations also reserve the unique name. */
export function withAgentCredentialMutation<T>(
  owner: object, address: string, mutate: () => Promise<T>, registrationName?: string,
): Promise<T> {
  let locks = credentialMutations.get(owner);
  if (!locks) { locks = new Map(); credentialMutations.set(owner, locks); }
  const keys = ['address:' + address.toLowerCase()];
  if (registrationName !== undefined) keys.push('name:' + registrationName);
  return withKeyedLocks(locks, keys, mutate);
}

/** A credential save is strict, including a sync failure after replacement. */
export async function saveAgentRecord(ksPath: string | null, record: AgentKeyRecord, registration = false): Promise<void> {
  if (!ksPath) throw new Error('Durable keystore is required');
  const defaultActive = activeWorkspaceEncryptionKeys(record)[0];
  const { name, framework, mode, publicKey, createdAt } = record;
  await writeKeystoreEntry(ksPath, record.agentAddress, {
    ...(registration ? { pendingRegistration: { name, framework, mode, publicKey, createdAt } } : {}),
    authToken: record.authToken,
    ...(record.privateKey ? { privateKey: record.privateKey } : {}),
    ...(record.workspaceEncryptionKeys.length
      ? { workspaceEncryptionKeys: record.workspaceEncryptionKeys.map((k) => ({ ...k })) }
      : {}),
    ...(defaultActive?.encryptionKeyAlgorithm ? { encryptionKeyAlgorithm: defaultActive.encryptionKeyAlgorithm } : {}),
    ...(defaultActive?.publicEncryptionKey ? { publicEncryptionKey: defaultActive.publicEncryptionKey } : {}),
    ...(defaultActive?.privateEncryptionKey ? { privateEncryptionKey: defaultActive.privateEncryptionKey } : {}),
    ...(defaultActive?.encryptionKeyProof ? { encryptionKeyProof: defaultActive.encryptionKeyProof } : {}),
  });
}

/** A legacy migration can be deferred, but must not replace the RDF token after a failed save. */
export async function trySaveAgentRecord(ksPath: string | null, record: AgentKeyRecord): Promise<boolean> {
  if (!ksPath) return false;
  try {
    await saveAgentRecord(ksPath, record);
    return true;
  } catch (error) {
    if (error instanceof AgentKeystoreReadError || error instanceof PrivateFileReplacedError) throw error;
    return false;
  }
}

/** Throws when `name` is already the name of one of `agents` (agent names are unique on a node). */
export function assertAgentNameFree(agents: Iterable<AgentKeyRecord>, name: string): void {
  for (const existing of agents) {
    if (existing.name === name) throw new Error(`Agent name "${name}" already registered on this node`);
  }
}

/**
 * Generate a custodial agent keypair.
 * Returns the full key material (private key included).
 */
export function generateCustodialAgent(name: string, framework?: string): AgentKeyRecord {
  const record = createCustodialAgentRecord(ethers.Wallet.createRandom().privateKey, name, framework);
  mintCustodialWorkspaceEncryptionKey(record);
  return record;
}

/**
 * Register a self-sovereign agent from a provided public key.
 * The node never has the private key.
 */
export function registerSelfSovereignAgent(
  name: string,
  publicKey: string,
  framework?: string,
  workspaceEncryption?: {
    encryptionKeyAlgorithm: typeof WORKSPACE_AGENT_ENCRYPTION_KEY_ALGORITHM_X25519;
    publicEncryptionKey: string;
    encryptionKeyProof: string;
  },
): AgentKeyRecord {
  const address = ethers.computeAddress(publicKey);
  const record: AgentKeyRecord = {
    agentAddress: address,
    publicKey,
    workspaceEncryptionKeys: [],
    name,
    framework,
    mode: 'self-sovereign',
    authToken: generateAgentToken(),
    createdAt: new Date().toISOString(),
  };
  if (workspaceEncryption) {
    attachVerifiedWorkspaceEncryptionPublicKey(record, workspaceEncryption);
  }
  return record;
}

/**
 * Derive an agent identity from an existing EVM private key
 * (used for backward-compatible auto-registration of the default "owner" agent
 * from the node's first operational wallet).
 */
export function agentFromPrivateKey(
  privateKey: string,
  name: string,
  framework?: string,
): AgentKeyRecord {
  const record = createCustodialAgentRecord(privateKey, name, framework);
  mintCustodialWorkspaceEncryptionKey(record);
  return record;
}

/** Shared wallet-derived identity; restoring credentials must not mint new secrets. */
export function createCustodialAgentRecord(
  privateKey: string, name: string, framework?: string, authToken = generateAgentToken(), createdAt = new Date().toISOString(),
): AgentKeyRecord {
  const wallet = agentKeyWallet(privateKey);
  return {
    agentAddress: wallet.address,
    publicKey: wallet.signingKey.publicKey,
    privateKey,
    workspaceEncryptionKeys: [],
    name, framework, mode: 'custodial', authToken, createdAt,
  };
}

/**
 * Ensure the record has at least one active workspace encryption key. Returns
 * `true` if a new key was minted (caller should re-persist + re-publish profile).
 */
export function ensureWorkspaceEncryptionKey(record: AgentKeyRecord): boolean {
  if (record.workspaceEncryptionKeys.some((entry) => !entry.revokedAt)) {
    refreshDefaultEncryptionKeyView(record);
    return false;
  }
  if (record.mode !== 'custodial' || !record.privateKey) {
    refreshDefaultEncryptionKeyView(record);
    return false;
  }
  mintCustodialWorkspaceEncryptionKey(record);
  return true;
}

/**
 * Mint a fresh workspace encryption keypair for a custodial agent and append
 * it (already wallet-signed) to `workspaceEncryptionKeys`. Returns the new
 * entry so callers can publish a new profile / emit triples for just this key.
 */
export function appendCustodialWorkspaceEncryptionKey(
  record: AgentKeyRecord,
): WorkspaceEncryptionKeyEntry {
  if (record.mode !== 'custodial' || !record.privateKey) {
    throw new Error(`Cannot mint encryption key for non-custodial agent ${record.agentAddress}`);
  }
  return mintCustodialWorkspaceEncryptionKey(record);
}

/**
 * Mark a specific encryption key as revoked. Requires the agent's wallet
 * private key (so it must be a custodial agent — self-sovereign callers sign
 * the revocation themselves and call {@link attachRevocationToWorkspaceEncryptionKey}).
 * Idempotent: if the key is already revoked, returns the existing entry without
 * re-signing.
 */
export function revokeCustodialWorkspaceEncryptionKey(
  record: AgentKeyRecord,
  keyId: string,
): WorkspaceEncryptionKeyEntry {
  if (record.mode !== 'custodial' || !record.privateKey) {
    throw new Error(`Cannot revoke encryption key on non-custodial agent ${record.agentAddress}`);
  }
  const entry = record.workspaceEncryptionKeys.find((k) => k.encryptionKeyId === keyId);
  if (!entry) {
    throw new Error(`Encryption key ${keyId} not found for agent ${record.agentAddress}`);
  }
  if (entry.revokedAt && entry.revocationProof) return entry;
  const revokedAt = new Date().toISOString();
  const publicKeyBytes = decodeWorkspaceEncryptionKey(entry.publicEncryptionKey);
  const payload = computeWorkspaceAgentEncryptionKeyRevocationPayload({
    agentAddress: ethers.getAddress(record.agentAddress),
    encryptionKeyAlgorithm: WORKSPACE_AGENT_ENCRYPTION_KEY_ALGORITHM_X25519,
    publicKeyBytes,
    revokedAt,
  });
  const wallet = new ethers.Wallet(record.privateKey);
  entry.revokedAt = revokedAt;
  entry.revocationProof = wallet.signingKey.sign(ethers.hashMessage(payload)).serialized;
  refreshDefaultEncryptionKeyView(record);
  return entry;
}

/** Validate a signed revocation without changing the record or its default key. */
export function assertWorkspaceEncryptionKeyRevocation(
  agentAddress: string, entry: WorkspaceEncryptionKeyEntry, revokedAt: string, revocationProof: string,
): void {
  const publicKeyBytes = decodeWorkspaceEncryptionKey(entry.publicEncryptionKey);
  const payload = computeWorkspaceAgentEncryptionKeyRevocationPayload({
    agentAddress: ethers.getAddress(agentAddress),
    encryptionKeyAlgorithm: WORKSPACE_AGENT_ENCRYPTION_KEY_ALGORITHM_X25519,
    publicKeyBytes,
    revokedAt,
  });
  const recovered = ethers.verifyMessage(payload, revocationProof);
  if (recovered.toLowerCase() !== agentAddress.toLowerCase()) {
    throw new Error(`Revocation proof for ${entry.encryptionKeyId} did not recover agent address ${agentAddress}`);
  }
}

/**
 * Attach a pre-computed wallet-signed revocation to an existing entry (used by
 * self-sovereign agents whose wallet lives outside this node). Verifies the
 * proof against the agent's address before mutating the record.
 */
export function attachRevocationToWorkspaceEncryptionKey(
  record: AgentKeyRecord,
  keyId: string,
  revokedAt: string,
  revocationProof: string,
): WorkspaceEncryptionKeyEntry {
  const entry = record.workspaceEncryptionKeys.find((k) => k.encryptionKeyId === keyId);
  if (!entry) {
    throw new Error(`Encryption key ${keyId} not found for agent ${record.agentAddress}`);
  }
  assertWorkspaceEncryptionKeyRevocation(record.agentAddress, entry, revokedAt, revocationProof);
  entry.revokedAt = revokedAt;
  entry.revocationProof = revocationProof;
  refreshDefaultEncryptionKeyView(record);
  return entry;
}

/**
 * Sign a fresh workspace encryption key with the agent's wallet and return the
 * components needed to store the proof on disk / on the registry. Kept as a
 * standalone helper for symmetry with {@link verifyWorkspaceEncryptionKeyBinding}
 * (callers in tests + the daemon use it).
 */
export function signWorkspaceEncryptionKey(
  agentAddress: string,
  privateKey: string,
  publicEncryptionKey: string,
): { encryptionKeyProof: string; encryptionKeyId: string } {
  const publicKeyBytes = decodeWorkspaceEncryptionKey(publicEncryptionKey);
  const payload = computeWorkspaceAgentEncryptionKeyProofPayload({
    agentAddress: ethers.getAddress(agentAddress),
    encryptionKeyAlgorithm: WORKSPACE_AGENT_ENCRYPTION_KEY_ALGORITHM_X25519,
    publicKeyBytes,
  });
  const wallet = new ethers.Wallet(privateKey);
  const proof = wallet.signingKey.sign(ethers.hashMessage(payload)).serialized;
  return {
    encryptionKeyProof: proof,
    encryptionKeyId: workspaceAgentEncryptionKeyId(ethers.getAddress(agentAddress), publicKeyBytes),
  };
}

export function verifyWorkspaceEncryptionKeyBinding(
  agentAddress: string,
  encryptionKeyAlgorithm: string,
  publicEncryptionKey: string,
  encryptionKeyProof: string,
): boolean {
  if (encryptionKeyAlgorithm !== WORKSPACE_AGENT_ENCRYPTION_KEY_ALGORITHM_X25519) {
    return false;
  }
  const checksum = ethers.getAddress(agentAddress);
  const publicKeyBytes = decodeWorkspaceEncryptionKey(publicEncryptionKey);
  const payload = computeWorkspaceAgentEncryptionKeyProofPayload({
    agentAddress: checksum,
    encryptionKeyAlgorithm: WORKSPACE_AGENT_ENCRYPTION_KEY_ALGORITHM_X25519,
    publicKeyBytes,
  });
  const recovered = ethers.verifyMessage(payload, encryptionKeyProof);
  return recovered.toLowerCase() === checksum.toLowerCase();
}

/**
 * Backfill `workspaceEncryptionKeys` from the legacy singular fields. Used by
 * the keystore v1->v2 migration in {@link DKGAgent.loadKeystore} and by tests
 * that hand-construct records from older fixtures. Idempotent and no-op when
 * the singular view is incomplete or already mirrored in the array.
 */
export function migrateLegacyWorkspaceEncryptionFields(record: AgentKeyRecord): void {
  if (!record.workspaceEncryptionKeys) {
    record.workspaceEncryptionKeys = [];
  }
  const algorithm = record.encryptionKeyAlgorithm;
  const publicEncryptionKey = record.publicEncryptionKey;
  const encryptionKeyProof = record.encryptionKeyProof;
  if (!algorithm || !publicEncryptionKey || !encryptionKeyProof) {
    refreshDefaultEncryptionKeyView(record);
    return;
  }
  let encryptionKeyId = record.encryptionKeyId;
  if (!encryptionKeyId) {
    try {
      encryptionKeyId = workspaceAgentEncryptionKeyId(
        ethers.getAddress(record.agentAddress),
        decodeWorkspaceEncryptionKey(publicEncryptionKey),
      );
    } catch {
      refreshDefaultEncryptionKeyView(record);
      return;
    }
  }
  if (record.workspaceEncryptionKeys.some((k) => k.encryptionKeyId === encryptionKeyId)) {
    refreshDefaultEncryptionKeyView(record);
    return;
  }
  record.workspaceEncryptionKeys.push({
    encryptionKeyAlgorithm: algorithm,
    encryptionKeyId,
    publicEncryptionKey,
    privateEncryptionKey: record.privateEncryptionKey,
    encryptionKeyProof,
    createdAt: record.createdAt || new Date().toISOString(),
  });
  refreshDefaultEncryptionKeyView(record);
}

/** All non-revoked encryption keys for this agent, oldest-first. */
export function activeWorkspaceEncryptionKeys(record: AgentKeyRecord): WorkspaceEncryptionKeyEntry[] {
  return record.workspaceEncryptionKeys.filter((k) => !k.revokedAt);
}

/**
 * Refresh the singular-field "default-key view" so existing call sites that
 * still read `record.publicEncryptionKey` etc see the first ACTIVE entry.
 * Always call this after appending, revoking, or re-loading the array.
 */
export function refreshDefaultEncryptionKeyView(record: AgentKeyRecord): void {
  const active = activeWorkspaceEncryptionKeys(record)[0];
  if (active) {
    record.encryptionKeyAlgorithm = active.encryptionKeyAlgorithm;
    record.publicEncryptionKey = active.publicEncryptionKey;
    record.privateEncryptionKey = active.privateEncryptionKey;
    record.encryptionKeyProof = active.encryptionKeyProof;
    record.encryptionKeyId = active.encryptionKeyId;
  } else {
    record.encryptionKeyAlgorithm = undefined;
    record.publicEncryptionKey = undefined;
    record.privateEncryptionKey = undefined;
    record.encryptionKeyProof = undefined;
    record.encryptionKeyId = undefined;
  }
}

function mintCustodialWorkspaceEncryptionKey(record: AgentKeyRecord): WorkspaceEncryptionKeyEntry {
  if (!record.privateKey) {
    throw new Error(`Cannot mint encryption key without a custodial wallet for agent ${record.agentAddress}`);
  }
  const recipientKey = generateWorkspaceRecipientEncryptionKey(
    `did:dkg:agent:${record.agentAddress}`,
    `did:dkg:agent:${record.agentAddress}#workspace-x25519`,
  );
  const publicEncryptionKey = encodeWorkspaceEncryptionKey(recipientKey.publicKeyBytes!);
  const privateEncryptionKey = encodeWorkspaceEncryptionKey(recipientKey.privateKeyBytes!);
  const { encryptionKeyProof, encryptionKeyId } = signWorkspaceEncryptionKey(
    record.agentAddress,
    record.privateKey,
    publicEncryptionKey,
  );
  const entry: WorkspaceEncryptionKeyEntry = {
    encryptionKeyAlgorithm: WORKSPACE_AGENT_ENCRYPTION_KEY_ALGORITHM_X25519,
    encryptionKeyId,
    publicEncryptionKey,
    privateEncryptionKey,
    encryptionKeyProof,
    createdAt: new Date().toISOString(),
  };
  record.workspaceEncryptionKeys.push(entry);
  refreshDefaultEncryptionKeyView(record);
  return entry;
}

function attachVerifiedWorkspaceEncryptionPublicKey(
  record: AgentKeyRecord,
  workspaceEncryption: {
    encryptionKeyAlgorithm: typeof WORKSPACE_AGENT_ENCRYPTION_KEY_ALGORITHM_X25519;
    publicEncryptionKey: string;
    encryptionKeyProof: string;
  },
): void {
  if (!verifyWorkspaceEncryptionKeyBinding(
    record.agentAddress,
    workspaceEncryption.encryptionKeyAlgorithm,
    workspaceEncryption.publicEncryptionKey,
    workspaceEncryption.encryptionKeyProof,
  )) {
    throw new Error(`Invalid workspace encryption key proof for agent ${record.agentAddress}`);
  }
  const publicKeyBytes = decodeWorkspaceEncryptionKey(workspaceEncryption.publicEncryptionKey);
  const encryptionKeyId = workspaceAgentEncryptionKeyId(record.agentAddress, publicKeyBytes);
  if (!record.workspaceEncryptionKeys.some((k) => k.encryptionKeyId === encryptionKeyId)) {
    record.workspaceEncryptionKeys.push({
      encryptionKeyAlgorithm: workspaceEncryption.encryptionKeyAlgorithm,
      encryptionKeyId,
      publicEncryptionKey: workspaceEncryption.publicEncryptionKey,
      encryptionKeyProof: workspaceEncryption.encryptionKeyProof,
      createdAt: new Date().toISOString(),
    });
  }
  refreshDefaultEncryptionKeyView(record);
}
