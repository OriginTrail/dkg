// SPDX-License-Identifier: Apache-2.0
//
// A node that cannot settle its authority over a private graph yet (its member
// roster cannot be read from the chain, say) answers a member's root write from
// its legacy-apply gate with `null`: declined for now. The handler declines such
// a write before decrypting it, as retryable, and stores nothing, so that its
// sender can offer the same bytes again. Once the gate admits the root scope,
// the write offered again is applied. Before, the handler took `null` like
// `false` and declined the write for good: its sender dropped it, and the node
// never got it. A refusal for good still declines for good, and so does a
// refusal for now that comes only after decryption.
import { beforeEach, describe, expect, it } from 'vitest';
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
  encodeEncryptedWorkspacePayload,
  encodeGossipEnvelope,
  encryptWorkspacePayload,
  generateWorkspaceRecipientEncryptionKey,
  GOSSIP_ENVELOPE_VERSION,
  GOSSIP_TYPE_WORKSPACE_PUBLISH,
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

/** A member's root write: signed by the member's agent, encrypted to the receiver's recipient key. */
async function memberRootShare(
  author: ethers.BaseWallet,
  recipientKey: WorkspaceRecipientEncryptionKey,
  operationId: string,
): Promise<Uint8Array> {
  const raw = encodeRootlessWorkspaceRequest({
    contextGraphId: CONTEXT_GRAPH_ID,
    nquads: new TextEncoder().encode(
      `<${ENTITY}> <http://schema.org/name> "Member root write" <${DATA_GRAPH}> .`,
    ),
    publisherPeerId: AUTHOR_PEER_ID,
    shareOperationId: operationId,
    timestampMs: Date.now(),
  });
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
  const timestamp = new Date().toISOString();
  const signature = await author.signMessage(computeGossipSigningPayload(
    GOSSIP_TYPE_WORKSPACE_PUBLISH,
    CONTEXT_GRAPH_ID,
    timestamp,
    encrypted,
  ));
  return encodeGossipEnvelope({
    version: GOSSIP_ENVELOPE_VERSION,
    type: GOSSIP_TYPE_WORKSPACE_PUBLISH,
    contextGraphId: CONTEXT_GRAPH_ID,
    agentAddress: author.address,
    timestamp,
    signature: ethers.getBytes(signature),
    payload: encrypted,
  });
}

async function storedRootWrites(): Promise<number> {
  const result = await store.query(
    `SELECT ?o WHERE { GRAPH ?g { <${ENTITY}> <http://schema.org/name> ?o } `
      + `FILTER(STRSTARTS(STR(?g), "${WORKSPACE_GRAPH}/")) }`,
  );
  return result.type === 'bindings' ? result.bindings.length : -1;
}

/** A receiver of a private graph whose members are `author` and `receiver`, gated by `gate`. */
async function privateGraphReceiver(gate: (subGraphName: string | null) => Decision) {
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
    workspaceRecipientPrivateKeys: () => [recipientKey],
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
