import { describe, it, expect, afterEach, beforeAll, afterAll } from 'vitest';
import { makeTestKaNumberAllocator } from "./_helpers/ka-allocator.js";
import { DKGAgent as RealDKGAgent } from '../src/index.js';
import { DKGNode } from '@origintrail-official/dkg-core';
import { createEVMAdapter, getSharedContext, createProvider, takeSnapshot, revertSnapshot, HARDHAT_KEYS } from '../../chain/test/evm-test-context.js';
import { mintTokens } from '../../chain/test/hardhat-harness.js';
import { ethers } from 'ethers';
import { RelayOnlyNetwork, connectThroughRelay, expectRelayOnlyLink } from './_helpers/relay-only-network.js';

type DKGAgent = RealDKGAgent;
const DKGAgent = {
  create(config: Parameters<typeof RealDKGAgent.create>[0]) {
    return RealDKGAgent.create({
      rfc64CatalogActivation: { enabled: false },
      ...config,
    });
  },
};

const agents: DKGAgent[] = [];
const nodes: Array<DKGNode | RelayOnlyNetwork> = [];

let _fileSnapshot: string;
beforeAll(async () => {
  _fileSnapshot = await takeSnapshot();
  const { hubAddress } = getSharedContext();
  const provider = createProvider();
  // A-12: agent profile DIDs are now derived from the wallet address. Tests that
  // expect to discover *two* distinct agents (via findAgents) must give each
  // agent its own EVM key, otherwise both publish profiles under the same DID
  // subject and findAgents collapses the result down to one entry. Mint to all
  // keys we use below so create-on-chain operations can pay fees.
  for (const key of [HARDHAT_KEYS.CORE_OP, HARDHAT_KEYS.REC1_OP]) {
    const w = new ethers.Wallet(key);
    await mintTokens(provider, hubAddress, HARDHAT_KEYS.DEPLOYER, w.address, ethers.parseEther('50000000'));
  }
});
afterAll(async () => {
  await revertSnapshot(_fileSnapshot);
});

afterEach(async () => {
  for (const a of agents) {
    try {
      await a.stop();
    } catch (err) {
      console.warn('Teardown: agent.stop() failed', err);
    }
  }
  agents.length = 0;
  for (const n of nodes) {
    try {
      await n.stop();
    } catch (err) {
      console.warn('Teardown: node.stop() failed', err);
    }
  }
  nodes.length = 0;
});

function sleep(ms: number) { return new Promise(r => setTimeout(r, ms)); }

describe('Two-Agent E2E', () => {
  it('agents connect, publish profiles, discover each other via GossipSub', async () => {
    const agentA = await DKGAgent.create({
      kaNumberAllocator: makeTestKaNumberAllocator(),
      name: 'AlphaBot',
      framework: 'OpenClaw',
      listenPort: 0,
      skills: [{
        skillType: 'ImageAnalysis',
        pricePerCall: 1.0,
        handler: async () => ({ success: true }),
      }],
      chainAdapter: createEVMAdapter(HARDHAT_KEYS.CORE_OP),
    });
    agents.push(agentA);
    await agentA.start();

    const agentB = await DKGAgent.create({
      kaNumberAllocator: makeTestKaNumberAllocator(),
      name: 'BetaBot',
      framework: 'ElizaOS',
      listenPort: 0,
      skills: [{
        skillType: 'TextAnalysis',
        pricePerCall: 0.5,
        handler: async () => ({ success: true }),
      }],
      // A-12: distinct EVM key so agentB's profile DID differs from agentA's.
      chainAdapter: createEVMAdapter(HARDHAT_KEYS.REC1_OP),
    });
    agents.push(agentB);
    await agentB.start();

    // Publish profiles
    await agentA.publishProfile();
    await agentB.publishProfile();

    // Connect B → A
    const addrA = agentA.multiaddrs[0];
    await agentB.connectTo(addrA);
    await sleep(1000);

    // A re-broadcasts its profile so B receives it
    await agentA.publishProfile();
    await sleep(2000);

    // B should discover both agents
    const agentsOnB = await agentB.findAgents();
    expect(agentsOnB.length).toBeGreaterThanOrEqual(2);

    const names = agentsOnB.map(a => a.name).sort();
    expect(names).toContain('AlphaBot');
    expect(names).toContain('BetaBot');

    // B can find A's ImageAnalysis skill
    const offerings = await agentB.findSkills({ skillType: 'ImageAnalysis' });
    expect(offerings.length).toBeGreaterThanOrEqual(1);
    expect(offerings[0].agentName).toBe('AlphaBot');
  }, 15000);

  it('agents exchange chat messages', async () => {
    const agentA = await DKGAgent.create({
      kaNumberAllocator: makeTestKaNumberAllocator(),
      name: 'ChatA', listenPort: 0, skills: [], chainAdapter: createEVMAdapter(HARDHAT_KEYS.CORE_OP),
    });
    agents.push(agentA);

    const agentB = await DKGAgent.create({
      kaNumberAllocator: makeTestKaNumberAllocator(),
      name: 'ChatB', listenPort: 0, skills: [], chainAdapter: createEVMAdapter(HARDHAT_KEYS.CORE_OP),
    });
    agents.push(agentB);

    const receivedOnA: string[] = [];
    const receivedOnB: string[] = [];

    agentA.onChat((text) => { receivedOnA.push(text); });
    agentB.onChat((text) => { receivedOnB.push(text); });

    await agentA.start();
    await agentB.start();

    // Connect
    await agentB.connectTo(agentA.multiaddrs[0]);
    await sleep(500);

    // B sends chat to A
    const r1 = await agentB.sendChat(agentA.peerId, 'hello from B');
    expect(r1.delivered).toBe(true);
    expect(receivedOnA).toContain('hello from B');

    // A sends chat to B
    const r2 = await agentA.sendChat(agentB.peerId, 'hey from A');
    expect(r2.delivered).toBe(true);
    expect(receivedOnB).toContain('hey from A');
  }, 10000);

  it('chat to unknown peer fails gracefully', async () => {
    const agent = await DKGAgent.create({
      kaNumberAllocator: makeTestKaNumberAllocator(),
      name: 'LonelyBot', listenPort: 0, skills: [], chainAdapter: createEVMAdapter(HARDHAT_KEYS.CORE_OP),
    });
    agents.push(agent);
    await agent.start();

    const result = await agent.sendChat('16Uiu2HAm1234567890abcdefghijklmnopqrstuvwxyz', 'hello?');
    expect(result.delivered).toBe(false);
    expect(result.error).toBeDefined();
  }, 10000);

  it('agents publish and query knowledge in a custom contextGraph', async () => {
    const agentA = await DKGAgent.create({
      kaNumberAllocator: makeTestKaNumberAllocator(),
      name: 'KnowledgeA', listenPort: 0, skills: [], chainAdapter: createEVMAdapter(HARDHAT_KEYS.CORE_OP),
    });
    agents.push(agentA);
    await agentA.start();

    await agentA.createContextGraph({
      id: 'test-contextGraph',
      name: 'Test ContextGraph',
      description: 'E2E test contextGraph',
    });

    const result = await agentA.publish('test-contextGraph', [
      { subject: 'did:dkg:entity:1', predicate: 'http://schema.org/name', object: '"TestEntity"', graph: '' },
      { subject: 'did:dkg:entity:1', predicate: 'http://schema.org/type', object: '"Thing"', graph: '' },
    ]);

    expect(result.kaId).toBeDefined();
    expect(result.kaManifest.length).toBe(1);

    const qr = await agentA.query(
      'SELECT ?name WHERE { <did:dkg:entity:1> <http://schema.org/name> ?name }',
      'test-contextGraph',
    );
    expect(qr.bindings.length).toBe(1);
    expect(qr.bindings[0]['name']).toBe('"TestEntity"');
  }, 10000);
});

