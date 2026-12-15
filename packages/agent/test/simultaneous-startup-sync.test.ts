import { Wallet } from 'ethers';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { expect, it, vi } from 'vitest';
import { DKGNode, PROTOCOL_SYNC, PROTOCOL_SYNC_POOLED } from '@origintrail-official/dkg-core';
import { multiaddr } from '@multiformats/multiaddr';
import { peerIdFromString } from '@libp2p/peer-id';
import { DKGAgent } from '../src/index.js';
import { buildAgentProfile } from '../src/profile.js';

function gate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

it('two agents connected before handler registration exchange profiles without reconnecting', async () => {
  const registerHandlers = gate();
  const nodes: DKGNode[] = [];
  const originalStart = DKGNode.prototype.start;
  const start = vi.spyOn(DKGNode.prototype, 'start').mockImplementation(async function (this: DKGNode) {
    await originalStart.call(this);
    nodes.push(this);
    await registerHandlers.promise;
  });
  const agents: DKGAgent[] = [];
  const starting: Promise<void>[] = [];
  try {
    const wallets = [new Wallet('0x' + '11'.repeat(32)), new Wallet('0x' + '22'.repeat(32))];
    for (const [index, name] of ['early-core-a', 'early-core-b'].entries()) {
      const chain = new MockChainAdapter('mock:31337', wallets[index].address);
      chain.setMockACKSigner(wallets[index]);
      wallets.forEach((wallet, i) => chain.seedIdentity(wallet.address, BigInt(i + 1)));
      agents.push(await DKGAgent.create({
        chainAdapter: chain, name, nodeRole: 'core', listenPort: 0, enableMdns: false,
        syncOnConnectEnabled: true, syncReconcilerEnabled: false,
        syncSharedMemoryOnConnect: false, vmReconcilerEnabled: false, sharedMemoryTtlMs: 0,
      }));
    }
    const transfers = agents.map(agent => vi.spyOn(agent, 'syncFromPeerDetailed'));
    starting.push(...agents.map(agent => agent.start()));
    await vi.waitFor(() => expect(nodes).toHaveLength(2), { timeout: 5_000 });
    const [a, b] = nodes;
    const identified = [false, false];
    nodes.forEach((node, index) => {
      const other = nodes[1 - index];
      const listener = (event: CustomEvent<{ peerId: { toString(): string } }>) => {
        if (event.detail.peerId.toString() !== other.peerId) return;
        node.libp2p.removeEventListener('peer:identify', listener);
        identified[index] = true;
      };
      node.libp2p.addEventListener('peer:identify', listener);
    });
    await a.libp2p.dial(multiaddr(b.multiaddrs[0]));
    await vi.waitFor(() => expect(identified).toEqual([true, true]), { timeout: 5_000 });
    const connections = nodes.map(node => node.libp2p.getConnections().map(connection => connection.id));
    const closed = nodes.map(node => {
      const listener = vi.fn(); node.libp2p.addEventListener('connection:close', listener); return listener;
    });
    for (const [index, node] of nodes.entries()) {
      const protocols = (await node.libp2p.peerStore.get(peerIdFromString(nodes[1 - index].peerId))).protocols;
      expect(protocols.length).toBeGreaterThan(0);
      expect(protocols).not.toContain(PROTOCOL_SYNC);
      expect(protocols).not.toContain(PROTOCOL_SYNC_POOLED);
    }
    // Only each node's own profile exists initially; sync must physically transfer the other one.
    for (const [index, agent] of agents.entries()) {
      await agent.store.insert(buildAgentProfile({ peerId: agent.peerId, name: `profile-${index}`, nodeRole: 'core', skills: [] }).quads);
      expect(await agent.findAgentByPeerId(agents[1 - index].peerId)).toBeNull();
    }
    registerHandlers.release();
    await Promise.all(starting);
    await vi.waitFor(async () => {
      for (const [index, agent] of agents.entries()) {
        expect(await agent.findAgentByPeerId(agents[1 - index].peerId)).toMatchObject({ name: `profile-${1 - index}` });
        expect(transfers[index].mock.calls.some(([peer]) => peer === agents[1 - index].peerId)).toBe(true);
      }
    }, { timeout: 12_000, interval: 50 });
    for (const [index, node] of nodes.entries()) {
      expect(node.libp2p.getConnections().map(connection => connection.id)).toEqual(connections[index]);
      expect(closed[index]).not.toHaveBeenCalled();
    }
  } finally {
    registerHandlers.release();
    await Promise.allSettled(starting);
    start.mockRestore();
    await Promise.all(agents.map(async agent => { await agent.stop(); await agent.store.close(); }));
    vi.restoreAllMocks();
  }
}, 25_000);
