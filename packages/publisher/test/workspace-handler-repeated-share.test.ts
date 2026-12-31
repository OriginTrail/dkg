// SPDX-License-Identifier: Apache-2.0
//
// The receiver of Sender Key messages answers for a share it applied before
// without opening it again, so the checks of the peer that delivers it, which
// come with the write, do not run. The handler makes them for that answer.
import { describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import {
  TypedEventBus, computeGossipSigningPayload, contextGraphDataUri, contextGraphMetaUri, encodeGossipEnvelope,
  encodeSwmSenderKeyMessage, encryptSwmSenderKeyMessage, generateEd25519Keypair, generateSwmSenderChainKey,
  DKG_ONTOLOGY, GOSSIP_ENVELOPE_VERSION, GOSSIP_TYPE_WORKSPACE_PUBLISH,
} from '@origintrail-official/dkg-core';
import { SharedMemoryHandler, type SharedMemoryApplyOutcome } from '../src/index.js';

const CG = 'workspace-handler-repeated-share';
const PUBLISHER = '12D3KooWRepeatedSharePublisher';
const OTHER = '12D3KooWRepeatedShareOther';

async function repeatDeliveredBy(fromPeerId: string, options: { allowedPeer?: string; trustedReplay?: boolean } = {}) {
  const store = new OxigraphStore();
  const author = ethers.Wallet.createRandom();
  const fact = (predicate: string, object: string) => ({
    subject: contextGraphDataUri(CG), predicate, object: `"${object}"`, graph: contextGraphMetaUri(CG),
  });
  await store.insert([
    fact(DKG_ONTOLOGY.DKG_ALLOWED_AGENT, author.address),
    ...(options.allowedPeer ? [fact(DKG_ONTOLOGY.DKG_ALLOWED_PEER, options.allowedPeer)] : []),
  ]);
  const { message } = await encryptSwmSenderKeyMessage({
    chainKey: generateSwmSenderChainKey(), plaintext: new Uint8Array([1]), contextGraphId: CG,
    senderSigningSecretKey: (await generateEd25519Keypair()).secretKey, senderAgentAddress: author.address,
    epochId: 'epoch-repeated', membershipHash: 'sha256:repeated-members', messageIndex: 0,
  });
  const payload = encodeSwmSenderKeyMessage(message);
  const timestamp = new Date().toISOString();
  const wire = encodeGossipEnvelope({
    version: GOSSIP_ENVELOPE_VERSION, type: GOSSIP_TYPE_WORKSPACE_PUBLISH, contextGraphId: CG, payload, timestamp,
    agentAddress: author.address,
    signature: ethers.getBytes(await author.signMessage(
      computeGossipSigningPayload(GOSSIP_TYPE_WORKSPACE_PUBLISH, CG, timestamp, payload),
    )),
  });
  const done: SharedMemoryApplyOutcome = {
    applied: true, cgId: CG, shareOperationId: 'repeated', publisherPeerId: PUBLISHER, insertedTriples: 0,
  };
  const receiver = vi.fn(async () => done);
  const handler = new SharedMemoryHandler(store, new TypedEventBus(), {
    localAgentAddresses: () => [author.address], workspaceSenderKeyReceiver: receiver,
  });
  const outcome = await handler.handle(wire, fromPeerId, undefined, { trustedReplay: options.trustedReplay });
  expect(receiver).toHaveBeenCalledTimes(1);
  await store.close();
  return { outcome, done };
}

describe('SharedMemoryHandler: a share that was applied before', () => {
  it.each([
    ['its publisher', PUBLISHER, {}],
    ['its publisher, on the peer allowlist', PUBLISHER, { allowedPeer: PUBLISHER }],
    ['a host that replays it', OTHER, { trustedReplay: true }],
  ] as const)('is done when it comes from %s', async (_name, peer, options) => {
    const { outcome, done } = await repeatDeliveredBy(peer, options);
    expect(outcome).toEqual(done);
  });

  it.each([
    ['another peer', OTHER, {}, 'does not match sender'],
    ['a publisher that is no longer allowed', PUBLISHER, { allowedPeer: OTHER }, 'not in allowlist'],
  ] as const)('is refused for good when it comes from %s', async (_name, peer, options, reason) => {
    const { outcome } = await repeatDeliveredBy(peer, options);
    expect(outcome).toEqual({ applied: false, retryable: false, reason: expect.stringContaining(reason) });
  });
});
