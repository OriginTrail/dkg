// SPDX-License-Identifier: Apache-2.0

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createOperationContext,
  decodeReliableEnvelope,
  decryptSwmSenderKeyMessage,
  DKGNode,
  encodeSwmSenderKeyMessage,
  encryptSwmSenderKeyMessage,
  generateEd25519Keypair,
  generateSwmSenderChainKey,
  InMemoryMessageIdempotencyStore,
  InMemoryProtocolOutboxStore,
  PROTOCOL_SWM_UPDATE,
  PROTOCOL_SWM_UPDATE_BATCH,
  ProtocolRouter,
  TypedEventBus,
} from '@origintrail-official/dkg-core';
import { createCapturedWorkspaceGossipPayload, createResolveCurrentWorkspaceGossipPayload, SharedMemoryHandler } from '@origintrail-official/dkg-publisher';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { DKGAgent } from '../src/dkg-agent.js';
import { getPeerProtocols } from '../src/dkg-agent-diagnostics.js';
import { Messenger } from '../src/p2p/messenger.js';
import { classifySendResult } from '../src/swm/substrate-fanout.js';
import { handleSwmUpdateBatch, registerSwmUpdateProtocols, SwmUpdateBatcher } from '../src/swm/swm-update-batch.js';
import { AUTHOR, OWNER_WALLET, RELAYED_CG, relayedShareRequest, REPORTS, signedEnvelope, subjectOf, SUBJECT_PREDICATE } from './_helpers/relayed-share-fixtures.js';

const route = { contextGraphId: RELAYED_CG, subGraphName: REPORTS, kind: 'fanout' } as const;
const options = { timeoutMs: 3_000 };
const bytes = (...values: number[]) => Uint8Array.from(values);

