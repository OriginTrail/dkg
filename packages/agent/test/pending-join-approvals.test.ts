import { afterEach, describe, expect, it, vi } from 'vitest';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import {
  InMemoryMessageIdempotencyStore,
  InMemoryProtocolOutboxStore,
  Logger,
  PROTOCOL_JOIN_REQUEST,
  PROTOCOL_MESSAGE,
  type BoundedProtocolOutboxStore,
  type ProtocolRouter,
} from '@origintrail-official/dkg-core';
import { DKGAgent } from '../src/index.js';
import { Messenger } from '../src/p2p/messenger.js';
import { listQueuedJoinApprovals, noteJoinMessageDelivered } from '../src/pending-join-approvals.js';

const MEMBER = '0xAbCdEf0123456789aBcDeF0123456789ABCDEF01';
const MEMBER_PEER = '12D3KooWQz2bQbQueABKRSjV9koF8VYsXk5TdCsUmPf5zAEZg3q6';
const OTHER_PEER = '12D3KooWN2xGzKWhu1yQvZUnTHMVJeFWF9v7p7ZV8VudCHNZhKt6';
const BACKOFFS = [5_000, 15_000, 30_000];

const encode = (body: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(body));
const approval = (contextGraphId: string, requestGeneration = 'generation') => ({
  type: 'join-approved', contextGraphId, agentAddress: MEMBER, requestGeneration,
  curatorDialAddress: `/ip4/192.0.2.1/tcp/9090/p2p/${OTHER_PEER}`,
});

