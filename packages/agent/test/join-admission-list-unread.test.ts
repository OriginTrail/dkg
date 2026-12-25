// SPDX-License-Identifier: Apache-2.0

/**
 * A curator that cannot read its private graph's member list when a join
 * request arrives: through the request handler of a running agent, as the
 * requester's outbox sends the request again and again.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { PROTOCOL_JOIN_REQUEST } from '@origintrail-official/dkg-core';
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
    await agent.createContextGraph({
      id: CONTEXT_GRAPH, name: 'Unread member list', description: '', accessPolicy: 1,
      callerAgentAddress: owner.agentAddress,
    });

    const requester = async (name: string, invited: boolean) => {
      const wallet = ethers.Wallet.createRandom();
      await (agent as any).persistAgentToStore(agentFromPrivateKey(wallet.privateKey, name));
      if (invited) await agent.inviteAgentToContextGraph(CONTEXT_GRAPH, wallet.address, owner.agentAddress);
      const issuedAtMs = Date.now();
      const delegation = await signAgentDelegation({
        agentAddress: wallet.address, scope: joinDelegationScope(chain.deploymentId, CONTEXT_GRAPH),
        issuedAtMs, expiresAtMs: issuedAtMs + 60 * 60_000, delegateePeerId: CARRIER,
        delegateeOpKey: ethers.Wallet.createRandom().address, agentPrivateKey: wallet.privateKey,
      });
      const payload = new TextEncoder().encode(JSON.stringify({ contextGraphId: CONTEXT_GRAPH, delegation, agentName: name }));
      const handler = (agent as any).messenger.handlers.get(PROTOCOL_JOIN_REQUEST);
      return {
        send: async () => JSON.parse(new TextDecoder().decode(await handler(payload, CARRIER))),
        status: () => agent.getJoinRequestStatus(CONTEXT_GRAPH, wallet.address),
      };
    };
    /** From here on the chain does not say who the members are; the result ends that. */
    const chainFallsSilent = (): (() => void) => {
      const silent = vi.spyOn(agent as any, 'resolveSwmRegisteredAuthority').mockResolvedValue(UNREAD);
      return () => silent.mockRestore();
    };
    return { agent, owner, requester, chainFallsSilent };
  }

  it('leaves an invited agent\'s request unanswered, and admits it when it comes again', async () => {
    const { requester, chainFallsSilent } = await curator();
    const member = await requester('invited', true);

    const chainAnswers = chainFallsSilent();
    await expect(member.send()).rejects.toMatchObject({ name: 'RetryableJoinAdmissionError' });
    expect(await member.status()).toBeNull();

    chainAnswers();
    await expect(member.send()).resolves.toMatchObject({ ok: true, alreadyMember: true });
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

  it('stores a stranger\'s request as pending when the list was read, and keeps it so through a silent repeat', async () => {
    const { requester, chainFallsSilent } = await curator();
    const stranger = await requester('stranger', false);

    await expect(stranger.send()).resolves.toMatchObject({ ok: true, status: 'pending' });
    expect(await stranger.status()).toBe('pending');

    const chainAnswers = chainFallsSilent();
    await expect(stranger.send()).rejects.toMatchObject({ name: 'RetryableJoinAdmissionError' });
    expect(await stranger.status()).toBe('pending');
    chainAnswers();
    await expect(stranger.send()).resolves.toMatchObject({ ok: true, status: 'pending' });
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
