// SPDX-License-Identifier: Apache-2.0

/**
 * A curator that cannot read its private graph's member list when a join
 * request arrives: through the request handler of a running agent, as the
 * requester's outbox sends the request again and again.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { DKGEvent, PROTOCOL_JOIN_REQUEST } from '@origintrail-official/dkg-core';
import { ethers } from 'ethers';
import {
  DKGAgent,
  agentFromPrivateKey,
  signAgentDelegation,
  type ContextGraphJoinPolicyRecord,
  type ContextGraphJoinPolicyStore,
} from '../src/index.js';
import { joinDelegationScope } from '../src/dkg-agent-helpers.js';

const CONTEXT_GRAPH = 'join-admission-list-unread';
const CARRIER = '12D3KooWJoinAdmissionListCarrier';
const UNANSWERED = { name: 'RetryableJoinAdmissionError' };
const UNREAD = { kind: 'unavailable', reason: 'chain-access-policy-timeout', onChainId: 7n } as const;

describe('a join request while the curator cannot read its member list', () => {
  const agents: DKGAgent[] = [];

  afterEach(async () => {
    vi.restoreAllMocks();
    await Promise.all(agents.splice(0).map((agent) => agent.stop().catch(() => {})));
  });

  async function curator() {
    const chain = new MockChainAdapter();
    let policy: ContextGraphJoinPolicyRecord | null = null;
    const agent = await DKGAgent.create({
      name: 'ListUnreadCurator', listenHost: '127.0.0.1', listenPort: 0, skills: [], chainAdapter: chain,
      contextGraphJoinPolicyStore: {
        load: async () => policy,
        saveWithAudit: async (record: ContextGraphJoinPolicyRecord) => { policy = { ...record }; },
        appendAudit: async () => {},
        getAutomaticApprovalUsage: async () => ({ contextGraphApprovalsLastHour: 0, nodeApprovalsLastHour: 0 }),
        getAutomaticApprovalRepair: async () => null,
      } as unknown as ContextGraphJoinPolicyStore,
    });
    agents.push(agent);
    await agent.start();
    const owner = await agent.registerAgent('owner', { framework: 'test' });
    (agent as any).defaultAgentAddress = owner.agentAddress;
    const notices: string[] = [];
    agent.eventBus.on(DKGEvent.JOIN_REQUEST_RECEIVED, (data) => { notices.push((data as { agentAddress: string }).agentAddress); });
    const createGraph = (id: string) => agent.createContextGraph({
      id, name: 'Unread member list', description: '', accessPolicy: 1, callerAgentAddress: owner.agentAddress,
    });
    await createGraph(CONTEXT_GRAPH);

    const requester = async (
      name: string, invited: boolean,
      { graph = CONTEXT_GRAPH, carrier = CARRIER, wallet = ethers.Wallet.createRandom() as ethers.HDNodeWallet } = {},
    ) => {
      await (agent as any).persistAgentToStore(agentFromPrivateKey(wallet.privateKey, name));
      if (invited) await agent.inviteAgentToContextGraph(graph, wallet.address, owner.agentAddress);
      const issuedAtMs = Date.now();
      const delegation = await signAgentDelegation({
        agentAddress: wallet.address, scope: joinDelegationScope(chain.deploymentId, graph),
        issuedAtMs, expiresAtMs: issuedAtMs + 60 * 60_000, delegateePeerId: carrier,
        delegateeOpKey: ethers.Wallet.createRandom().address, agentPrivateKey: wallet.privateKey,
      });
      const payload = new TextEncoder().encode(JSON.stringify({ contextGraphId: graph, delegation, agentName: name }));
      const handler = (agent as any).messenger.handlers.get(PROTOCOL_JOIN_REQUEST);
      return {
        send: async () => JSON.parse(new TextDecoder().decode(await handler(payload, carrier))),
        sendLocally: () => agent.processIncomingJoinRequest(graph, delegation, name, agent.peerId),
        reject: () => agent.rejectJoinRequest(graph, wallet.address, owner.agentAddress),
        status: () => agent.getJoinRequestStatus(graph, wallet.address),
        listed: async () => (await agent.listPendingJoinRequests(graph, owner.agentAddress))
          .some(({ agentAddress }) => agentAddress.toLowerCase() === wallet.address.toLowerCase()),
        notices: () => notices.filter((address) => address.toLowerCase() === wallet.address.toLowerCase()).length,
        wallet,
        repair: () => agent.getRetryableContextGraphJoinAdmission(graph, delegation),
      };
    };
    /** From here on the chain does not say who the members are; the result ends that. */
    const chainFallsSilent = (): (() => void) => {
      const silent = vi.spyOn(agent as any, 'resolveSwmRegisteredAuthority').mockResolvedValue(UNREAD);
      return () => silent.mockRestore();
    };
    const failNextPreflight = (reason: typeof UNREAD.reason | 'chain-participant-authority-invalid' | 'finalized-name-absence-unaccepted') => {
      const prepare = agent.prepareInviteAgentToContextGraph.bind(agent);
      return vi.spyOn(agent, 'prepareInviteAgentToContextGraph')
        .mockImplementationOnce(async (...args) => {
          vi.spyOn(agent, 'resolveRegisteredContextGraphAuthority').mockResolvedValueOnce({ ...UNREAD, reason });
          return prepare(...args);
        });
    };
    return { agent, owner, requester, createGraph, chainFallsSilent, failNextPreflight };
  }

  it.each([['an invited agent', true], ['a stranger', false]] as const)(
    'shows the owner the request of %s once, leaves it unanswered, and decides the repeat', async (_who, invited) => {
      const { requester, chainFallsSilent } = await curator();
      const joiner = await requester('joiner', invited);

      const chainAnswers = chainFallsSilent();
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await expect(joiner.send()).rejects.toMatchObject(UNANSWERED);
        expect(await joiner.listed()).toBe(true);
        expect(joiner.notices()).toBe(1);
      }

      chainAnswers();
      await expect(joiner.send()).resolves.toMatchObject(invited ? { ok: true, alreadyMember: true } : { ok: true, status: 'pending' });
      expect(await joiner.status()).toBe(invited ? 'approved' : 'pending');
      expect(await joiner.listed()).toBe(!invited);
      expect(joiner.notices()).toBe(1);
    }, 30_000,
  );

  it('keeps an invited member pending when only the live preflight loses its chain read', async () => {
    const { agent, requester, failNextPreflight } = await curator();
    const member = await requester('invited', true);
    const repair = vi.spyOn(agent, 'markRetryableContextGraphJoinAdmission');
    const attempt = failNextPreflight(UNREAD.reason);
    await expect(member.send()).rejects.toMatchObject(UNANSWERED);
    expect(attempt).toHaveBeenCalledOnce();
    expect(repair).not.toHaveBeenCalled();
    expect(await member.status()).toBe('pending');
    expect(await member.listed()).toBe(true);
    expect(member.notices()).toBe(1);
    await expect(member.send()).resolves.toMatchObject({ ok: true, alreadyMember: true });
    expect(await member.status()).toBe('approved');
    expect(member.notices()).toBe(1);
  }, 30_000);

  it.each(['chain-participant-authority-invalid', 'finalized-name-absence-unaccepted'] as const)(
    'propagates %s at live preflight without scheduling repair', async reason => {
      const { agent, requester, failNextPreflight } = await curator();
      const member = await requester('invited', true);
      const repair = vi.spyOn(agent, 'markRetryableContextGraphJoinAdmission');
      const attempt = failNextPreflight(reason);
      await expect(member.send()).resolves.toMatchObject({ ok: false, error: expect.stringContaining(reason) });
      expect(attempt).toHaveBeenCalledOnce();
      expect(repair).not.toHaveBeenCalled();
      expect(await member.listed()).toBe(false);
      expect(member.notices()).toBe(0);
    }, 30_000,
  );

  it('retains the retry marker if an already-member refresh fails after live preflight', async () => {
    const { agent, requester } = await curator();
    const member = await requester('invited', true);
    const repair = vi.spyOn(agent, 'markRetryableContextGraphJoinAdmission');
    const commit = vi.spyOn(agent, 'commitPreparedInviteAgentToContextGraph')
      .mockRejectedValueOnce(new Error('member refresh write interrupted'));
    await expect(member.send()).rejects.toMatchObject(UNANSWERED);
    expect(commit).toHaveBeenCalledOnce();
    expect(member.repair()).toEqual({ policyEpoch: undefined });
    expect(repair).toHaveBeenCalledWith(CONTEXT_GRAPH, expect.objectContaining({
      agentAddress: member.wallet.address,
    }), undefined);
    await expect(member.send()).resolves.toMatchObject({ ok: true, alreadyMember: true });
    expect(member.repair()).toBeNull();
    expect(member.notices()).toBe(0);
  }, 30_000);

  it('leaves a local member pending when only the live preflight times out', async () => {
    const { agent, requester, failNextPreflight } = await curator();
    const local = await requester('local-invited', true, { carrier: agent.peerId });
    const attempt = failNextPreflight(UNREAD.reason);
    await expect(local.sendLocally()).resolves.toEqual({
      status: 'pending', autoApproved: false, reason: 'member-list-unread',
    });
    expect(attempt).toHaveBeenCalledOnce();
    expect(await local.listed()).toBe(true);
    expect(local.repair()).toBeNull();
    expect(local.notices()).toBe(1);
  }, 30_000);

  it('does not refuse a request that finds no room among the pending ones', async () => {
    const { agent, requester, chainFallsSilent } = await curator();
    const member = await requester('invited', true);
    const chainAnswers = chainFallsSilent();
    vi.spyOn(agent, 'countPendingJoinRequests').mockResolvedValue(1_000);

    await expect(member.send()).rejects.toMatchObject({ ...UNANSWERED, message: expect.stringContaining('could not be read') });
    expect(await member.status()).toBeNull();
    chainAnswers();
    await expect(member.send()).resolves.toMatchObject({ ok: true, alreadyMember: true });
  }, 30_000);

  it('neither refuses nor reopens the repeat of an approved request', async () => {
    const { requester, chainFallsSilent } = await curator();
    const member = await requester('invited', true);
    const chainAnswers = chainFallsSilent();
    await expect(member.send()).rejects.toMatchObject(UNANSWERED);
    chainAnswers();
    await expect(member.send()).resolves.toMatchObject({ ok: true, alreadyMember: true });
    expect(await member.status()).toBe('approved');

    const chainAnswersAgain = chainFallsSilent();
    await expect(member.send()).rejects.toMatchObject(UNANSWERED);
    expect(await member.status()).toBe('approved');
    expect(member.notices()).toBe(1);
    chainAnswersAgain();
    await expect(member.send()).resolves.toMatchObject({ ok: true, alreadyMember: true });
  }, 30_000);

  it('keeps the owner\'s rejection of a listed agent when the outbox repeats the request', async () => {
    const { requester, chainFallsSilent } = await curator();
    const member = await requester('invited', true);
    const chainAnswers = chainFallsSilent();
    await expect(member.send()).rejects.toMatchObject(UNANSWERED);
    await member.reject();

    chainAnswers();
    const answer = await member.send();
    expect(answer).toMatchObject({ ok: false, error: expect.stringMatching(/already rejected/) });
    expect(await member.status()).toBe('rejected');
  }, 30_000);

  it('stores and answers a request handed in on the owner\'s own node, which no outbox repeats', async () => {
    const { agent, requester, chainFallsSilent } = await curator();
    const local = await requester('local', false, { carrier: agent.peerId });
    chainFallsSilent();

    await expect(local.sendLocally()).resolves.toEqual({ status: 'pending', autoApproved: false, reason: 'member-list-unread' });
    expect(await local.listed()).toBe(true);
    expect(local.notices()).toBe(1);
  }, 30_000);

  it('counts an answer owed for one graph for the sender\'s requests to the others, until all are given', async () => {
    const { requester, createGraph, chainFallsSilent } = await curator();
    const first = await requester('one-agent', true);
    const others = [];
    for (const graph of [`${CONTEXT_GRAPH}-2`, `${CONTEXT_GRAPH}-3`]) {
      await createGraph(graph);
      others.push(await requester('one-agent', true, { graph, wallet: first.wallet }));
    }
    const [second, third] = others;
    const started = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(started);
    const chainAnswers = chainFallsSilent();
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expect(first.send()).rejects.toMatchObject(UNANSWERED);
      await expect(second.send()).rejects.toMatchObject(UNANSWERED);
    }
    // The third graph's first request is the seventh within a minute.
    const overLimit = { ...UNANSWERED, message: expect.stringMatching(/agent rate limit/) };
    await expect(third.send()).rejects.toMatchObject(overLimit);

    // The chain is back. With two of three answered, the last is still owed.
    chainAnswers();
    clock.mockReturnValue(started + 61_000);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expect(first.send()).resolves.toMatchObject({ ok: true });
      await expect(second.send()).resolves.toMatchObject({ ok: true });
    }
    await expect(third.send()).rejects.toMatchObject(overLimit);
    clock.mockReturnValue(started + 122_000);
    await expect(third.send()).resolves.toMatchObject({ ok: true });

    // Nothing is owed any more: over the limit the sender is refused.
    for (let attempt = 0; attempt < 5; attempt += 1) await expect(third.send()).resolves.toMatchObject({ ok: true });
    await expect(third.send()).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/agent rate limit/) });
  }, 60_000);

  it('goes on owing an agent\'s newer request its answer when it refuses the older one', async () => {
    const { requester, chainFallsSilent } = await curator();
    const started = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(started);
    const older = await requester('one-agent', true);
    clock.mockReturnValue(started + 1);
    const newer = await requester('one-agent', false, { wallet: older.wallet });
    chainFallsSilent();
    await expect(older.send()).rejects.toMatchObject(UNANSWERED);
    for (let attempt = 0; attempt < 4; attempt += 1) await expect(newer.send()).rejects.toMatchObject(UNANSWERED);

    // The outbox repeats the older one too. That is final for it, and only for it.
    await expect(older.send()).resolves.toMatchObject({ ok: false, error: expect.stringMatching(/Stale join request/) });
    await expect(newer.send()).rejects.toMatchObject({ ...UNANSWERED, message: expect.stringMatching(/agent rate limit/) });
  }, 30_000);

  it('never refuses the repeats for their number, while a sender it owes no answer still is', async () => {
    const { agent, requester, chainFallsSilent } = await curator();
    const member = await requester('invited', true);

    // More tries within one minute than the limits per agent (6) and per peer (20) let through.
    const chainAnswers = chainFallsSilent();
    const started = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(started);
    const failures: string[] = [];
    for (let attempt = 0; attempt < 30; attempt += 1) {
      await member.send().then(
        (answer) => { throw new Error(`answered: ${JSON.stringify(answer)}`); },
        (error: Error) => {
          expect(error.name, error.message).toBe('RetryableJoinAdmissionError');
          failures.push(error.message);
        },
      );
    }
    // The limits did apply, and kept most tries away from the chain.
    expect(failures.filter((message) => message.includes('could not be read'))).toHaveLength(6);
    expect(failures.some((message) => message.includes('agent rate limit'))).toBe(true);
    expect(failures.some((message) => message.includes('peer rate limit'))).toBe(true);
    for (let attempt = 0; attempt < 6; attempt += 1) {
      agent.chargeVerifiedContextGraphJoinIngress(CONTEXT_GRAPH, 'another-agent');
    }
    expect(() => agent.chargeVerifiedContextGraphJoinIngress(CONTEXT_GRAPH, 'another-agent'))
      .toThrow(expect.objectContaining({ name: 'Error', message: expect.stringMatching(/agent rate limit/i) }));

    // Half an hour later the chain answers, and so does the curator.
    chainAnswers();
    clock.mockReturnValue(started + 30 * 60_000);
    await expect(member.send()).resolves.toMatchObject({ ok: true, alreadyMember: true });
  }, 60_000);

  it('keeps a request that was pending already through a silent repeat', async () => {
    const { requester, chainFallsSilent } = await curator();
    const stranger = await requester('stranger', false);
    await expect(stranger.send()).resolves.toMatchObject({ ok: true, status: 'pending' });

    const chainAnswers = chainFallsSilent();
    await expect(stranger.send()).rejects.toMatchObject(UNANSWERED);
    expect(await stranger.listed()).toBe(true);
    chainAnswers();
    await expect(stranger.send()).resolves.toMatchObject({ ok: true, status: 'pending' });
    expect(stranger.notices()).toBe(1);
  }, 30_000);

  it('does not open a graph on an unread member count, but shows and closes it', async () => {
    const { agent, owner, chainFallsSilent } = await curator();
    const open = { mode: 'open', maxMembers: 1, maxApprovalsPerHour: 1, acknowledgeOpenEnrollment: true } as const;
    const chainAnswers = chainFallsSilent();

    await expect(agent.setContextGraphJoinPolicy(CONTEXT_GRAPH, open, owner.agentAddress))
      .rejects.toThrow(/member list .* could not be read/);
    expect((await agent.getContextGraphJoinPolicy(CONTEXT_GRAPH, owner.agentAddress)).memberCount).toBeUndefined();

    chainAnswers();
    await expect(agent.setContextGraphJoinPolicy(CONTEXT_GRAPH, open, owner.agentAddress))
      .resolves.toMatchObject({ mode: 'open', memberCount: 1 });
    chainFallsSilent();
    await expect(agent.setContextGraphJoinPolicy(CONTEXT_GRAPH, { mode: 'manual' }, owner.agentAddress))
      .resolves.toMatchObject({ mode: 'manual' });
  }, 30_000);
});
