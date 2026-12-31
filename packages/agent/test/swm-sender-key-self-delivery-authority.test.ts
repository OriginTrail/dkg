import { afterEach, describe, expect, it, vi } from 'vitest';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import {
  DKG_ONTOLOGY, PROTOCOL_SWM_SENDER_KEY, PROTOCOL_SWM_UPDATE, contextGraphDataUri, contextGraphMetaUri,
  contextGraphSharedMemoryUri, decodeSwmSenderKeyPackageAck, type OperationContext,
} from '@origintrail-official/dkg-core';
import {
  getPromoteFailureDisposition, type SharedMemoryHandler, type WorkspaceAgentRecipient,
} from '@origintrail-official/dkg-publisher';
import { DKGAgent, isRetryableContextGraphAuthorityUnavailableError, type AgentKeyRecord } from '../src/index.js';
import {
  ContextGraphAuthorityUnavailableError,
  isContextGraphAuthorityUnavailableMarker,
  type ContextGraphAgentGateAuthority,
  type ContextGraphAgentGateUnavailableReason,
} from '../src/internal/context-graph-authority/context-graph-authority.js';
import type { ReliableSendResult } from '../src/p2p/messenger.js';
import { makeTestKaNumberAllocator } from './_helpers/ka-allocator.js';

// A writer is always among the recipients of its own Sender Key epoch, and this
// node accepts that package itself instead of sending it. These tests cover
// that acceptance when it cannot read the graph's agent gate, next to the same
// outage on the remote member's node, which answers with an ACK.

type DistributeInput = {
  contextGraphId: string; sender: AgentKeyRecord & { privateKey: string };
  recipients: readonly WorkspaceAgentRecipient[]; membershipHash: string; ctx: OperationContext;
};
interface Internals {
  defaultAgentAddress?: string;
  node: { peerId: { toString(): string } };
  gossip: object;
  messenger: { sendReliable(peer: string, protocol: string, payload: Uint8Array): Promise<ReliableSendResult> };
  swmSenderKeySendStates: Map<string, unknown>;
  swmSenderKeyReceiveStates: Map<string, { senderAgentAddress: string; epochId: string }>;
  pendingSenderKeyByAgent: Map<string, unknown[]>;
  handleSwmSenderKeyPackage(data: Uint8Array, from: string): Promise<Uint8Array>;
  getOrCreateSharedMemoryHandler(): SharedMemoryHandler;
  resolveWorkspaceRecipientsGated(input: { contextGraphId: string }): Promise<{
    requiresEncryption: boolean; recipients: readonly WorkspaceAgentRecipient[];
  }>;
  createAndDistributeSwmSenderKeyEpoch(input: DistributeInput): Promise<{ epochId: string }>;
  resolveContextGraphAgentGateAuthority(
    contextGraphId: string, options?: { signal?: AbortSignal },
  ): Promise<ContextGraphAgentGateAuthority>;
  resolveSwmAllowedPeersForCurrentAuthority(contextGraphId: string): Promise<string[] | null>;
}

const CG = 'example-self-delivery';
const ASSET = 'urn:example:asset:self-delivery';
const SENDER_PEER = '12D3KooWQz2bQbQueABKRSjV9koF8VYsXk5TdCsUmPf5zAEZg3q6';
const REMOTE_PEER = '12D3KooWRdP3mMN9KkQCWKFjFxhgpXp8Q2y8zQZkgRYfGQ4bQh3a';
const agents: DKGAgent[] = [];
afterEach(async () => { for (const agent of agents.splice(0)) await agent.stop(); });

async function makeAgent(name: string, peer: string) {
  const agent = await DKGAgent.create({ name, kaNumberAllocator: makeTestKaNumberAllocator(), chainAdapter: new MockChainAdapter() });
  agents.push(agent);
  const internal = agent as unknown as Internals;
  Object.defineProperty(internal.node, 'peerId', { value: { toString: () => peer }, configurable: true });
  return { agent, internal };
}

/**
 * Makes the node's agent gate unreadable while, and only while, it sets up a
 * Sender Key epoch. A promote also reads the gate to pick its signer, before
 * any epoch is set up; that read stays as it is.
 */