describe('batched SWM updates over reliable libp2p requests', () => {
  const nodes: DKGNode[] = [];
  afterEach(async () => {
    await Promise.all(nodes.splice(0).map(node => node.stop()));
  });

  async function pair({ legacy = false, privateGraph = false } = {}) {
    const a = new DKGNode({ listenAddresses: ['/ip4/127.0.0.1/tcp/0'], enableMdns: false });
    const b = new DKGNode({ listenAddresses: ['/ip4/127.0.0.1/tcp/0'], enableMdns: false });
    nodes.push(a, b);
    await Promise.all([a.start(), b.start()]);
    const router = new ProtocolRouter(a);
    const makeMessenger = (r: ProtocolRouter) => new Messenger({
      router: r,
      idempotencyStore: new InMemoryMessageIdempotencyStore(),
      outboxStore: new InMemoryProtocolOutboxStore({ backoffs: [10], maxAgeMs: 60_000 }),
    });
    const sender = makeMessenger(router);
    const receiver = makeMessenger(new ProtocolRouter(b));
    const store = new OxigraphStore();
    const signing = await generateEd25519Keypair();
    const chainKey = generateSwmSenderChainKey();
    const handler = new SharedMemoryHandler(store, new TypedEventBus(), {
      keepsAuthorSeals: async () => true,
      ...(privateGraph ? {
        contextGraphMetaOracle: async () => ({
          accessPolicy: 'private', allowedAgents: [AUTHOR.address, OWNER_WALLET.address],
        }),
        localAgentAddresses: () => [OWNER_WALLET.address],
        workspaceSenderKeyDecryptor: async (message) => (await decryptSwmSenderKeyMessage({
          message, chainKey, senderSigningPublicKey: signing.publicKey,
        })).plaintext,
      } : {}),
    });
    const receiverAgent = Object.create(DKGAgent.prototype) as DKGAgent;
    Object.assign(receiverAgent, {
      node: b,
      publisher: { getIdentityId: () => 0n },
      getOrCreateSharedMemoryHandler: () => handler,
      log: { info: () => {}, debug: () => {}, warn: () => {} },
      maybeEmitSwmShareAck: async () => {},
      noticeSwmFollowersAfterApplyV1: () => {},
    });
    const apply = vi.fn(receiverAgent.handleSwmUpdate.bind(receiverAgent));
    if (legacy) receiver.register(PROTOCOL_SWM_UPDATE, apply);
    else registerSwmUpdateProtocols(receiver, apply);
    await a.libp2p.dial(b.libp2p.getMultiaddrs()[0]!);
    const supports = async (peerId: string) => (await getPeerProtocols(a, peerId)).includes(PROTOCOL_SWM_UPDATE_BATCH);
    if (!legacy) await vi.waitFor(async () => expect(await supports(b.peerId)).toBe(true));
    const calls = vi.spyOn(router, 'send');
    const batcher = new SwmUpdateBatcher(sender, supports);
    const share = async (value: string, kaNumber: bigint, publisherPeerId = a.peerId) => {
      const plaintext = await relayedShareRequest({ value, kaNumber, publisherPeerId, assertionName: value });
      if (!privateGraph) return Uint8Array.from(await signedEnvelope(plaintext));
      const { message } = await encryptSwmSenderKeyMessage({
        chainKey, plaintext, senderSigningSecretKey: signing.secretKey,
        contextGraphId: RELAYED_CG, subGraphName: REPORTS, senderAgentAddress: AUTHOR.address,
        epochId: `epoch-${kaNumber}`, membershipHash: 'private-membership', messageIndex: 0,
      });
      return Uint8Array.from(await signedEnvelope(encodeSwmSenderKeyMessage(message)));
    };
    const contains = async (value: string) => {
      const result = await store.query(`ASK { GRAPH ?g { <${subjectOf(value)}> <${SUBJECT_PREDICATE}> "${value}" } }`);
      return result.type === 'boolean' && result.value;
    };
    return { a, b, sender, batcher, calls, apply, share, contains };
  }

  it('sends 50 sealed KAs in one request and delivers the 51st separately', async () => {
    const f = await pair();
    const assets = Array.from({ length: 51 }, (_, index) => `batch-limit-${index}`);
    const envelopes = await Promise.all(assets.map((value, index) => f.share(value, BigInt(index + 1))));
    const results = await Promise.all(envelopes.map(envelope => f.batcher.send(f.b.peerId, route, envelope, { timeoutMs: 5000 })));
    expect(results.map(result => classifySendResult(f.b.peerId, result).outcome)).toEqual(assets.map(() => 'delivered'));
    const calls = f.calls.mock.calls;
    const batches = calls.filter(([, protocol]) => protocol === PROTOCOL_SWM_UPDATE_BATCH);
    expect(batches).toHaveLength(1);
    expect(decodeReliableEnvelope(batches[0]![2]).payload[0]).toBe(50);
    expect(calls.filter(([, protocol]) => protocol === PROTOCOL_SWM_UPDATE)).toHaveLength(1);
    expect(calls).toHaveLength(2);
    expect(await Promise.all(assets.map(f.contains))).toEqual(assets.map(() => true));
  }, 15_000);

  it('applies sealed KAs independently, rejects a share bound to a different sender and retries only the temporarily blocked KA', async () => {
    const f = await pair();
    const [first, rejected, blocked, last] = await Promise.all([
      f.share('first', 1n), f.share('rejected', 2n, f.b.peerId), f.share('blocked', 3n), f.share('last', 4n),
    ]);
    const apply = f.apply.getMockImplementation()!;
    f.apply.mockImplementation(async (envelope, peerId) => {
      if (envelope.length === blocked.length && envelope.every((value, index) => value === blocked[index])) {
        throw new Error('store temporarily unavailable');
      }
      return apply(envelope, peerId);
    });
    const results = await Promise.all([first, rejected, blocked, last].map(envelope =>
      f.batcher.send(f.b.peerId, route, envelope, options)));
    expect(results.map(result => classifySendResult(f.b.peerId, result).outcome)).toEqual([
      'delivered', 'rejected', 'retryable', 'delivered',
    ]);
    expect(f.calls.mock.calls.map(([, protocol]) => protocol)).toEqual([PROTOCOL_SWM_UPDATE_BATCH]);
    expect(f.apply.mock.calls).toEqual([first, rejected, blocked, last].map(envelope => [envelope, f.a.peerId]));
    expect(await Promise.all(['first', 'rejected', 'blocked', 'last'].map(f.contains))).toEqual([true, false, false, true]);
    f.apply.mockImplementation(apply);
    const retry = await f.batcher.send(f.b.peerId, route, blocked, options);
    expect(classifySendResult(f.b.peerId, retry).outcome).toBe('delivered');
    expect(f.calls.mock.calls.map(([, protocol]) => protocol)).toEqual([PROTOCOL_SWM_UPDATE_BATCH, PROTOCOL_SWM_UPDATE]);
    const [retriedEnvelope, from] = f.apply.mock.calls.at(-1)!;
    expect(Uint8Array.from(retriedEnvelope)).toEqual(blocked);
    expect(from).toBe(f.a.peerId);
    expect(await f.contains('blocked')).toBe(true);
  }, 15_000);

  it('uses the old protocol per KA for a legacy peer, even when its batch advertisement was stale', async () => {
    const f = await pair({ legacy: true });
    const [first, second] = await Promise.all([f.share('newer', 5n), f.share('older', 6n)]);
    const assertDelivered = (results: Awaited<ReturnType<SwmUpdateBatcher['send']>>[]) => {
      expect(results.map(result => classifySendResult(f.b.peerId, result).outcome)).toEqual(['delivered', 'delivered']);
    };
    assertDelivered(await Promise.all([first, second].map(envelope =>
      f.batcher.send(f.b.peerId, route, envelope, options))));
    expect(f.calls.mock.calls.map(([, protocol]) => protocol)).toEqual([PROTOCOL_SWM_UPDATE, PROTOCOL_SWM_UPDATE]);
    f.calls.mockClear();
    const stale = new SwmUpdateBatcher(f.sender, async () => true);
    assertDelivered(await Promise.all([first, second].map(envelope =>
      stale.send(f.b.peerId, { ...route, kind: 'curator' }, envelope, options))));
    expect(f.calls.mock.calls.map(([, protocol]) => protocol)).toEqual([
      PROTOCOL_SWM_UPDATE_BATCH, PROTOCOL_SWM_UPDATE, PROTOCOL_SWM_UPDATE,
    ]);
    expect(await f.contains('newer')).toBe(true);
    expect(await f.contains('older')).toBe(true);
  }, 15_000);

  it('correlates the detached fan-out with the existing per-operation acknowledgements', async () => {
    const f = await pair();
    const acknowledgements = vi.fn();
    const quorum = { track: vi.fn(), onAck: acknowledgements };
    const inFlight = new Set<Promise<void>>();
    const agent = Object.create(DKGAgent.prototype) as DKGAgent;
    Object.assign(agent, {
      messenger: f.sender,
      offerOwnerTieV1: () => {},
      gossipWireIdFor: () => RELAYED_CG,
      swmSubstrateMaxMembers: 4,
      selectSwmFanoutPeersForActiveShare: () => ({ selectedPeers: [f.b.peerId] }),
      shareHolderCoresV1: async () => ({ cores: [], wanted: false }),
      getOrCreateSwmAckQuorum: () => quorum,
      substrateFanoutBookkeeper: () => ({ recordOutcome: () => {} }),
      recordSwmFanoutPeerRecord: () => {},
      inFlightSubstrateFanOuts: inFlight,
      log: { info: () => {}, warn: () => {} },
    });
    const values = ['fanout-one', 'fanout-two'];
    const envelopes = await Promise.all(values.map((value, index) => f.share(value, BigInt(10 + index))));
    await Promise.all(values.map((value, index) => {
      const envelope = envelopes[index];
      const payload = { ...createCapturedWorkspaceGossipPayload(envelope, {
        source: 'agent-roster', members: [f.b.peerId], complete: true,
      }), envelope };
      return agent.publishWorkspaceGossip(RELAYED_CG, payload, createOperationContext('share'), null,
        `op-${value}`, { subGraphName: REPORTS }, f.batcher);
    }));
    await Promise.all(inFlight);
    expect(f.calls.mock.calls.map(([, protocol]) => protocol)).toEqual([PROTOCOL_SWM_UPDATE_BATCH]);
    expect(quorum.track.mock.calls.map(([request]) => request.shareOperationId)).toEqual(values.map(value => `op-${value}`));
    expect(acknowledgements.mock.calls).toEqual(values.map(value => [`op-${value}`, f.b.peerId]));
    expect(await Promise.all(values.map(f.contains))).toEqual([true, true]);
  }, 15_000);

  it('gives each strict curator gate its own verdict over one encrypted request', async () => {
    const f = await pair({ privateGraph: true });
    const agent = Object.create(DKGAgent.prototype) as DKGAgent;
    Object.assign(agent, {
      config: { swmAwaitCuratorAck: true },
      isPrivateContextGraph: async () => true,
      resolveCuratorPeerIdsForCg: async () => ({ peerIds: [f.b.peerId], curatorIsLocal: false }),
      log: { info: () => {}, debug: () => {} },
    });
    const [first, second] = await Promise.all([f.share('accepted', 7n), f.share('refused', 8n, f.b.peerId)]);
    const confirmations = await Promise.all([first, second].map(async (envelope) => {
      const confirm = await agent.buildCuratorAckConfirmer(RELAYED_CG, null, { curatorAckTimeoutMs: options.timeoutMs },
        createOperationContext('share'), { sender: f.batcher, subGraphName: REPORTS });
      const payload = { ...createResolveCurrentWorkspaceGossipPayload(envelope), envelope };
      return confirm!(payload.message, payload);
    }));
    expect(confirmations).toEqual([{ applied: true }, { applied: false, rejected: true }]);
    expect(f.calls.mock.calls.map(([, protocol]) => protocol)).toEqual([PROTOCOL_SWM_UPDATE_BATCH]);
    expect(await f.contains('accepted')).toBe(true);
    expect(await f.contains('refused')).toBe(false);
  }, 15_000);
});

it('rejects truncated or over-limit batches before dispatching any entries', async () => {
  const apply = vi.fn(async () => bytes());
  await expect(handleSwmUpdateBatch(bytes(2, 0, 0, 0, 1, 42, 0, 0, 0, 2, 43), apply)).rejects.toThrow('entry length');
  await expect(handleSwmUpdateBatch(bytes(51), apply)).rejects.toThrow('Invalid SWM batch size or count');
  expect(apply).not.toHaveBeenCalled();
});

it('keeps every item retryable when a peer replies with an invalid ordered result', async () => {
  const sendReliable = vi.fn();
  const sendRequestOwned = vi.fn(async () => ({
    delivered: true as const, response: bytes(0, 9), attempts: 1, messageId: 'invalid-reply',
  }));
  const batcher = new SwmUpdateBatcher({ sendReliable, sendRequestOwned }, async () => true);
  const results = await Promise.all([bytes(42), bytes(43)].map(envelope =>
    batcher.send('peer', { ...route, kind: 'curator' }, envelope, options)));
  expect(results.map(result => classifySendResult('peer', result).outcome)).toEqual(['retryable', 'retryable']);
  expect(sendReliable).not.toHaveBeenCalled();
});
