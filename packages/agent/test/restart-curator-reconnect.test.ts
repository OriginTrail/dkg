// SPDX-License-Identifier: Apache-2.0
import { afterEach, expect, it, vi } from 'vitest';
import { multiaddr } from '@multiformats/multiaddr';
import { PeerResolver } from '@origintrail-official/dkg-core';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { reconnectRestoredCurators } from '../src/curator-peer-connection.js';
import { DKGAgent } from '../src/index.js';
import { runJoinApprovalMetadataRecovery } from '../src/join-approval-metadata-refetch.js';
import { linkConnections, RelayOnlyNetwork } from './_helpers/relay-only-network.js';

// The reconnect and the metadata recovery are the real ones. The mocks only
// show what a start hands to them and shorten the pauses of the reconnect.
vi.mock('../src/curator-peer-connection.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/curator-peer-connection.js')>();
  return { ...original, reconnectRestoredCurators: vi.fn(original.reconnectRestoredCurators) };
});
vi.mock('../src/join-approval-metadata-refetch.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/join-approval-metadata-refetch.js')>();
  return { ...original, runJoinApprovalMetadataRecovery: vi.fn(original.runJoinApprovalMetadataRecovery) };
});
vi.mock('../src/vm-recovery-pass-authority.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../src/vm-recovery-pass-authority.js')>();
  return {
    ...original,
    vmRecoveryRetryDelay: (ms: number, signal?: AbortSignal) => original.vmRecoveryRetryDelay(Math.min(ms, 50), signal),
  };
});

/** Curators that no node in these tests runs as. */
const ABSENT_CURATORS = [
  '12D3KooWSmU3owJvB9sFw8uApDgKrv2VBMecsGGvgAc4Gq6hB57M',
  '12D3KooWR5C8ajtPigVGnBwDGTZ4XAtCepRs2WCgfPuBPrgGqcNK',
];

/** A graph the member has on disk. Unless told otherwise, the running curator owns it and it passes both checks. */
interface SavedGraph {
  readonly id: string;
  readonly curatorPeerId?: string;
  /** What the approval saved in place of the curator's working address. */
  readonly address?: 'stale' | 'none';
  readonly allowlisted?: boolean;
  readonly authority?: 'allowed' | 'unavailable';
  readonly saveFails?: boolean;
}

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A running curator and a member that is about to start with these graphs. They can only meet through the relay. */
async function memberBeforeRestart(graphs: readonly SavedGraph[]) {
  const net = await RelayOnlyNetwork.start();
  cleanups.push(() => net.stop());
  const create = async (options: Partial<Parameters<typeof DKGAgent.create>[0]> & { name: string }) => {
    const agent = await DKGAgent.create({
      listenHost: '127.0.0.1', listenPort: 0, nodeRole: 'edge', bootstrapPeers: [],
      vmReconcilerEnabled: false, syncReconcilerEnabled: false, syncOnConnectEnabled: false,
      durableSyncEnabled: false, agentProfileHeartbeatMs: 0, publicAddressesOnly: true,
      chainAdapter: new MockChainAdapter(), ...await net.addressing(), ...options,
    });
    cleanups.push(async () => {
      await agent.stop();
      await agent.store.close();
    });
    return agent;
  };
  const curator = await create({ name: 'Curator' });
  await curator.start();
  const hint = net.circuitAddressOf(curator);
  // Through a relay that is gone.
  const stale = `/ip4/127.0.0.1/tcp/1/p2p/${ABSENT_CURATORS[0]}/p2p-circuit/p2p/${curator.peerId}`;
  const saved = (id: string) => graphs.find(graph => graph.id === id)!;
  let principalId = '';
  const member = await create({
    name: 'Member',
    contextGraphSubscriptionRehydrationEnabled: true,
    contextGraphSubscriptionStore: {
      loadAll: async () => graphs.map(({ id }) => ({
        id, subscribed: true, synced: true, sharedMemorySynced: true, metaSynced: true, syncScoped: true,
      })),
      save: async ({ id }) => { if (saved(id)?.saveFails) throw new Error('disk is full'); },
      delete: async () => {},
    },
    contextGraphMembershipStore: {
      loadAll: async () => graphs.map(({ id, curatorPeerId = curator.peerId, address }) => ({
        contextGraphId: id, principalId, principalType: 'agent' as const, role: 'participant',
        status: 'active' as const, source: 'join-approved', updatedAt: 1,
        metadata: {
          curatorPeerId,
          ...(address === 'none' ? {} : { curatorDialAddress: (address === 'stale' ? stale : hint).replace(curator.peerId, curatorPeerId) }),
        },
      })),
      upsert: async () => {}, delete: async () => {},
    },
  });
  principalId = (await member.registerAgent('Restored member')).agentAddress;
  await member.markDefaultAgent(principalId);
  // Stub only the graph proofs. Startup, the persisted projections, dial
  // recovery and the relay are real. No member-to-curator dial in the test.
  vi.spyOn(member as any, 'hasConfirmedMetaState').mockResolvedValue(true);
  vi.spyOn(member, 'getContextGraphAllowedAgents')
    .mockImplementation(async id => saved(id)?.allowlisted === false ? [] : [principalId]);
  vi.spyOn(member, 'resolveContextGraphSubscriptionBootstrapAuthority').mockImplementation(async id => ({
    outcome: saved(id)?.authority ?? 'allowed', source: 'registered-chain', metadataBootstrap: 'eligible', onChainId: 1n,
  }) as never);
  // On a public network, Cores answer the lookup by peer id. Here only this map does, and at once.
  const lookup = new Map<string, string>();
  const startNode = member.node.start.bind(member.node);
  vi.spyOn(member.node, 'start').mockImplementation(async () => {
    await startNode();
    vi.spyOn(member.node.libp2p.peerRouting, 'findPeer').mockImplementation(async peer => {
      const address = lookup.get(peer.toString());
      if (address === undefined) throw new Error('peer not found');
      return { id: peer, multiaddrs: [multiaddr(address)] };
    });
  });
  const reconnected = () => vi.waitFor(() => expect(linkConnections(net, member, curator)).toContainEqual(
    expect.objectContaining({ relayed: true, direction: 'outbound' }),
  ), { timeout: 15_000 });
  return { net, curator, member, hint, stale, lookup, reconnected };
}