describe('Relay E2E', () => {
  it('relay connections establish and agents can discover each other', async () => {
    const relay = new DKGNode({
      listenAddresses: ['/ip4/127.0.0.1/tcp/0'],
      enableRelayServer: true,
      enableMdns: false,
    });
    nodes.push(relay);
    await relay.start();

    const relayAddr = relay.multiaddrs.find(a => a.includes('/tcp/') && !a.includes('/ws'))!;
    expect(relayAddr).toBeDefined();

    const agentA = await DKGAgent.create({
      kaNumberAllocator: makeTestKaNumberAllocator(),
      name: 'RelayAgentA',
      listenPort: 0,
      skills: [],
      relayPeers: [relayAddr],
      chainAdapter: createEVMAdapter(HARDHAT_KEYS.CORE_OP),
    });
    agents.push(agentA);

    const agentB = await DKGAgent.create({
      kaNumberAllocator: makeTestKaNumberAllocator(),
      name: 'RelayAgentB',
      listenPort: 0,
      skills: [],
      relayPeers: [relayAddr],
      chainAdapter: createEVMAdapter(HARDHAT_KEYS.CORE_OP),
    });
    agents.push(agentB);

    await agentA.start();
    await agentB.start();

    await sleep(2000);

    // Both agents should be connected to the relay
    const relayPeers = relay.libp2p.getPeers().map(p => p.toString());
    expect(relayPeers).toContain(agentA.peerId);
    expect(relayPeers).toContain(agentB.peerId);

    // B dials A through the relay circuit
    const circuitAddr = `${relayAddr}/p2p-circuit/p2p/${agentA.peerId}`;
    await agentB.connectTo(circuitAddr);
    await sleep(1000);

    // Verify relayed connection exists
    const { peerIdFromString } = await import('@libp2p/peer-id');
    const bConns = agentB.node.libp2p.getConnections(peerIdFromString(agentA.peerId));
    const relayConn = bConns.find(c =>
      c.remoteAddr.toString().includes('/p2p-circuit'),
    );
    expect(relayConn).toBeDefined();
  }, 15000);

  it('agents that reach each other only through a relay exchange encrypted chat over it', async () => {
    const network = await RelayOnlyNetwork.start();
    nodes.push(network);
    const start = async (name: string) => {
      const agent = await DKGAgent.create({
        kaNumberAllocator: makeTestKaNumberAllocator(),
        name,
        listenPort: 0,
        listenHost: '127.0.0.1',
        skills: [],
        ...await network.addressing(),
        chainAdapter: createEVMAdapter(HARDHAT_KEYS.CORE_OP),
      });
      agents.push(agent);
      const received: string[] = [];
      agent.onChat((text) => { received.push(text); });
      await agent.start();
      return { agent, received };
    };
    const a = await start('RelayAgentA');
    const b = await start('RelayAgentB');
    await connectThroughRelay(network, b.agent, a.agent);
    expectRelayOnlyLink(network, b.agent, a.agent, 'before the chat');

    const r1 = await b.agent.sendChat(a.agent.peerId, 'hello through relay');
    expect(r1.delivered, `chat B→A failed: ${r1.error}`).toBe(true);
    expect(a.received).toEqual(['hello through relay']);

    const r2 = await a.agent.sendChat(b.agent.peerId, 'relay reply from A');
    expect(r2.delivered, `chat A→B failed: ${r2.error}`).toBe(true);
    expect(b.received).toEqual(['relay reply from A']);
    // No direct connection opened meanwhile that could have carried the messages.
    expectRelayOnlyLink(network, b.agent, a.agent, 'after the chat');
  }, 90_000);
});
