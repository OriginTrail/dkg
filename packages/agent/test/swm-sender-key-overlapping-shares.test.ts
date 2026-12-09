import { afterEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import {
  DKG_ONTOLOGY,
  PROTOCOL_SWM_SENDER_KEY,
  SWM_SENDER_KEY_PACKAGE_ACK_TYPE,
  SWM_SENDER_KEY_PACKAGE_VERSION,
  WORKSPACE_AGENT_ENCRYPTION_KEY_ALGORITHM_X25519,
  WORKSPACE_RECIPIENT_ENCRYPTION_KEY_PURPOSE,
  contextGraphDataUri,
  contextGraphMetaUri,
  decodeSwmSenderKeyMessage,
  decodeSwmSenderKeyPackage,
  decryptSwmSenderKeyMessage,
  decryptSwmSenderKeyPackage,
  encodeSwmSenderKeyPackageAck,
  generateWorkspaceRecipientEncryptionKey,
  ratchetSwmSenderChainKey,
  uint64ForProto,
  type OperationContext,
  type SwmSenderKeyMessageMsg,
  type WorkspaceRecipientEncryptionKey,
} from '@origintrail-official/dkg-core';
import {
  DKGAgent,
  type AgentKeyRecord,
} from '../src/index.js';
import {
  deserializeSwmSenderSendState,
  serializeSwmSenderSendState,
  swmSenderStateKey,
} from '../src/dkg-agent-swm-state.js';
import type { LocalSwmSenderKeySendState } from '../src/dkg-agent-types.js';
import type { WorkspaceAgentRecipient } from '@origintrail-official/dkg-publisher';
import type { ReliableSendResult } from '../src/p2p/messenger.js';

// A node shares several assets into one private context graph at the same
// moment whenever publications are queued. Each share is one Sender Key
// message: a message index and the chain key of that index. A recipient
// follows the chain from the epoch's first key, so the two must advance
// together on the sender.

const SELF_PEER = '12D3KooWQz2bQbQueABKRSjV9koF8VYsXk5TdCsUmPf5zAEZg3q6';
const REMOTE_PEER = '12D3KooWRdP3mMN9KkQCWKFjFxhgpXp8Q2y8zQZkgRYfGQ4bQh3a';
const CTX: OperationContext = { operationId: 'overlapping-shares', operationName: 'share' };

interface SenderKeyInternals {
  node: { peerId: { toString(): string } };
  messenger: {
    sendReliable(
      peerId: string,
      protocolId: string,
      payload: Uint8Array,
      options?: { messageId?: string },
    ): Promise<ReliableSendResult>;
  };
  swmSenderKeyStateLoaded: boolean;
  swmSenderKeySendStates: Map<string, LocalSwmSenderKeySendState>;
  defaultAgentAddress?: string;
  getLocalWorkspaceRecipientPrivateKeys(options?: {
    activeOnly?: boolean;
  }): WorkspaceRecipientEncryptionKey[];
  encryptWorkspacePayloadWithSenderKey(input: {
    contextGraphId: string;
    subGraphName?: string;
    plaintext: Uint8Array;
    senderAgentAddress: string;
    operationId: string;
    shareOperationId: string;
    timestampMs: number;
    publisherPeerId: string;
    resolution: {
      requiresEncryption: true;
      recipients: readonly [WorkspaceAgentRecipient, ...WorkspaceAgentRecipient[]];
    };
  }): Promise<Uint8Array>;
  decryptWorkspacePayloadWithSenderKey(
    message: SwmSenderKeyMessageMsg,
    contextGraphId: string,
    ctx: OperationContext,
  ): Promise<Uint8Array>;
}

function recipientFromKey(
  agentAddress: string,
  key: WorkspaceRecipientEncryptionKey,
  peerId: string,
): WorkspaceAgentRecipient {
  return {
    purpose: WORKSPACE_RECIPIENT_ENCRYPTION_KEY_PURPOSE,
    recipientId: key.recipientId,
    recipientKeyId: key.recipientKeyId,
    encryptionKeyAlgorithm: WORKSPACE_AGENT_ENCRYPTION_KEY_ALGORITHM_X25519,
    publicKeyBytes: key.publicKeyBytes,
    agentAddress: ethers.getAddress(agentAddress),
    peerId,
  };
}

const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);