/** What each restore handed to the reconnect. */
const handedOver = () => vi.mocked(reconnectRestoredCurators).mock.calls.map(([, curators]) => [...curators]);

it('starts without waiting for the restored curator, then reconnects over the persisted circuit', async () => {
  const { net, curator, member, hint, reconnected } = await memberBeforeRestart([
    { id: 'restored-member-a' }, { id: 'restored-member-b' },
  ]);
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
  await reconnected();
  const recovered = connect.mock.calls.filter(([peer, opts]) =>
    peer === curator.peerId && opts?.recovery?.verifiedInitialAddress === hint);
  expect(recovered).toHaveLength(1);
}, 45_000);

it('reaches a curator that missed the first dial with the next one, at the address another graph saved', async () => {
  const { curator, member, hint, stale, reconnected } = await memberBeforeRestart([
    { id: 'restored-member-a', address: 'stale' }, { id: 'restored-member-b' },
  ]);
  const connect = vi.spyOn(PeerResolver.prototype, 'connect');
  const dials = () => connect.mock.calls.filter(([peer]) => peer === curator.peerId)
    .map(([, options]) => options?.recovery?.verifiedInitialAddress);
  await member.start();
  await reconnected();
  expect(dials()).toEqual([stale, hint]);
  // Restored once more on the running node: the connected curator is left alone.
  await member.rehydrateContextGraphSubscriptions();
  expect(dials()).toHaveLength(2);
  // Every restore belongs to the same run of the node, and only the node's stop ends the tries.
  const { stopSignal } = member.node;
  expect(vi.mocked(reconnectRestoredCurators).mock.calls.map(([, , signal]) => signal)).toEqual([stopSignal, stopSignal]);
}, 45_000);

it('looks up a curator by its peer id when the approval saved no address', async () => {
  const { curator, member, hint, lookup, reconnected } = await memberBeforeRestart([{ id: 'approved-long-ago', address: 'none' }]);
  lookup.set(curator.peerId, hint);
  await member.start();
  await reconnected();
  expect(handedOver()).toEqual([[
    { contextGraphId: 'approved-long-ago', curatorPeerId: curator.peerId, address: undefined },
  ]]);
}, 45_000);

it('reconnects the curators of the graphs that were restored before one failed', async () => {
  const { curator, member, hint, reconnected } = await memberBeforeRestart([
    { id: 'restored-member-a' },
    { id: 'restored-member-b', curatorPeerId: ABSENT_CURATORS[0], saveFails: true },
  ]);
  await member.start();
  await reconnected();
  expect(handedOver()).toEqual([[
    { contextGraphId: 'restored-member-a', curatorPeerId: curator.peerId, address: hint },
  ]]);
}, 45_000);

it('leaves the curators of graphs that fail either check to the metadata recovery', async () => {
  const { curator, member, hint } = await memberBeforeRestart([
    { id: 'approved-member' },
    { id: 'no-longer-on-the-list', curatorPeerId: ABSENT_CURATORS[0], allowlisted: false },
    { id: 'authority-not-answering', curatorPeerId: ABSENT_CURATORS[1], authority: 'unavailable' },
  ]);
  await member.start();
  expect(handedOver()).toEqual([[
    { contextGraphId: 'approved-member', curatorPeerId: curator.peerId, address: hint },
  ]]);
  const recovered = vi.mocked(runJoinApprovalMetadataRecovery).mock.calls.map(([, id, curatorPeerId]) => [id, curatorPeerId]);
  expect(recovered).toEqual([
    ['authority-not-answering', ABSENT_CURATORS[1]], ['no-longer-on-the-list', ABSENT_CURATORS[0]],
  ]);
}, 45_000);