function gateOutageDuringEpochSetup(internal: Internals, agent: DKGAgent) {
  let settingUp = 0;
  let reason: ContextGraphAgentGateUnavailableReason | undefined;
  const distribute = internal.createAndDistributeSwmSenderKeyEpoch.bind(agent);
  internal.createAndDistributeSwmSenderKeyEpoch = async (input) => {
    settingUp += 1;
    try { return await distribute(input); } finally { settingUp -= 1; }
  };
  const readGate = internal.resolveContextGraphAgentGateAuthority.bind(agent);
  internal.resolveContextGraphAgentGateAuthority = async (contextGraphId, options) => (
    reason !== undefined && settingUp > 0
      ? { kind: 'unavailable', reason, detail: 'chain read timed out' }
      : readGate(contextGraphId, options)
  );
  return {
    get settingUp() { return settingUp; },
    set(next: ContextGraphAgentGateUnavailableReason | undefined) { reason = next; },
  };
}

async function fixture() {
  const sender = await makeAgent('SelfDeliverySender', SENDER_PEER);
  const remote = await makeAgent('SelfDeliveryMember', REMOTE_PEER);
  const owner = await sender.agent.registerAgent('writer');
  const member = await remote.agent.registerAgent('member');
  sender.internal.defaultAgentAddress = owner.agentAddress;
  remote.internal.defaultAgentAddress = member.agentAddress;
  // The member's agent-signed encryption key, as its profile carries it.
  const key = member.workspaceEncryptionKeys[0]!;
  await sender.agent.store.insert([
    ['publicEncryptionKey', key.publicEncryptionKey],
    ['encryptionKeyAlgorithm', key.encryptionKeyAlgorithm],
    ['encryptionKeyProof', key.encryptionKeyProof],
    ['peerId', REMOTE_PEER],
  ].map(([predicate, value]) => ({
    subject: `did:dkg:agent:${member.agentAddress}`,
    predicate: `https://dkg.network/ontology#${predicate}`,
    object: JSON.stringify(value), graph: 'urn:example:member-profile',
  })));
  for (const node of [sender, remote]) {
    await node.agent.store.insert([owner, member].map(record => ({
      subject: contextGraphDataUri(CG), predicate: DKG_ONTOLOGY.DKG_ALLOWED_AGENT,
      object: JSON.stringify(record.agentAddress), graph: contextGraphMetaUri(CG),
    })));
  }
  const acks: ReturnType<typeof decodeSwmSenderKeyPackageAck>[] = [];
  const applied: unknown[] = [];
  const send = vi.fn(async (peer: string, protocol: string, payload: Uint8Array): Promise<ReliableSendResult> => {
    expect(peer).toBe(REMOTE_PEER);
    if (protocol === PROTOCOL_SWM_UPDATE) {
      const outcome = await remote.internal.getOrCreateSharedMemoryHandler().handle(payload, SENDER_PEER);
      applied.push(outcome);
      return { delivered: true, response: new Uint8Array(outcome.applied ? [] : [1]), attempts: 1, messageId: 'test-share' };
    }
    expect(protocol).toBe(PROTOCOL_SWM_SENDER_KEY);
    const response = await remote.internal.handleSwmSenderKeyPackage(payload, SENDER_PEER);
    acks.push(decodeSwmSenderKeyPackageAck(response));
    return { delivered: true, response, attempts: 1, messageId: 'test-sender-key' };
  });
  sender.internal.messenger = { sendReliable: send };
  sender.internal.gossip = {
    subscribe() {}, unsubscribe() {}, onMessage() {}, getSubscribers: () => [], publish: async () => {},
  };
  const senderGate = gateOutageDuringEpochSetup(sender.internal, sender.agent);
  // The member reads its gate when it takes a package, not while it sets up an
  // epoch of its own, so its outage covers every read.
  let remoteOutage: ContextGraphAgentGateUnavailableReason | undefined;
  const readRemoteGate = remote.internal.resolveContextGraphAgentGateAuthority.bind(remote.agent);
  remote.internal.resolveContextGraphAgentGateAuthority = async (contextGraphId, options) => (
    remoteOutage === undefined
      ? readRemoteGate(contextGraphId, options)
      : { kind: 'unavailable', reason: remoteOutage, detail: 'chain read timed out' }
  );
  const resolution = await sender.internal.resolveWorkspaceRecipientsGated({ contextGraphId: CG });
  const distribute = () => sender.internal.createAndDistributeSwmSenderKeyEpoch({
    contextGraphId: CG, sender: owner as AgentKeyRecord & { privateKey: string },
    recipients: resolution.recipients, membershipHash: 'sha256:self-delivery-test',
    ctx: { operationId: 'test', operationName: 'share' },
  });
  const ownEpochs = () => [...sender.internal.swmSenderKeyReceiveStates.values()]
    .filter(state => state.senderAgentAddress.toLowerCase() === owner.agentAddress.toLowerCase())
    .map(state => state.epochId);
  return {
    sender, remote, owner, member, send, acks, applied, resolution, distribute, ownEpochs, senderGate,
    setRemoteOutage: (reason: ContextGraphAgentGateUnavailableReason | undefined) => { remoteOutage = reason; },
  };
}

