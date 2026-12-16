// SPDX-License-Identifier: Apache-2.0
import { expect, it, vi } from 'vitest';
import { PeerResolver } from '@origintrail-official/dkg-core';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { DKGAgent } from '../src/index.js';
import { linkConnections, RelayOnlyNetwork } from './_helpers/relay-only-network.js';

it('starts without waiting for the restored curator, then reconnects over the persisted circuit', async () => {
  const net = await RelayOnlyNetwork.start();
  const agents: DKGAgent[] = [];
  const base = {
    listenHost: '127.0.0.1', listenPort: 0, nodeRole: 'edge' as const, bootstrapPeers: [],
    vmReconcilerEnabled: false, syncReconcilerEnabled: false, syncOnConnectEnabled: false,
    durableSyncEnabled: false, agentProfileHeartbeatMs: 0, publicAddressesOnly: true,
  };
  try {
    const curator = await DKGAgent.create({
      ...base, name: 'Curator', chainAdapter: new MockChainAdapter(), ...await net.addressing(),
    });
    agents.push(curator);
    await curator.start();
    const hint = net.circuitAddressOf(curator);
    const ids = ['restored-member-a', 'restored-member-b'];
    let principalId = '';
    const member = await DKGAgent.create({
      ...base, name: 'Member', chainAdapter: new MockChainAdapter(), ...await net.addressing(),
      contextGraphSubscriptionRehydrationEnabled: true,
      contextGraphSubscriptionStore: {
        loadAll: async () => ids.map(id => ({
          id, subscribed: true, synced: true, sharedMemorySynced: true, metaSynced: true, syncScoped: true,
        })),
        save: async () => {}, delete: async () => {},
      },
      contextGraphMembershipStore: {
        loadAll: async () => ids.map(contextGraphId => ({
          contextGraphId, principalId, principalType: 'agent' as const, role: 'participant',
          status: 'active' as const, source: 'join-approved', updatedAt: 1,
          metadata: { curatorPeerId: curator.peerId, curatorDialAddress: hint },
        })),
        upsert: async () => {}, delete: async () => {},
      },
    });
    agents.push(member);
    principalId = (await member.registerAgent('Restored member')).agentAddress;
    await member.markDefaultAgent(principalId);
    // Stub only the graph proofs. Startup, the persisted projections, dial
    // recovery and the relay are real. No member-to-curator dial in the test.
    vi.spyOn(member as any, 'hasConfirmedMetaState').mockResolvedValue(true);
    vi.spyOn(member, 'getContextGraphAllowedAgents').mockResolvedValue([principalId]);
    vi.spyOn(member, 'resolveContextGraphSubscriptionBootstrapAuthority').mockResolvedValue({
      outcome: 'allowed', source: 'registered-chain', onChainId: 1n,
    } as never);
    const original = PeerResolver.prototype.connect;
    const release = Promise.withResolvers<void>();
    let held = false;
    const connect = vi.spyOn(PeerResolver.prototype, 'connect').mockImplementation(async function (
      this: PeerResolver, peer, options,
    ) {
      if (peer === curator.peerId && options?.recovery?.verifiedInitialAddress === hint) {
        held = true;
        await release.promise;
      }
      return original.call(this, peer, options);
    });
    let started = false;
    const startup = member.start().then(() => { started = true; });
    try {
      // If startup awaits the resolver, these cannot both be true before release.
      await vi.waitFor(() => expect({ held, started }).toEqual({ held: true, started: true }), { timeout: 10_000 });
      expect(linkConnections(net, member, curator)).toHaveLength(0);
    } finally {
      release.resolve();
      await startup;
    }
    await vi.waitFor(() => expect(linkConnections(net, member, curator)).toContainEqual(
      expect.objectContaining({ relayed: true, direction: 'outbound' }),
    ), { timeout: 15_000 });
    const recovered = connect.mock.calls.filter(([peer, opts]) =>
      peer === curator.peerId && opts?.recovery?.verifiedInitialAddress === hint);
    expect(recovered).toHaveLength(1);
  } finally {
    vi.restoreAllMocks();
    for (const agent of agents.reverse()) {
      await agent.stop();
      await agent.store.close();
    }
    await net.stop();
  }
}, 45_000);