describe('listQueuedJoinApprovals', () => {
  /** A messenger with a real outbox; `offline` peers can't be reached. */
  function setUp(outboxStore: BoundedProtocolOutboxStore = new InMemoryProtocolOutboxStore()) {
    const state = { now: 1_000_000, offline: new Set([MEMBER_PEER]) };
    const send = async (peerId: string): Promise<Uint8Array> => {
      if (state.offline.has(peerId)) throw new Error('connection reset');
      return encode({ ok: true });
    };
    const messenger = new Messenger({
      router: { send } as unknown as ProtocolRouter,
      outboxStore,
      idempotencyStore: new InMemoryMessageIdempotencyStore(),
      clock: () => state.now,
      backoffs: BACKOFFS,
    });
    return { messenger, state };
  }

  it('lists the approval that waits, none that was delivered and no other kind of message', async () => {
    const { messenger, state } = setUp();
    const toMember = (protocol: string, body: unknown) => messenger.sendReliable(MEMBER_PEER, protocol, encode(body));
    await toMember(PROTOCOL_JOIN_REQUEST, approval('waiting'));
    await toMember(PROTOCOL_JOIN_REQUEST, { ...approval('rejected'), type: 'join-rejected' });
    await toMember(PROTOCOL_JOIN_REQUEST, { contextGraphId: 'requested', delegation: { agentAddress: MEMBER } });
    await toMember(PROTOCOL_MESSAGE, approval('chat'));
    await messenger.sendReliable(OTHER_PEER, PROTOCOL_JOIN_REQUEST, encode(approval('delivered')));
    expect(messenger.outboxSize(), 'queued messages of all kinds').toBe(4);

    // toEqual: an entry carries nothing else, neither the address nor the generation in the message.
    const waiting = {
      contextGraphId: 'waiting', agentAddress: MEMBER,
      attempts: 1, firstFailureAt: 1_000_000, nextAttemptAt: 1_005_000, lastError: 'connection reset',
    };
    expect(listQueuedJoinApprovals(messenger)).toEqual([waiting]);

    state.now = 1_006_000;
    await messenger.processOutboxTick(state.now);
    expect(listQueuedJoinApprovals(messenger)).toEqual([{ ...waiting, attempts: 2, nextAttemptAt: 1_021_000 }]);

    state.offline.clear();
    state.now = 1_021_000;
    await messenger.processOutboxTick(state.now);
    expect(listQueuedJoinApprovals(messenger)).toEqual([]);
  });

  it('fails instead of claiming that nothing waits when the outbox does not show its messages', async () => {
    const store = new InMemoryProtocolOutboxStore();
    Object.defineProperty(store, 'getEntry', { value: undefined });
    const { messenger } = setUp(store);
    expect(listQueuedJoinApprovals(messenger)).toEqual([]);
    await messenger.sendReliable(MEMBER_PEER, PROTOCOL_JOIN_REQUEST, encode(approval('waiting')));
    expect(() => listQueuedJoinApprovals(messenger)).toThrow('approvals still to deliver are unknown');
  });

  it('leaves out a row that can\'t be read, logs it once and still tells the others', async () => {
    const store = new InMemoryProtocolOutboxStore();
    const { messenger } = setUp(store);
    const queue = (messageId: string, body: unknown) =>
      messenger.sendReliable(MEMBER_PEER, PROTOCOL_JOIN_REQUEST, encode(body), { messageId });
    await queue('truncated', approval('damaged'));
    await queue('garbage', approval('damaged'));
    await queue('good', approval('waiting'));
    await queue('copy', approval('arrives'));
    const getEntry = store.getEntry.bind(store);
    vi.spyOn(store, 'getEntry').mockImplementation((peer, protocol, messageId) => {
      const row = getEntry(peer, protocol, messageId);
      if (row && messageId === 'truncated') return { ...row, payload: row.payload.slice(0, -10) };
      if (row && messageId === 'garbage') return { ...row, payload: new Uint8Array(40).fill(0xff) };
      return row;
    });
    const logs: string[] = [];
    Logger.setSink((entry) => logs.push(entry.message));
    try {
      const listed = () => listQueuedJoinApprovals(messenger).map((entry) => entry.contextGraphId).sort();
      expect(listed()).toEqual(['arrives', 'waiting']);
      noteJoinMessageDelivered(messenger, encode(approval('arrives')), 1_000_000);
      expect(listed(), 'a delivery is noted next to rows that can\'t be read').toEqual(['waiting']);
      for (const id of ['truncated', 'garbage']) {
        expect(logs.filter((line) => line.includes(`join message ${id} can't be read`)), id).toHaveLength(1);
      }
    } finally {
      Logger.setSink(null);
    }
  });

  it('no longer lists the approval of an older request once that of a newer one arrived', async () => {
    const { messenger, state } = setUp();
    const send = (contextGraphId: string, generation: string) =>
      messenger.sendReliable(MEMBER_PEER, PROTOCOL_JOIN_REQUEST, encode(approval(contextGraphId, generation)));
    await send('graph', 'older');
    await send('other-graph', 'older');
    state.now += 1_000;
    noteJoinMessageDelivered(messenger, encode(approval('graph', 'newer')), state.now);
    expect(listQueuedJoinApprovals(messenger).map((entry) => entry.contextGraphId)).toEqual(['other-graph']);
  });

  it('still lists the approval of a newer request when that of an older one arrives', async () => {
    const { messenger, state } = setUp();
    messenger.setOutboxResponseHandler(PROTOCOL_JOIN_REQUEST, ({ requestPayload }) =>
      noteJoinMessageDelivered(messenger, requestPayload));
    const send = (generation: string) =>
      messenger.sendReliable(MEMBER_PEER, PROTOCOL_JOIN_REQUEST, encode(approval('graph', generation)));
    await send('older');
    state.now += 1_000;
    await send('newer');
    state.offline.clear();
    state.now = 1_005_000;
    await messenger.processOutboxTick(state.now);
    expect(messenger.outboxSize(), 'only the older one was due').toBe(1);
    expect(listQueuedJoinApprovals(messenger)).toMatchObject([{ contextGraphId: 'graph', firstFailureAt: 1_001_000 }]);
  });

  it('settles the older approval when the outbox delivers the newer one first', async () => {
    const store = new InMemoryProtocolOutboxStore();
    const { messenger, state } = setUp(store);
    messenger.setOutboxResponseHandler(PROTOCOL_JOIN_REQUEST, ({ requestPayload }) =>
      noteJoinMessageDelivered(messenger, requestPayload));
    const send = (generation: string) => messenger.sendReliable(
      MEMBER_PEER, PROTOCOL_JOIN_REQUEST, encode(approval('graph', generation)), { messageId: generation });
    await send('older');
    for (let i = 0; i < 2; i += 1) store.recordRetryFailure(MEMBER_PEER, PROTOCOL_JOIN_REQUEST, 'older', 'connection reset', state.now);
    state.now += 1_000;
    await send('newer');
    state.offline.clear();
    state.now += 5_000;
    await messenger.processOutboxTick(state.now);
    expect(messenger.listOutboxMetadata().map((row) => row.messageId)).toEqual(['older']);
    expect(listQueuedJoinApprovals(messenger)).toEqual([]);
  });
});

