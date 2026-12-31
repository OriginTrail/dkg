/**
 * The Sender Key encryptor a promote brings with it. The agent wraps it so that
 * a prerequisite it can retry (an agent gate it cannot read yet) reaches the
 * promote queue as a retryable failure. Backed by an in-memory store and a
 * mock chain.
 */
import { describe, expect, it, vi } from 'vitest';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import {
  TypedEventBus, generateEd25519Keypair, generateWorkspaceRecipientEncryptionKey,
} from '@origintrail-official/dkg-core';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import {
  DKGPublisher, createPromoteRetryableFailure, getPromoteFailureDisposition, getPromoteStep, type WorkspaceSenderKeyEncryptor,
} from '../src/index.js';
import { finalizeRootlessAssertionForTest } from './_helpers/rootless-lifecycle.js';

const CG = 'scoped-encryptor-cg';
const NAME = 'scoped-encryptor-asset';
const AGENT = '0x1234567890abcdef1234567890abcdef12345678';
const PEER = '12D3KooWQz2bQbQueABKRSjV9koF8VYsXk5TdCsUmPf5zAEZg3q6';
const CIPHERTEXT = new Uint8Array([7, 7, 7]);

async function finalizedAsset() {
  const store = new OxigraphStore();
  const publisher = new DKGPublisher({
    store, chain: new MockChainAdapter(), eventBus: new TypedEventBus(), keypair: await generateEd25519Keypair(),
  });
  const configured = vi.fn<WorkspaceSenderKeyEncryptor>(async () => new Uint8Array([1]));
  publisher.setWorkspaceSenderKeyEncryptor(configured);
  const recipient = generateWorkspaceRecipientEncryptionKey(`did:dkg:agent:${AGENT}`, `did:dkg:agent:${AGENT}#scoped-x25519`);
  await publisher.assertionCreate(CG, NAME, AGENT);
  await publisher.assertionWrite(CG, NAME, AGENT, [
    { subject: 'urn:scoped:asset', predicate: 'https://schema.org/name', object: '"Scoped"' },
  ]);
  const finalized = await finalizeRootlessAssertionForTest({ publisher, store, contextGraphId: CG, name: NAME, agentAddress: AGENT });
  const opts = {
    publisherPeerId: PEER,
    senderAgentAddress: AGENT,
    resolveWorkspaceRecipients: async () => ({
      requiresEncryption: true,
      recipients: [{ ...recipient, agentAddress: AGENT, peerId: PEER }],
    }),
  };
  return { store, publisher, configured, finalized, opts };
}

describe('promote-scoped Sender Key encryptor', () => {
  it('encrypts with the encryptor the promote brings instead of the configured one', async () => {
    const f = await finalizedAsset();
    const scoped = vi.fn<WorkspaceSenderKeyEncryptor>(async () => CIPHERTEXT);

    const result = await f.publisher.assertionPromote(CG, NAME, AGENT, { ...f.opts, encryptWorkspacePayload: scoped });

    expect(result.promotedCount).toBe(1);
    expect(result.gossipPayload?.message).toEqual(CIPHERTEXT);
    expect(scoped).toHaveBeenCalledOnce();
    expect(scoped.mock.calls[0]![0]).toMatchObject({
      contextGraphId: CG, senderAgentAddress: AGENT, publisherPeerId: PEER,
      resolution: { requiresEncryption: true, recipients: [expect.objectContaining({ agentAddress: AGENT })] },
    });
    expect(f.configured).not.toHaveBeenCalled();
  });

  it('keeps the configured encryptor for a promote that brings none', async () => {
    const f = await finalizedAsset();

    await expect(f.publisher.assertionPromote(CG, NAME, AGENT, f.opts)).resolves.toMatchObject({ promotedCount: 1 });

    expect(f.configured).toHaveBeenCalledOnce();
  });

  it('fails a bound attempt as retryable before any Shared Memory write, and the retry shares', async () => {
    const f = await finalizedAsset();
    const binding = await f.publisher.prepareAssertionPromoteRecovery(CG, NAME, AGENT, f.opts, true);
    if ('completedResult' in binding) throw new Error('expected a new recovery binding');
    const cause = new Error('agent gate authority is unavailable');
    const unreadableGate = createPromoteRetryableFailure(cause);
    const scoped = vi.fn<WorkspaceSenderKeyEncryptor>()
      .mockRejectedValueOnce(unreadableGate)
      .mockResolvedValueOnce(CIPHERTEXT);
    const attempt = () => f.publisher.assertionPromote(CG, NAME, AGENT, {
      ...f.opts, recoveryBinding: binding, encryptWorkspacePayload: scoped,
    });

    const failure = await attempt().catch((error: unknown) => error);

    expect(failure).toBe(unreadableGate);
    expect(getPromoteStep(failure)).toBe('encodeWorkspaceGossipPayload');
    expect(unreadableGate.message).toBe('A promote prerequisite is temporarily unavailable');
    expect(unreadableGate.cause).toBe(cause);
    expect(getPromoteFailureDisposition(failure)).toMatchObject({ classification: 'transient', retryable: true });
    expect(await f.store.hasGraph(f.finalized.sharedGraphUri)).toBe(false);
    expect(await f.publisher.assertionQuery(CG, NAME, AGENT)).toHaveLength(1);

    await expect(attempt()).resolves.toMatchObject({ promotedCount: 1 });

    expect(scoped).toHaveBeenCalledTimes(2);
    // The retry replays the bound operation; only the encryption is new.
    expect(scoped.mock.calls[1]![0].operationId).toBe(scoped.mock.calls[0]![0].operationId);
    expect(scoped.mock.calls[0]![0].operationId).toBe(binding.intent.operationId);
    expect(await f.store.hasGraph(f.finalized.sharedGraphUri)).toBe(true);
    expect(f.configured).not.toHaveBeenCalled();
  });

  it('passes a terminal encryptor failure through without a retry disposition', async () => {
    const f = await finalizedAsset();
    const rejected = new Error('SWM Sender Key setup rejected by 1 agent(s)');

    const failure = await f.publisher.assertionPromote(CG, NAME, AGENT, {
      ...f.opts, encryptWorkspacePayload: async () => { throw rejected; },
    }).catch((error: unknown) => error);

    expect(failure).toBe(rejected);
    expect(getPromoteStep(failure)).toBe('encodeWorkspaceGossipPayload');
    expect(rejected.message).toBe('SWM Sender Key setup rejected by 1 agent(s)');
    expect(getPromoteFailureDisposition(failure)).toBeUndefined();
    expect(await f.store.hasGraph(f.finalized.sharedGraphUri)).toBe(false);
  });
});
