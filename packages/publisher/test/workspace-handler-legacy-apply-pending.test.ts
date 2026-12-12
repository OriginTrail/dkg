// SPDX-License-Identifier: Apache-2.0
//
// A node that cannot settle its authority over a private graph yet (its member
// roster cannot be read from the chain, say) answers a member's root write from
// its legacy-apply gate with `null`: declined for now. The handler declines such
// a write before decrypting it, as retryable, and stores nothing, so that its
// sender can offer the same bytes again: under Sender Key, decrypting it would
// use up the receiver's state for it. Once the gate admits the root scope, the
// write offered again is applied. Before, the handler took `null` like
// `false` and declined the write for good: its sender dropped it, and the node
// never got it. A refusal for good still declines for good, and so does a
// refusal for now that comes only after decryption.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import {
  TypedEventBus,
  computeGossipSigningPayload,
  contextGraphDataUri,
  contextGraphMetaUri,
  contextGraphSharedMemoryUri,
  DKG_ONTOLOGY,
  decodeWorkspacePublishRequest,
  decryptSwmSenderKeyMessage,
  encodeEncryptedWorkspacePayload,
  encodeGossipEnvelope,
  encodeSwmSenderKeyMessage,
  encryptSwmSenderKeyMessage,
  encryptWorkspacePayload,
  generateEd25519Keypair,
  generateSwmSenderChainKey,
  generateWorkspaceRecipientEncryptionKey,
  GOSSIP_ENVELOPE_VERSION,
  GOSSIP_TYPE_WORKSPACE_PUBLISH,
  type Ed25519Keypair,
  type SwmSenderKeyMessageMsg,
  type WorkspaceRecipientEncryptionKey,
} from '@origintrail-official/dkg-core';
import { SharedMemoryHandler } from '../src/index.js';
import { encodeRootlessWorkspaceRequest } from './_helpers/rootless-workspace.js';

const CONTEXT_GRAPH_ID = 'workspace-handler-legacy-apply-pending';
const DATA_GRAPH = contextGraphDataUri(CONTEXT_GRAPH_ID);
const META_GRAPH = contextGraphMetaUri(CONTEXT_GRAPH_ID);
const WORKSPACE_GRAPH = contextGraphSharedMemoryUri(CONTEXT_GRAPH_ID);
const ENTITY = 'urn:test:workspace-handler-legacy-apply-pending';
const AUTHOR_PEER_ID = '12D3KooWLegacyApplyPendingAuthor';

type Decision = boolean | null;

let store: OxigraphStore;

/** A member's root write, before it is encrypted. */
function memberRootWrite(operationId: string): Uint8Array {
  return encodeRootlessWorkspaceRequest({
    contextGraphId: CONTEXT_GRAPH_ID,
    nquads: new TextEncoder().encode(
      `<${ENTITY}> <http://schema.org/name> "Member root write" <${DATA_GRAPH}> .`,
    ),
    publisherPeerId: AUTHOR_PEER_ID,
    shareOperationId: operationId,
    timestampMs: Date.now(),
  });
}

/** `payload` in an envelope signed by the member's agent. */
async function signedBy(author: ethers.BaseWallet, payload: Uint8Array): Promise<Uint8Array> {
  const timestamp = new Date().toISOString();
  const signature = await author.signMessage(computeGossipSigningPayload(
    GOSSIP_TYPE_WORKSPACE_PUBLISH,
    CONTEXT_GRAPH_ID,
    timestamp,
    payload,
  ));
  return encodeGossipEnvelope({
    version: GOSSIP_ENVELOPE_VERSION,
    type: GOSSIP_TYPE_WORKSPACE_PUBLISH,
    contextGraphId: CONTEXT_GRAPH_ID,
    agentAddress: author.address,
    timestamp,
    signature: ethers.getBytes(signature),
    payload,
  });
}