describe('SWM Sender Key: shares that overlap', () => {
  let agent: DKGAgent | null = null;

  afterEach(async () => {
    vi.restoreAllMocks();
    if (agent) {
      await agent.stop().catch(() => undefined);
      agent = null;
    }
  });

  /** A sender node, one remote member, and the setup packages that member was sent. */
  async function senderWithOneMember(name: string) {
    agent = await DKGAgent.create({ name, chainAdapter: new MockChainAdapter() });
    const internals = agent as unknown as SenderKeyInternals;
    Object.defineProperty(internals.node, 'peerId', {
      value: { toString: () => SELF_PEER },
      configurable: true,
    });
    internals.swmSenderKeyStateLoaded = true;

    const sender = await agent.registerAgent(`${name}-sender`) as AgentKeyRecord;
    internals.defaultAgentAddress = sender.agentAddress;
    const localKey = internals.getLocalWorkspaceRecipientPrivateKeys({ activeOnly: true })
      .find((key) => key.recipientId.toLowerCase() === `did:dkg:agent:${sender.agentAddress}`.toLowerCase());
    if (!localKey) throw new Error('missing local workspace recipient key');

    const memberWallet = ethers.Wallet.createRandom();
    const memberId = `did:dkg:agent:${memberWallet.address}`;
    const memberKey = generateWorkspaceRecipientEncryptionKey(memberId, `${memberId}#overlap-key`);
    const recipients: [WorkspaceAgentRecipient, ...WorkspaceAgentRecipient[]] = [
      recipientFromKey(sender.agentAddress, localKey, SELF_PEER),
      recipientFromKey(memberWallet.address, memberKey, REMOTE_PEER),
    ];
    const contextGraphId = `test-cg/${name}`;
    for (const address of [sender.agentAddress, memberWallet.address]) {
      await agent.store.insert([{
        subject: contextGraphDataUri(contextGraphId),
        predicate: DKG_ONTOLOGY.DKG_ALLOWED_AGENT,
        object: `"${ethers.getAddress(address)}"`,
        graph: contextGraphMetaUri(contextGraphId),
      }]);
    }

    const setupsSentToMember: Uint8Array[] = [];
    internals.messenger = {
      sendReliable: async (peerId, protocolId, payload): Promise<ReliableSendResult> => {
        expect(protocolId).toBe(PROTOCOL_SWM_SENDER_KEY);
        expect(peerId).toBe(REMOTE_PEER);
        setupsSentToMember.push(Uint8Array.from(payload));
        return {
          delivered: true,
          response: encodeSwmSenderKeyPackageAck({
            version: SWM_SENDER_KEY_PACKAGE_VERSION,
            type: SWM_SENDER_KEY_PACKAGE_ACK_TYPE,
            accepted: true,
          }),
          attempts: 1,
          messageId: `setup-${setupsSentToMember.length}`,
        };
      },
    };

    const share = async (plaintext: string, selectedRecipients = recipients, subGraphName?: string): Promise<SwmSenderKeyMessageMsg> => decodeSwmSenderKeyMessage(
      await internals.encryptWorkspacePayloadWithSenderKey({
        contextGraphId, subGraphName,
        plaintext: new TextEncoder().encode(plaintext),
        senderAgentAddress: sender.agentAddress,
        operationId: `overlap-${plaintext}`,
        shareOperationId: `overlap-${plaintext}`,
        timestampMs: Date.now(),
        publisherPeerId: SELF_PEER,
        resolution: { requiresEncryption: true, recipients: selectedRecipients },
      }),
    );
    /** What the member holds for an epoch: its first chain key and the sender's signing key. */
    const memberSecretFor = async (epochId: string) => {
      const setup = setupsSentToMember.map(decodeSwmSenderKeyPackage).find((pkg) => pkg.epochId === epochId);
      if (!setup) throw new Error(`the member was sent no setup for epoch ${epochId}`);
      return decryptSwmSenderKeyPackage({ package: setup, recipientKey: memberKey });
    };
    const sendState = (): LocalSwmSenderKeySendState => {
      const state = internals.swmSenderKeySendStates.get(
        swmSenderStateKey(contextGraphId, undefined, sender.agentAddress),
      );
      if (!state) throw new Error('missing sender-key send state');
      return state;
    };
    return { internals, contextGraphId, share, memberSecretFor, sendState, setupsSentToMember, recipients };
  }

  it('sets up one epoch for overlapping first shares and decrypts every message', async () => {
    const rig = await senderWithOneMember('first-shares');
    const plaintexts = ['first-a', 'first-b', 'first-c'];
    const messages = await Promise.all(plaintexts.map(value => rig.share(value)));
    expect(rig.setupsSentToMember).toHaveLength(1);
    expect(new Set(messages.map(message => message.epochId)).size).toBe(1);
    expect(messages.map(message => uint64ForProto(message.messageIndex)).sort()).toEqual([0, 1, 2]);
    for (let i = 0; i < messages.length; i++) {
      expect(text(await rig.internals.decryptWorkspacePayloadWithSenderKey(messages[i]!, rig.contextGraphId, CTX))).toBe(plaintexts[i]);
    }
    expect(rig.sendState().nextMessageIndex).toBe(3);
  });

  it('rechecks membership after the previous setup instead of sharing a different roster', async () => {
    const rig = await senderWithOneMember('first-shares-membership');
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const send = rig.internals.messenger.sendReliable.bind(rig.internals.messenger);
    const sending = vi.spyOn(rig.internals.messenger, 'sendReliable').mockImplementation(async (...args) => {
      await held; return send(...args);
    });
    const a = rig.share('old-roster');
    let b: Promise<SwmSenderKeyMessageMsg> | undefined;
    try {
      await vi.waitFor(() => expect(sending).toHaveBeenCalledOnce());
      b = rig.share('new-roster', [rig.recipients[0]]);
      release();
      const [old, current] = await Promise.all([a, b]);
      expect(old.epochId).not.toBe(current.epochId);
      expect(rig.sendState().epochId).toBe(current.epochId);
      expect(uint64ForProto(current.messageIndex)).toBe(0);
      expect(text(await rig.internals.decryptWorkspacePayloadWithSenderKey(current, rig.contextGraphId, CTX))).toBe('new-roster');
    } finally { release(); await Promise.allSettled([a, b]); }
  });

  it('shares one setup with a concurrent curated publication', async () => {
    const rig = await senderWithOneMember('share-publish-setup');
    vi.spyOn(agent!, 'resolveOnChainAccessPolicyState').mockResolvedValue(1);
    vi.spyOn(agent!, 'resolveWorkspaceAgentRecipientsForCurrentAuthority').mockResolvedValue({
      requiresEncryption: true, recipients: rig.recipients,
    });
    const [message, keyContext] = await Promise.all([
      rig.share('share'),
      agent!._resolveCuratedChainKeyContext(rig.contextGraphId, undefined, rig.recipients[0].agentAddress, undefined, 'concurrent-test'),
    ]);
    expect(keyContext).toBeDefined();
    expect(rig.setupsSentToMember).toHaveLength(1);
    expect(rig.sendState().epochId).toBe(message.epochId);
    expect(text(await rig.internals.decryptWorkspacePayloadWithSenderKey(message, rig.contextGraphId, CTX))).toBe('share');
  });

  it('lets waiting shares retry setup when the first creator fails', async () => {
    const rig = await senderWithOneMember('first-setup-fails');
    vi.spyOn(agent!, 'createAndDistributeSwmSenderKeyEpoch').mockRejectedValueOnce(new Error('setup failed'));
    const results = await Promise.allSettled(['a', 'b', 'c'].map(value => rig.share(value)));
    expect(results.filter(result => result.status === 'rejected')).toHaveLength(1);
    const messages = results.flatMap(result => result.status === 'fulfilled' ? [result.value] : []);
    expect(messages.map(message => uint64ForProto(message.messageIndex)).sort()).toEqual([0, 1]);
    expect(rig.setupsSentToMember).toHaveLength(1);
    expect(new Set(messages.map(message => message.epochId)).size).toBe(1);
    expect(uint64ForProto((await rig.share('after')).messageIndex)).toBe(2);
  });

  it('does not block another sub-graph while one setup waits for a peer', async () => {
    const rig = await senderWithOneMember('independent-setup-scopes');
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const send = rig.internals.messenger.sendReliable.bind(rig.internals.messenger);
    const sending = vi.spyOn(rig.internals.messenger, 'sendReliable').mockImplementation(async (...args) => {
      if (decodeSwmSenderKeyPackage(args[2]).subGraphName === 'slow') await held;
      return send(...args);
    });
    const slow = rig.share('slow', rig.recipients, 'slow');
    let fast: Promise<SwmSenderKeyMessageMsg> | undefined;
    try {
      await vi.waitFor(() => expect(sending).toHaveBeenCalledOnce());
      let fastMessage: SwmSenderKeyMessageMsg | undefined;
      fast = rig.share('fast').then(message => { fastMessage = message; return message; });
      await vi.waitFor(() => expect(fastMessage).toBeDefined());
      release();
      expect((await slow).epochId).not.toBe((await fast).epochId);
    } finally { release(); await Promise.allSettled([slow, fast]); }
  });

  it('gives each overlapping share its own message index and the chain key of that index', async () => {
    const rig = await senderWithOneMember('sender-key-overlap-sequence');

    const first = await rig.share('first');
    const overlapping = await Promise.all(['a', 'b', 'c'].map((plaintext) => rig.share(plaintext)));
    const after = await rig.share('after');

    expect(uint64ForProto(first.messageIndex)).toBe(0);
    expect(overlapping.map((message) => uint64ForProto(message.messageIndex)).sort()).toEqual([1, 2, 3]);
    expect(uint64ForProto(after.messageIndex)).toBe(4);
    expect(new Set([first, ...overlapping, after].map((message) => message.epochId)).size).toBe(1);

    // The member follows the chain from the epoch's first key: every message
    // must open with the key that many steps along it.
    const secret = await rig.memberSecretFor(first.epochId);
    const keyAt = (index: number): Uint8Array => {
      let key = secret.chainKey;
      for (let step = 0; step < index; step++) key = ratchetSwmSenderChainKey(key);
      return key;
    };
    const opened: string[] = [];
    for (const message of [first, ...overlapping, after]) {
      const result = await decryptSwmSenderKeyMessage({
        chainKey: keyAt(uint64ForProto(message.messageIndex)),
        message,
        senderSigningPublicKey: secret.senderSigningPublicKey,
      });
      opened.push(text(result.plaintext));
    }
    expect(opened).toEqual(['first', 'a', 'b', 'c', 'after']);

    // The sender's saved state is the next pair of that same chain.
    expect(rig.sendState().nextMessageIndex).toBe(5);
    expect(Buffer.from(rig.sendState().chainKey).equals(Buffer.from(keyAt(5)))).toBe(true);
  });

  it('lets a recipient node open overlapping shares in any arrival order', async () => {
    const rig = await senderWithOneMember('sender-key-overlap-arrival');

    // The sender is a recipient of its own epoch, so its node holds the same
    // receive state a remote member would.
    const first = await rig.share('first');
    const overlapping = await Promise.all(['a', 'b', 'c', 'd'].map((plaintext) => rig.share(plaintext)));
    const after = await rig.share('after');

    const byIndex = new Map([first, ...overlapping, after].map((message) => [uint64ForProto(message.messageIndex), message]));
    expect([...byIndex.keys()].sort()).toEqual([0, 1, 2, 3, 4, 5]);
    const opened: number[] = [];
    for (const index of [0, 3, 1, 4, 2, 5]) {
      await rig.internals.decryptWorkspacePayloadWithSenderKey(byIndex.get(index)!, rig.contextGraphId, CTX);
      opened.push(index);
    }
    expect(opened).toEqual([0, 3, 1, 4, 2, 5]);
  });

  it('replaces, once, an epoch saved before the index and the key were advanced together', async () => {
    const rig = await senderWithOneMember('sender-key-overlap-saved-state');

    const first = await rig.share('first');
    expect(rig.sendState().chainKeyMatchesIndex).toBe(true);

    // What a node holds after an upgrade: an epoch whose saved state says
    // nothing about how it was advanced. Its key may be behind its index, and
    // no recipient can open a message from such a pair.
    delete rig.sendState().chainKeyMatchesIndex;
    rig.sendState().nextMessageIndex += 3;

    const replaced = await rig.share('after-upgrade');
    expect(replaced.epochId).not.toBe(first.epochId);
    expect(uint64ForProto(replaced.messageIndex)).toBe(0);
    expect(rig.sendState().chainKeyMatchesIndex).toBe(true);
    const secret = await rig.memberSecretFor(replaced.epochId);
    const result = await decryptSwmSenderKeyMessage({
      chainKey: secret.chainKey,
      message: replaced,
      senderSigningPublicKey: secret.senderSigningPublicKey,
    });
    expect(text(result.plaintext)).toBe('after-upgrade');

    const next = await rig.share('next');
    expect(next.epochId).toBe(replaced.epochId);
    expect(uint64ForProto(next.messageIndex)).toBe(1);
  });

  it('keeps the mark across a save and reads saved state without it as unmarked', async () => {
    const rig = await senderWithOneMember('sender-key-overlap-persistence');
    await rig.share('first');

    const saved = serializeSwmSenderSendState(rig.sendState());
    expect(deserializeSwmSenderSendState(saved).chainKeyMatchesIndex).toBe(true);

    const savedByAnEarlierBuild = { ...saved };
    delete savedByAnEarlierBuild.chainKeyMatchesIndex;
    expect(deserializeSwmSenderSendState(savedByAnEarlierBuild).chainKeyMatchesIndex).toBeUndefined();
    expect(deserializeSwmSenderSendState({ ...saved, chainKeyMatchesIndex: 'yes' }).chainKeyMatchesIndex).toBeUndefined();
  });
});