describe('DKGAgent.listPendingJoinApprovalRetries', () => {
  const agents: DKGAgent[] = [];
  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(agents.splice(0).map((agent) => agent.stop().catch(() => {})));
  });

  it('lists each approval once, until the member has it, for the owner of the graph only', async () => {
    const agent = await DKGAgent.create({
      name: 'PendingApprovals', listenHost: '127.0.0.1', listenPort: 0, skills: [],
      chainAdapter: new MockChainAdapter(),
      messengerStores: {
        outboxStore: new InMemoryProtocolOutboxStore(),
        idempotencyStore: new InMemoryMessageIdempotencyStore(),
      },
    });
    agents.push(agent);
    expect(await agent.listPendingJoinApprovalRetries(), 'before the start').toEqual([]);
    await agent.start();
    const [owner, otherOwner, joiner] = [
      await agent.registerAgent('owner', { framework: 'test' }),
      await agent.registerAgent('other-owner', { framework: 'test' }),
      await agent.registerAgent('joiner', { framework: 'test' }),
    ];
    (agent as any).defaultAgentAddress = owner.agentAddress;

    let online = false;
    const realSend = (agent as any).messenger.router.send.bind((agent as any).messenger.router);
    vi.spyOn((agent as any).messenger.router, 'send').mockImplementation(async (...args: any[]) => {
      if (args[1] !== PROTOCOL_JOIN_REQUEST) return realSend(...args);
      if (!online) throw new Error('connection reset');
      return encode({ ok: true });
    });
    vi.spyOn(agent.discovery, 'findAgents').mockResolvedValue([
      { agentAddress: joiner.agentAddress, peerId: MEMBER_PEER },
    ] as any);

    const graphs = [['owned', owner], ['of-the-other-owner', otherOwner]] as const;
    for (const [id, curator] of graphs) {
      await agent.createContextGraph({
        id, name: id, description: '', accessPolicy: 1, callerAgentAddress: curator.agentAddress,
      });
      await agent.storePendingJoinRequest(id, await agent.signJoinRequest(id, joiner.agentAddress), 'joiner');
      await agent.approveJoinRequest(id, joiner.agentAddress, curator.agentAddress);
    }
    const listed = async (caller?: string) => (await agent.listPendingJoinApprovalRetries(caller))
      .map(({ contextGraphId, agentAddress, attempts }) => [contextGraphId, agentAddress.toLowerCase(), attempts]);
    const member = joiner.agentAddress.toLowerCase();
    // The approval is sent after approveJoinRequest has answered.
    await vi.waitFor(() => expect(agent.messenger.outboxSize()).toBe(2), { timeout: 10_000 });

    expect(await listed(owner.agentAddress)).toEqual([['owned', member, 1]]);
    expect(await listed(otherOwner.agentAddress)).toEqual([['of-the-other-owner', member, 1]]);
    expect(await listed(), 'without an agent the node speaks for its default agent').toEqual([['owned', member, 1]]);
    expect(await listed(joiner.agentAddress), 'an agent that owns neither graph').toEqual([]);

    // Every redelivery queues a copy of its own.
    expect(await agent.redeliverJoinApproval('owned', joiner.agentAddress)).toMatchObject({ delivered: false });
    expect(agent.messenger.outboxSize()).toBe(3);
    expect(await listed(owner.agentAddress)).toEqual([['owned', member, 2]]);

    // Once one of them has arrived, the member has the approval, whatever is still queued.
    online = true;
    expect(await agent.redeliverJoinApproval('owned', joiner.agentAddress)).toMatchObject({ delivered: true });
    expect(agent.messenger.outboxSize(), 'copies still queued').toBe(3);
    expect(await listed(owner.agentAddress)).toEqual([]);
    expect(await listed(otherOwner.agentAddress)).toEqual([['of-the-other-owner', member, 1]]);
  }, 60_000);

  it('counts an approval as arrived when the outbox itself delivers one of its copies', async () => {
    const agent = await DKGAgent.create({
      name: 'PendingApprovalCopies', listenHost: '127.0.0.1', listenPort: 0, skills: [],
      chainAdapter: new MockChainAdapter(),
    });
    agents.push(agent);
    const outboxStore = new InMemoryProtocolOutboxStore();
    let online = false;
    agent.messenger = new Messenger({
      router: { send: async () => {
        if (!online) throw new Error('connection reset');
        return encode({ ok: true });
      } } as unknown as ProtocolRouter,
      outboxStore, idempotencyStore: new InMemoryMessageIdempotencyStore(), clock: () => 1_000_000, backoffs: BACKOFFS,
    });
    agent.messenger.setOutboxResponseHandler(PROTOCOL_JOIN_REQUEST, (result) => agent.handleJoinRequestOutboxResponse(result));
    await agent.messenger.sendReliable(MEMBER_PEER, PROTOCOL_JOIN_REQUEST, encode(approval('graph')), { messageId: 'due-late' });
    for (let i = 0; i < 2; i += 1) outboxStore.recordRetryFailure(MEMBER_PEER, PROTOCOL_JOIN_REQUEST, 'due-late', 'connection reset', 1_000_000);
    await agent.messenger.sendReliable(MEMBER_PEER, PROTOCOL_JOIN_REQUEST, encode(approval('graph')), { messageId: 'due-soon' });
    expect(listQueuedJoinApprovals(agent.messenger)).toMatchObject([{ attempts: 4, nextAttemptAt: 1_005_000 }]);

    online = true;
    await agent.messenger.processOutboxTick(1_005_000);
    expect(agent.messenger.listOutboxMetadata().map((row) => row.messageId)).toEqual(['due-late']);
    expect(listQueuedJoinApprovals(agent.messenger)).toEqual([]);
  });
});