/** A member's root write: signed by the member's agent, encrypted to the receiver's recipient key. */
async function memberRootShare(
  author: ethers.BaseWallet,
  recipientKey: WorkspaceRecipientEncryptionKey,
  operationId: string,
): Promise<Uint8Array> {
  const raw = memberRootWrite(operationId);
  const request = decodeWorkspacePublishRequest(raw);
  const encrypted = encodeEncryptedWorkspacePayload(await encryptWorkspacePayload({
    contextGraphId: CONTEXT_GRAPH_ID,
    senderIdentity: `did:dkg:agent:${author.address}`,
    operationId: request.operationId || request.shareOperationId,
    shareOperationId: request.shareOperationId,
    timestampMs: request.timestampMs,
    subGraphName: request.subGraphName,
    plaintext: raw,
    recipients: [recipientKey],
  }));
  return signedBy(author, encrypted);
}

/** A member's Sender Key epoch: the chain key its messages start from, and its signing key. */
interface SenderKeyEpoch {
  readonly chainKey: Uint8Array;
  readonly signing: Ed25519Keypair;
}

/** A member's root write as the first message of its Sender Key epoch, signed by the member's agent. */
async function memberRootSenderKeyShare(author: ethers.BaseWallet, epoch: SenderKeyEpoch, operationId: string) {
  const { message } = await encryptSwmSenderKeyMessage({
    chainKey: epoch.chainKey,
    plaintext: memberRootWrite(operationId),
    senderSigningSecretKey: epoch.signing.secretKey,
    contextGraphId: CONTEXT_GRAPH_ID,
    senderAgentAddress: author.address,
    epochId: 'epoch-legacy-apply-pending',
    membershipHash: 'sha256:legacy-apply-pending-members',
    messageIndex: 0,
  });
  return { message, wire: await signedBy(author, encodeSwmSenderKeyMessage(message)) };
}

/**
 * The receiver's state for a member's Sender Key epoch. Decrypting a message
 * moves its chain key on, so the state opens each message once.
 */
function senderKeyReceiver(epoch: SenderKeyEpoch) {
  let chainKey = epoch.chainKey;
  return vi.fn(async (message: SwmSenderKeyMessageMsg): Promise<Uint8Array> => {
    const opened = await decryptSwmSenderKeyMessage({ chainKey, message, senderSigningPublicKey: epoch.signing.publicKey });
    chainKey = opened.nextChainKey;
    return opened.plaintext;
  });
}

async function storedRootWrites(): Promise<number> {
  const result = await store.query(
    `SELECT ?o WHERE { GRAPH ?g { <${ENTITY}> <http://schema.org/name> ?o } `
      + `FILTER(STRSTARTS(STR(?g), "${WORKSPACE_GRAPH}/")) }`,
  );
  return result.type === 'bindings' ? result.bindings.length : -1;
}

/**
 * A receiver of a private graph whose members are `author` and `receiver`,
 * gated by `gate`. With `senderKeys`, it decrypts writes with that Sender Key
 * state instead of its recipient key.
 */
async function privateGraphReceiver(
  gate: (subGraphName: string | null) => Decision,
  senderKeys?: (message: SwmSenderKeyMessageMsg) => Promise<Uint8Array>,
) {
  const author = ethers.Wallet.createRandom();
  const receiver = ethers.Wallet.createRandom();
  const recipientKey = generateWorkspaceRecipientEncryptionKey(
    `did:dkg:agent:${receiver.address}`,
    `did:dkg:agent:${receiver.address}#test-x25519`,
  );
  await store.insert([
    { subject: DATA_GRAPH, predicate: DKG_ONTOLOGY.DKG_ACCESS_POLICY, object: '"private"', graph: META_GRAPH },
    { subject: DATA_GRAPH, predicate: DKG_ONTOLOGY.DKG_ALLOWED_AGENT, object: `"${author.address}"`, graph: META_GRAPH },
    { subject: DATA_GRAPH, predicate: DKG_ONTOLOGY.DKG_ALLOWED_AGENT, object: `"${receiver.address}"`, graph: META_GRAPH },
  ]);
  const handler = new SharedMemoryHandler(store, new TypedEventBus(), {
    sharedMemoryOwnedEntities: new Map(),
    localAgentAddresses: () => [receiver.address],
    ...(senderKeys === undefined
      ? { workspaceRecipientPrivateKeys: () => [recipientKey] }
      : { workspaceSenderKeyDecryptor: senderKeys }),
    legacyApplyAllowedOracle: (_contextGraphId, subGraphName) => gate(subGraphName),
  });
  return { author, recipientKey, handler };
}