async function writeAsset(f: Awaited<ReturnType<typeof fixture>>, name: string) {
  const lane = { agentAddress: f.owner.agentAddress };
  await f.sender.agent.assertion.create(CG, name, lane);
  await f.sender.agent.assertion.write(CG, name, [
    { subject: ASSET, predicate: 'http://schema.org/name', object: `"${name}"`, graph: '' },
  ], lane);
  await f.sender.agent.assertion.finalize(CG, name, { ...lane, authorAgentAddress: f.owner.agentAddress });
  return { ...lane, authorAgentAddress: f.owner.agentAddress };
}

describe('Sender Key setup for an agent of this node while its agent gate is unreadable', () => {
  it('fails the epoch as a retryable authority failure and sets it up on the next attempt', async () => {
    const f = await fixture();
    expect(new Set(f.resolution.recipients.map(recipient => recipient.agentAddress.toLowerCase())))
      .toEqual(new Set([f.owner.agentAddress, f.member.agentAddress].map(address => address.toLowerCase())));
    f.senderGate.set('chain-access-policy-timeout');

    const failure = await f.distribute().catch((error: unknown) => error);

    expect(isRetryableContextGraphAuthorityUnavailableError(failure)).toBe(true);
    expect(failure).toMatchObject({ code: 'CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE', reason: 'chain-access-policy-timeout' });
    expect((failure as Error).message).toContain('SWM Sender Key setup is pending for 1 local agent(s)');
    expect((failure as Error).message.toLowerCase()).toContain(f.owner.agentAddress.toLowerCase());
    expect((failure as Error).message).toContain('agent gate authority is unavailable (chain-access-policy-timeout)');
    // The member took its package; nothing waits for a route this node lacks.
    expect(f.acks).toEqual([expect.objectContaining({ accepted: true })]);
    expect(f.sender.internal.pendingSenderKeyByAgent.size).toBe(0);
    expect(f.ownEpochs()).toEqual([]);

    f.senderGate.set(undefined);
    const state = await f.distribute();

    expect(f.ownEpochs()).toEqual([state.epochId]);
    expect(f.acks).toHaveLength(2);
    expect(f.acks[1]).toMatchObject({ accepted: true, epochId: state.epochId });
  });

  it('treats an unreadable peer gate of its own acceptance the same way', async () => {
    const f = await fixture();
    const readPeers = f.sender.internal.resolveSwmAllowedPeersForCurrentAuthority.bind(f.sender.agent);
    let peerGateOutage = true;
    f.sender.internal.resolveSwmAllowedPeersForCurrentAuthority = async (contextGraphId) => {
      if (peerGateOutage && f.senderGate.settingUp > 0) {
        throw new ContextGraphAuthorityUnavailableError('peer gate read timed out', { reason: 'chain-access-policy-unavailable' });
      }
      return readPeers(contextGraphId);
    };

    const failure = await f.distribute().catch((error: unknown) => error);

    // The acceptance answers agent-gate-pending here, which names no reason.
    expect(failure).toMatchObject({
      code: 'CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE',
      reason: 'chain-participant-authority-unavailable',
      detail: 'the local agent gate answered agent-gate-pending',
    });
    expect((failure as Error).message).toContain('SWM peer gate authority is unavailable (chain-access-policy-unavailable)');

    peerGateOutage = false;
    const state = await f.distribute();
    expect(f.ownEpochs()).toEqual([state.epochId]);
  });

  it.each([
    'chain-access-policy-unknown',
    'chain-participant-authority-unsupported',
    'chain-participant-authority-invalid',
  ] as const)('keeps a terminal %s outage fatal', async (reason) => {
    const f = await fixture();
    f.senderGate.set(reason);

    const failure = await f.distribute().catch((error: unknown) => error);

    expect(isContextGraphAuthorityUnavailableMarker(failure)).toBe(false);
    expect((failure as Error).message.toLowerCase())
      .toContain(`SWM Sender Key setup rejected by 1 agent(s): ${f.owner.agentAddress}`.toLowerCase());
    expect((failure as Error).message).toContain(`agent gate authority is unavailable (${reason})`);
    expect(f.ownEpochs()).toEqual([]);
  });

  it('keeps the setup fatal when another agent also refused its package for good', async () => {
    const f = await fixture();
    f.senderGate.set('chain-access-policy-timeout');
    f.setRemoteOutage('chain-access-policy-unknown');

    const failure = await f.distribute().catch((error: unknown) => error);

    expect(isContextGraphAuthorityUnavailableMarker(failure)).toBe(false);
    expect((failure as Error).message).toContain('SWM Sender Key setup rejected by 2 agent(s)');
    expect(f.acks).toEqual([expect.objectContaining({ accepted: false, reasonCode: 'agent-gate-unavailable' })]);
  });
});

