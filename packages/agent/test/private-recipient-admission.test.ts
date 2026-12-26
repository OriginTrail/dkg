import { afterEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { contextGraphDataGraphUri, contextGraphMetaGraphUri, DKG_ONTOLOGY } from '@origintrail-official/dkg-core';
import { DKGAgent, agentFromPrivateKey, revokeCustodialWorkspaceEncryptionKey } from '../src/index.js';
import { signAgentDelegation } from '../src/auth/agent-delegation.js';
import { joinDelegationScope } from '../src/dkg-agent-helpers.js';

const agents: DKGAgent[] = [];
afterEach(async () => { for (const agent of agents.splice(0)) await agent.stop().catch(() => {}); });
async function boot(privateGraph = true) {
  const agent = await DKGAgent.create({ name: 'admission-test', listenHost: '127.0.0.1', listenPort: 0, chainAdapter: new MockChainAdapter() });
  agents.push(agent);
  await agent.start();
  const owner = await agent.registerAgent('owner');
  (agent as any).defaultAgentAddress = owner.agentAddress;
  const graph = 'programs';
  await agent.createContextGraph({ id: graph, name: 'Programs', description: '', accessPolicy: privateGraph ? 1 : 0, callerAgentAddress: owner.agentAddress });
  return { agent, owner, graph };
}
describe('private participant readiness at common admission boundary', () => {
  it('rejects missing encryption key before membership changes', async () => {
    const { agent, owner, graph } = await boot();
    const target = ethers.Wallet.createRandom().address;
    const before = await (agent as any).getPrivateContextGraphParticipants(graph);
    await expect(agent.inviteAgentToContextGraph(graph, target, owner.agentAddress)).rejects.toThrow(/PRIVATE_RECIPIENT_NOT_READY/);
    expect(await (agent as any).getPrivateContextGraphParticipants(graph)).toEqual(before);
  });
  it('looks up a member this node has not met, and adds it once its profile is there', async () => {
    const { agent, owner, graph } = await boot();
    const member = agentFromPrivateKey(ethers.Wallet.createRandom().privateKey, 'member');
    // Only the network is replaced: what an Edge gets from a Core's phonebook.
    const lookUp = vi.spyOn(agent, 'ensureAgentsInOnDemandPhonebook').mockImplementation(async (wallets) => {
      await (agent as any).persistAgentToStore(member);
      return new Set(wallets);
    });
    await agent.inviteAgentToContextGraph(graph, member.agentAddress, owner.agentAddress);
    expect(await (agent as any).getPrivateContextGraphParticipants(graph)).toContain(member.agentAddress);
    expect(lookUp.mock.calls.map(([wallets, signal]) => [wallets, signal instanceof AbortSignal])).toEqual([[[member.agentAddress], true]]);
  });
  it('reads everything again after a look-up, which can take half a minute: another node of the owner adds the member', async () => {
    const { agent, owner, graph } = await boot();
    const chain = (agent as any).chain as MockChainAdapter;
    const onChainId = BigInt((await agent.registerContextGraph(graph, { callerAgentAddress: owner.agentAddress })).onChainId);
    const member = agentFromPrivateKey(ethers.Wallet.createRandom().privateKey, 'member');
    // The chain refuses to add an agent twice, so the first member list would not do.
    vi.spyOn(agent, 'ensureAgentsInOnDemandPhonebook').mockImplementation(async (wallets) => {
      await chain.addContextGraphParticipantAgent(onChainId, member.agentAddress);
      await (agent as any).persistAgentToStore(member);
      return new Set(wallets);
    });
    await agent.inviteAgentToContextGraph(graph, member.agentAddress, owner.agentAddress);
    expect(await chain.getContextGraphParticipantAgents(onChainId)).toContain(member.agentAddress);
    expect(await (agent as any).getPrivateContextGraphParticipants(graph)).toContain(member.agentAddress);
  });
  it('reads everything again after a look-up: a removal that arrived meanwhile is lifted', async () => {
    const { agent, owner, graph } = await boot();
    const member = agentFromPrivateKey(ethers.Wallet.createRandom().privateKey, 'member');
    vi.spyOn(agent, 'ensureAgentsInOnDemandPhonebook').mockImplementation(async (wallets) => {
      await (agent as any).persistAgentToStore(member);
      await agent.store.insert([{
        subject: contextGraphDataGraphUri(graph), predicate: DKG_ONTOLOGY.DKG_REVOKED_AGENT,
        object: `"${member.agentAddress}"`, graph: contextGraphMetaGraphUri(graph),
      }]);
      return new Set(wallets);
    });
    await agent.inviteAgentToContextGraph(graph, member.agentAddress, owner.agentAddress);
    expect((await (agent as any).getCgMeta(graph)).revokedAgents).toEqual([]);
    expect(await (agent as any).getPrivateContextGraphParticipants(graph)).toContain(member.agentAddress);
  });
  it('leaves the graph free for the requests of others during a look-up', async () => {
    const { agent, owner, graph } = await boot();
    const member = agentFromPrivateKey(ethers.Wallet.createRandom().privateKey, 'member');
    let othersRan = false;
    let othersRanMeanwhile = false;
    vi.spyOn(agent, 'ensureAgentsInOnDemandPhonebook').mockImplementation(async (wallets) => {
      // Join requests for the graph are taken one after the other, behind this lock.
      const others = (agent as any).withContextGraphJoinAdmissionLock(graph, async () => { othersRan = true; });
      await Promise.race([others, new Promise((resolve) => { setTimeout(resolve, 1_000); })]);
      othersRanMeanwhile = othersRan;
      await (agent as any).persistAgentToStore(member);
      return new Set(wallets);
    });
    await agent.inviteAgentToContextGraph(graph, member.agentAddress, owner.agentAddress);
    expect(othersRanMeanwhile).toBe(true);
    expect(await (agent as any).getPrivateContextGraphParticipants(graph)).toContain(member.agentAddress);
  });
  it('looks up the key of an agent whose join request came without one before it approves the request', async () => {
    const { agent, owner, graph } = await boot();
    const wallet = ethers.Wallet.createRandom();
    const member = agentFromPrivateKey(wallet.privateKey, 'member');
    const lookUp = vi.spyOn(agent, 'ensureAgentsInOnDemandPhonebook').mockResolvedValue(new Set());
    // Without a request there is nothing to look up.
    await expect(agent.approveJoinRequest(graph, member.agentAddress, owner.agentAddress)).rejects.toThrow(/No pending join request/);
    expect(lookUp).not.toHaveBeenCalled();
    // The request is read only for the graph's owner, and only for an address.
    const readRequest = vi.spyOn(agent, 'loadPendingJoinDelegation');
    const refused = [[member.agentAddress, member.agentAddress], ['not an address', owner.agentAddress]] as const;
    for (const [address, caller] of refused) {
      await agent.lookUpRecipientKeyBeforeAdmission(graph, address, caller, { ofRequest: true });
    }
    expect(readRequest).not.toHaveBeenCalled();

    await agent.storePendingJoinRequest(graph, await signAgentDelegation({
      agentAddress: member.agentAddress,
      agentPrivateKey: wallet.privateKey,
      scope: joinDelegationScope((agent as any).chain.deploymentId, graph),
      delegateePeerId: '12D3KooWSenderWithoutKeys',
      issuedAtMs: Date.now(),
      expiresAtMs: Date.now() + 60_000,
    }), 'member');
    await expect(agent.approveJoinRequest(graph, member.agentAddress, owner.agentAddress))
      .rejects.toThrow(/a verified active encryption key is required/);
    expect(await agent.getJoinRequestStatus(graph, member.agentAddress)).toBe('pending');

    lookUp.mockImplementation(async (wallets) => {
      await (agent as any).persistAgentToStore(member);
      return new Set(wallets);
    });
    await agent.approveJoinRequest(graph, member.agentAddress, owner.agentAddress);
    expect(lookUp).toHaveBeenLastCalledWith([member.agentAddress], expect.any(AbortSignal));
    expect(await (agent as any).getPrivateContextGraphParticipants(graph)).toContain(member.agentAddress);
    expect(await agent.getJoinRequestStatus(graph, member.agentAddress)).toBe('approved');
  });
  it('looks nobody up when its store cannot say whether the key is known', async () => {
    const { agent, owner, graph } = await boot();
    const lookUp = vi.spyOn(agent, 'ensureAgentsInOnDemandPhonebook');
    const query = agent.store.query.bind(agent.store);
    vi.spyOn(agent.store, 'query').mockImplementation(async (sparql, options) => {
      if (sparql.includes(DKG_ONTOLOGY.DKG_PUBLIC_ENCRYPTION_KEY)) throw new Error('the store is busy');
      return query(sparql, options);
    });
    await expect(agent.inviteAgentToContextGraph(graph, ethers.Wallet.createRandom().address, owner.agentAddress))
      .rejects.toThrow(/PRIVATE_RECIPIENT_NOT_READY.*the store is busy/);
    expect(lookUp).not.toHaveBeenCalled();
  });
  it('looks nobody up for a caller who does not own the graph, or for a public graph', async () => {
    const stranger = ethers.Wallet.createRandom().address, target = ethers.Wallet.createRandom().address;
    const closed = await boot(), open = await boot(false);
    const lookUps = [closed, open].map(({ agent }) => vi.spyOn(agent, 'ensureAgentsInOnDemandPhonebook'));
    await expect(closed.agent.inviteAgentToContextGraph(closed.graph, target, stranger)).rejects.toThrow(/Only the context graph creator/);
    await open.agent.inviteAgentToContextGraph(open.graph, target, open.owner.agentAddress);
    for (const lookUp of lookUps) expect(lookUp).not.toHaveBeenCalled();
  });
  it('admits a verified key and rejects a forged or revoked key', async () => {
    const { agent, owner, graph } = await boot();
    const member = agentFromPrivateKey(ethers.Wallet.createRandom().privateKey, 'member');
    await (agent as any).persistAgentToStore(member);
    await agent.inviteAgentToContextGraph(graph, member.agentAddress, owner.agentAddress);
    expect(await (agent as any).getPrivateContextGraphParticipants(graph)).toContain(member.agentAddress);
    const revoked = agentFromPrivateKey(ethers.Wallet.createRandom().privateKey, 'revoked');
    revokeCustodialWorkspaceEncryptionKey(revoked, revoked.workspaceEncryptionKeys[0].encryptionKeyId);
    await (agent as any).persistAgentToStore(revoked);
    await expect(agent.inviteAgentToContextGraph(graph, revoked.agentAddress, owner.agentAddress)).rejects.toThrow(/PRIVATE_RECIPIENT_NOT_READY/);
    const forged = agentFromPrivateKey(ethers.Wallet.createRandom().privateKey, 'forged');
    forged.workspaceEncryptionKeys[0].encryptionKeyProof = member.workspaceEncryptionKeys[0].encryptionKeyProof;
    await (agent as any).persistAgentToStore(forged);
    await expect(agent.inviteAgentToContextGraph(graph, forged.agentAddress, owner.agentAddress)).rejects.toThrow(/PRIVATE_RECIPIENT_NOT_READY/);
  });
  it('does not require encryption enrollment for public graphs', async () => {
    const { agent, owner, graph } = await boot(false);
    await expect(agent.inviteAgentToContextGraph(graph, ethers.Wallet.createRandom().address, owner.agentAddress)).resolves.toBeUndefined();
  });
});