describe('SharedMemoryHandler: a root write declined for now', () => {
  beforeEach(() => {
    store = new OxigraphStore();
  });

  it('is declined before decryption as retryable, and the same bytes apply once the gate admits the root scope', async () => {
    let rootDecision: Decision = null;
    const { author, recipientKey, handler } = await privateGraphReceiver(
      (subGraphName) => (subGraphName === null ? rootDecision : true),
    );
    const share = await memberRootShare(author, recipientKey, 'legacy-apply-pending-1');

    await expect(handler.handle(share, AUTHOR_PEER_ID)).resolves.toMatchObject({
      applied: false,
      retryable: true,
      reason: expect.stringContaining('waits until this node settles its authority over the graph'),
    });
    expect(await storedRootWrites()).toBe(0);

    // The node's authority settled with the root scope on the member lane: the
    // write its sender offers again is the same bytes, and it applies.
    rootDecision = true;
    await expect(handler.handle(share, AUTHOR_PEER_ID)).resolves.toMatchObject({ applied: true });
    expect(await storedRootWrites()).toBe(1);
  });

  it('leaves the Sender Key state untouched while declined for now, so the same bytes decrypt and apply once admitted', async () => {
    let rootDecision: Decision = null;
    const epoch: SenderKeyEpoch = { chainKey: generateSwmSenderChainKey(), signing: await generateEd25519Keypair() };
    const senderKeys = senderKeyReceiver(epoch);
    const { author, handler } = await privateGraphReceiver(
      (subGraphName) => (subGraphName === null ? rootDecision : true),
      senderKeys,
    );
    const share = await memberRootSenderKeyShare(author, epoch, 'legacy-apply-pending-sender-key');

    await expect(handler.handle(share.wire, AUTHOR_PEER_ID)).resolves.toMatchObject({
      applied: false,
      retryable: true,
      reason: expect.stringContaining('waits until this node settles its authority over the graph'),
    });
    expect(senderKeys).not.toHaveBeenCalled();
    expect(await storedRootWrites()).toBe(0);

    rootDecision = true;
    await expect(handler.handle(share.wire, AUTHOR_PEER_ID)).resolves.toMatchObject({ applied: true });
    expect(senderKeys).toHaveBeenCalledTimes(1);
    expect(await storedRootWrites()).toBe(1);
    // The state opens a message once: had the first offer decrypted the write,
    // the write offered again could not have been read.
    await expect(senderKeys(share.message)).rejects.toThrow('does not match ratchet state');
  });

  it('is declined for good once the gate settles on a refusal, and when only the check after decryption declines for now', async () => {
    let rootDecision: Decision = null;
    const { author, recipientKey, handler } = await privateGraphReceiver(
      (subGraphName) => (subGraphName === null ? rootDecision : true),
    );
    const share = await memberRootShare(author, recipientKey, 'legacy-apply-pending-2');
    await expect(handler.handle(share, AUTHOR_PEER_ID)).resolves.toMatchObject({
      applied: false,
      retryable: true,
    });

    // The node's catalog owns the root scope now: offered again, the write is
    // declined for good, and its sender stops.
    rootDecision = false;
    await expect(handler.handle(share, AUTHOR_PEER_ID)).resolves.toMatchObject({
      applied: false,
      retryable: false,
      reason: expect.stringContaining('not authoritative for root scope'),
    });

    // Admitted before decryption, but declined for now at the last check
    // before the write: a decrypted write could not be read again when
    // offered again, so this decline is for good as well.
    const answers: Decision[] = [true, null];
    const late = await privateGraphReceiver(
      (subGraphName) => (subGraphName === null ? (answers.shift() ?? null) : true),
    );
    await expect(late.handler.handle(
      await memberRootShare(late.author, late.recipientKey, 'legacy-apply-pending-3'),
      AUTHOR_PEER_ID,
    )).resolves.toMatchObject({
      applied: false,
      retryable: false,
      reason: expect.stringContaining('not authoritative for root scope'),
    });
    expect(answers).toEqual([]);
    expect(await storedRootWrites()).toBe(0);
  });
});