describe('Sender Key setup for a remote agent whose agent gate is unreadable (unchanged)', () => {
  it('keeps the package for a later delivery when the member answers agent-gate-pending', async () => {
    const f = await fixture();
    f.setRemoteOutage('chain-access-policy-timeout');

    const state = await f.distribute();

    expect(f.acks).toEqual([expect.objectContaining({ accepted: false, reasonCode: 'agent-gate-pending' })]);
    expect([...f.sender.internal.pendingSenderKeyByAgent.keys()]).toEqual([f.member.agentAddress.toLowerCase()]);
    expect(f.ownEpochs()).toEqual([state.epochId]);
  });

  it('fails the setup when the member refuses the package for good', async () => {
    const f = await fixture();
    f.setRemoteOutage('chain-access-policy-unknown');

    const failure = await f.distribute().catch((error: unknown) => error);

    expect(isContextGraphAuthorityUnavailableMarker(failure)).toBe(false);
    expect((failure as Error).message.toLowerCase())
      .toContain(`SWM Sender Key setup rejected by 1 agent(s): ${f.member.agentAddress}`.toLowerCase());
    expect((failure as Error).message).toContain('agent-gate-unavailable');
    expect(f.sender.internal.pendingSenderKeyByAgent.size).toBe(0);
  });
});

describe('a share whose own Sender Key setup meets an unreadable agent gate', () => {
  it('fails the promote as retryable and shares on the retry', async () => {
    const f = await fixture();
    const options = await writeAsset(f, 'self-delivery');
    f.senderGate.set('chain-access-policy-timeout');

    const failure = await f.sender.agent.assertion.promote(CG, 'self-delivery', options)
      .catch((error: unknown) => error);

    expect(failure).toMatchObject({
      code: 'PROMOTE_RETRYABLE_FAILURE',
      cause: { code: 'CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE', reason: 'chain-access-policy-timeout' },
    });
    expect(getPromoteFailureDisposition(failure)).toMatchObject({ classification: 'transient', retryable: true });
    // No epoch was installed and nothing reached Shared Memory.
    expect(f.sender.internal.swmSenderKeySendStates.size).toBe(0);
    expect(f.applied).toEqual([]);
    expect(f.send.mock.calls.filter(([, protocol]) => protocol === PROTOCOL_SWM_UPDATE)).toEqual([]);

    f.senderGate.set(undefined);
    await expect(f.sender.agent.assertion.promote(CG, 'self-delivery', options))
      .resolves.toMatchObject({ sealed: true, promotedCount: 1 });
    await f.sender.agent.awaitInFlightSubstrateFanOuts();

    expect(f.sender.internal.swmSenderKeySendStates.size).toBe(1);
    expect(f.acks).toEqual([
      expect.objectContaining({ accepted: true }),
      expect.objectContaining({ accepted: true }),
    ]);
    expect(f.acks[0]!.epochId).not.toBe(f.acks[1]!.epochId);
    expect(f.applied).toEqual([expect.objectContaining({ applied: true })]);
    const readback = await f.remote.agent.store.query(
      `SELECT ?name WHERE { GRAPH ?g { <${ASSET}> <http://schema.org/name> ?name } `
      + `FILTER(STRSTARTS(STR(?g), "${contextGraphSharedMemoryUri(CG)}/")) }`,
    );
    expect(readback).toMatchObject({ type: 'bindings', bindings: [{ name: expect.stringContaining('self-delivery') }] });
  });

  it('keeps the promote fatal for a terminal outage', async () => {
    const f = await fixture();
    const options = await writeAsset(f, 'self-delivery-terminal');
    f.senderGate.set('chain-access-policy-unknown');

    const failure = await f.sender.agent.assertion.promote(CG, 'self-delivery-terminal', options)
      .catch((error: unknown) => error);

    expect(getPromoteFailureDisposition(failure)).toBeUndefined();
    expect((failure as Error).message).toContain('SWM Sender Key setup rejected by 1 agent(s)');
    expect(f.sender.internal.swmSenderKeySendStates.size).toBe(0);
    expect(f.applied).toEqual([]);
  });
});
