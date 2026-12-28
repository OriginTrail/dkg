/**
 * Full-network E2E tests.
 *
 * Spins up a relay + 3 agent nodes locally, then runs through the
 * complete lifecycle: bootstrap → discover → create contextGraph → publish
 * KAs → replicate via GossipSub → query from every node → chat.
 *
 * GossipSub propagation and chat use direct TCP connections (how it works in
 * real deployments after DCUtR hole-punching). Chat over a relayed link is in
 * `e2e-agents.test.ts`.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { makeTestKaNumberAllocator } from "./_helpers/ka-allocator.js";
import { DKGAgent as RealDKGAgent } from '../src/index.js';
import { DKGNode, contextGraphPublishTopic } from '@origintrail-official/dkg-core';
import { createEVMAdapter, getSharedContext, createProvider, takeSnapshot, revertSnapshot, HARDHAT_KEYS } from '../../chain/test/evm-test-context.js';
import { mintTokens } from '../../chain/test/hardhat-harness.js';
import { ethers } from 'ethers';

type DKGAgent = RealDKGAgent;
const DKGAgent = {
  create(config: Parameters<typeof RealDKGAgent.create>[0]) {
    return RealDKGAgent.create({
      rfc64CatalogActivation: { enabled: false },
      ...config,
    });
  },
};

/** The names the node returns in a contextGraph, sorted: of one entity, or of all. */
async function namesIn(node: DKGAgent, contextGraphId: string, subject = '?s'): Promise<string[]> {
  const result = await node.query(`SELECT ?name WHERE { ${subject} <http://schema.org/name> ?name }`, contextGraphId);
  return result.bindings.map((row) => String(row['name'])).sort();
}

let _fileSnapshot: string;
beforeAll(async () => {
  _fileSnapshot = await takeSnapshot();
  const { hubAddress } = getSharedContext();
  const provider = createProvider();
  for (const key of [HARDHAT_KEYS.CORE_OP, HARDHAT_KEYS.REC1_OP, HARDHAT_KEYS.REC2_OP]) {
    const w = new ethers.Wallet(key);
    await mintTokens(provider, hubAddress, HARDHAT_KEYS.DEPLOYER, w.address, ethers.parseEther('50000000'));
  }
});
afterAll(async () => {
  await revertSnapshot(_fileSnapshot);
});

describe('Network E2E (3 nodes + relay)', () => {
  let relay: DKGNode;
  let relayAddr: string;
  let nodeA: DKGAgent;
  let nodeB: DKGAgent;
  let nodeC: DKGAgent;

  afterAll(async () => {
    for (const n of [nodeA, nodeB, nodeC]) {
      try {
        await n?.stop();
      } catch (err) {
        console.warn('Teardown: node.stop() failed', err);
      }
    }
    try {
      await relay?.stop();
    } catch (err) {
      console.warn('Teardown: relay.stop() failed', err);
    }
  });

  // ── Step 1: Bootstrap ─────────────────────────────────────────────

  it('bootstraps a relay and 3 agent nodes', async () => {
    relay = new DKGNode({
      listenAddresses: ['/ip4/127.0.0.1/tcp/0'],
      enableRelayServer: true,
      enableMdns: false,
    });
    await relay.start();
    relayAddr = relay.multiaddrs.find(a => a.includes('/tcp/') && !a.includes('/ws'))!;
    expect(relayAddr).toBeDefined();

    nodeA = await DKGAgent.create({
      kaNumberAllocator: makeTestKaNumberAllocator(),
      name: 'NodeA',
      framework: 'OpenClaw',
      nodeRole: 'core',
      listenPort: 0,
      relayPeers: [relayAddr],
      skills: [{
        skillType: 'ImageAnalysis',
        pricePerCall: 1.0,
        handler: async () => ({ success: true }),
      }],
      chainAdapter: createEVMAdapter(HARDHAT_KEYS.CORE_OP),
    });

    nodeB = await DKGAgent.create({
      kaNumberAllocator: makeTestKaNumberAllocator(),
      name: 'NodeB',
      framework: 'ElizaOS',
      nodeRole: 'core',
      listenPort: 0,
      relayPeers: [relayAddr],
      skills: [{
        skillType: 'TextSummary',
        pricePerCall: 0.5,
        handler: async () => ({ success: true }),
      }],
      // A-12: each node needs its own EVM key so its agent profile DID
      // (`did:dkg:agent:0x<addr>`, per spec §03) is unique. Sharing
      // CORE_OP across all 3 nodes collides their root entities and
      // discovery dedups them down to a single agent.
      chainAdapter: createEVMAdapter(HARDHAT_KEYS.REC1_OP),
    });

    nodeC = await DKGAgent.create({
      kaNumberAllocator: makeTestKaNumberAllocator(),
      name: 'NodeC',
      framework: 'DKG',
      nodeRole: 'core',
      listenPort: 0,
      relayPeers: [relayAddr],
      skills: [],
      chainAdapter: createEVMAdapter(HARDHAT_KEYS.REC2_OP),
    });

    await nodeA.start();
    await nodeB.start();
    await nodeC.start();

    await expect.poll(() => relay.libp2p.getPeers().map(String), {
      timeout: 10_000, message: 'the peers of the relay',
    }).toEqual(expect.arrayContaining([nodeA.peerId, nodeB.peerId, nodeC.peerId]));

    expect(nodeA.peerId).toBeDefined();
    expect(nodeB.peerId).toBeDefined();
    expect(nodeC.peerId).toBeDefined();
    expect(new Set([nodeA.peerId, nodeB.peerId, nodeC.peerId]).size).toBe(3);
  }, 15000);

  // ── Step 2: Connect nodes ─────────────────────────────────────────

  it('nodes connect to each other directly and via relay', async () => {
    // Direct TCP connections for GossipSub mesh
    const addrA = nodeA.multiaddrs.find(a => a.includes('/tcp/') && !a.includes('/p2p-circuit'))!;
    const addrB = nodeB.multiaddrs.find(a => a.includes('/tcp/') && !a.includes('/p2p-circuit'))!;

    await nodeB.connectTo(addrA);
    await nodeC.connectTo(addrA);
    await nodeC.connectTo(addrB);
    await expect.poll(() => nodeA.node.libp2p.getPeers().map(String), {
      timeout: 5_000, message: 'the peers of node A',
    }).toEqual(expect.arrayContaining([nodeB.peerId, nodeC.peerId]));
  }, 10000);

  // ── Step 3: Publish profiles & discover ───────────────────────────

  it('nodes publish profiles and discover each other', async () => {
    // A profile is broadcast once, and a node whose gossip mesh is not up yet
    // misses it: broadcast again until every node has found all three.
    const all = [nodeA, nodeB, nodeC];
    await expect.poll(async () => {
      for (const node of all) await node.publishProfile();
      return Promise.all(all.map(async (node) => (await node.findAgents()).map((agent) => agent.name).sort()));
    }, { timeout: 30_000, interval: 2_000, message: 'the agents that A, B and C find' })
      .toEqual(all.map(() => ['NodeA', 'NodeB', 'NodeC']));

    // NodeA's ImageAnalysis skill should be discoverable from B
    const skills = await nodeB.findSkills({ skillType: 'ImageAnalysis' });
    expect(skills.length).toBeGreaterThanOrEqual(1);
    expect(skills[0].agentName).toBe('NodeA');
  }, 40_000);

  // ── Step 4: System contextGraphs present from genesis ──────────────────

  it('system contextGraphs are present from genesis on all nodes', async () => {
    for (const node of [nodeA, nodeB, nodeC]) {
      const contextGraphs = await node.listContextGraphs();
      const ids = contextGraphs.map(p => p.id);
      expect(ids).toContain('agents');
      expect(ids).toContain('ontology');

      const agents = contextGraphs.find(p => p.id === 'agents')!;
      expect(agents.isSystem).toBe(true);
      expect(agents.name).toBe('Agent Registry');

      const ontology = contextGraphs.find(p => p.id === 'ontology')!;
      expect(ontology.isSystem).toBe(true);
    }
  }, 10000);

  // ── Step 5: Create a contextGraph ──────────────────────────────────────

  it('a node creates a contextGraph and other nodes learn about it', async () => {
    await nodeA.createContextGraph({
      id: 'memes',
      name: 'Memes ContextGraph',
      description: 'Rare knowledge memes',
    });
    // Only a publish to a registered graph is taken over by other nodes.
    await nodeA.registerContextGraph('memes');

    const existsA = await nodeA.contextGraphExists('memes');
    expect(existsA).toBe(true);

    const contextGraphsA = await nodeA.listContextGraphs();
    const memes = contextGraphsA.find(p => p.id === 'memes')!;
    expect(memes).toBeDefined();
    expect(memes.name).toBe('Memes ContextGraph');
    expect(memes.isSystem).toBe(false);
    expect(memes.creator).toContain(nodeA.peerId);

    // B and C receive the contextGraph definition via ontology GossipSub
    // and can then subscribe to the memes topic
    for (const [label, node] of [['B', nodeB], ['C', nodeC]] as const) {
      await expect.poll(() => node.contextGraphExists('memes'), {
        timeout: 10_000, message: `node ${label} knows the contextGraph`,
      }).toBe(true);
      node.subscribeToContextGraph('memes');
    }
    // Every node publishes later, so each has to know the other two as subscribers.
    const all = [nodeA, nodeB, nodeC];
    for (const node of all) {
      await expect.poll(() => node.gossip.getSubscribers(contextGraphPublishTopic('memes')), {
        timeout: 10_000, message: 'the subscribers a node sees',
      }).toEqual(expect.arrayContaining(all.filter((other) => other !== node).map((other) => other.peerId)));
    }
  }, 45_000);

  // ── Step 6: Reject publishing to non-existent contextGraph ─────────────

  it('rejects publishing to a non-existent contextGraph', async () => {
    await expect(
      nodeA.publish('nonexistent-contextGraph', [
        { subject: 'did:dkg:entity:x', predicate: 'http://schema.org/name', object: '"X"', graph: '' },
      ]),
    ).rejects.toThrow('does not exist');
  }, 5000);

  // ── Step 7: Publish KAs and replicate via GossipSub ───────────────

  it('publishes KAs that replicate to subscribed nodes', async () => {
    // NodeA publishes knowledge
    const resultA = await nodeA.publish('memes', [
      { subject: 'did:dkg:entity:pepe-001', predicate: 'http://schema.org/name', object: '"Rare Pepe #1"', graph: '' },
      { subject: 'did:dkg:entity:pepe-001', predicate: 'http://schema.org/description', object: '"The rarest of all pepes"', graph: '' },
      { subject: 'did:dkg:entity:pepe-001', predicate: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type', object: 'http://schema.org/CreativeWork', graph: '' },
    ]);
    expect(resultA.kaId).toBeDefined();
    expect(resultA.status).toBe('confirmed');

    // NodeA has its own triples, NodeB and NodeC get them via GossipSub
    for (const [label, node] of [['A', nodeA], ['B', nodeB], ['C', nodeC]] as const) {
      await expect.poll(() => namesIn(node, 'memes', '<did:dkg:entity:pepe-001>'), {
        timeout: 10_000, message: `what node ${label} holds of A's publish`,
      }).toEqual(['"Rare Pepe #1"']);
    }

    // Assert broadcast PublishRequest used the chain adapter's chainId
    const metaGraph = 'did:dkg:context-graph:memes/_meta';
    await expect.poll(async () => {
      const result = await nodeB.store.query(
        `SELECT DISTINCT ?ual WHERE { GRAPH <${metaGraph}> { ?ual <http://dkg.io/ontology/status> ?status } }`,
      );
      return result.type === 'bindings' ? result.bindings.map((row) => String(row['ual'])) : result.type;
    }, { timeout: 5_000, message: 'the assets in node B\'s metadata' })
      .toEqual([expect.stringMatching(/^did:dkg:evm:31337\//)]);
  }, 45_000);

  // ── Step 8: Multi-publisher replication ────────────────────────────

  it('knowledge from multiple publishers replicates across network', async () => {
    // NodeB publishes different knowledge
    const resultB = await nodeB.publish('memes', [
      { subject: 'did:dkg:entity:wojak-001', predicate: 'http://schema.org/name', object: '"Classic Wojak"', graph: '' },
      { subject: 'did:dkg:entity:wojak-001', predicate: 'http://schema.org/description', object: '"Feels bad man"', graph: '' },
    ]);
    expect(resultB.kaId).toBeDefined();

    // NodeC publishes too
    const resultC = await nodeC.publish('memes', [
      { subject: 'did:dkg:entity:doge-001', predicate: 'http://schema.org/name', object: '"Doge"', graph: '' },
      { subject: 'did:dkg:entity:doge-001', predicate: 'http://schema.org/description', object: '"Much knowledge. Very DKG. Wow."', graph: '' },
    ]);
    expect(resultC.kaId).toBeDefined();

    // Every node should have all 3 entities
    for (const [label, node] of [['A', nodeA], ['B', nodeB], ['C', nodeC]] as const) {
      await expect.poll(() => namesIn(node, 'memes'), {
        timeout: 15_000, message: `the names node ${label} holds`,
      }).toEqual(['"Classic Wojak"', '"Doge"', '"Rare Pepe #1"']);
    }
  }, 60_000);

  // ── Step 9: SPARQL queries on replicated data ─────────────────────

  it('complex SPARQL queries work on replicated data', async () => {
    // Count all entities of type CreativeWork across the network
    const countResult = await nodeC.query(
      `SELECT (COUNT(?s) AS ?count) WHERE {
        ?s <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <http://schema.org/CreativeWork>
      }`,
      'memes',
    );
    // One of the three entities has that type. (A COUNT always returns one row.)
    expect(countResult.bindings.map((row) => String(row['count']).match(/^"?(\d+)/)?.[1])).toEqual(['1']);

    // FILTER query from a different node
    const filterResult = await nodeB.query(
      `SELECT ?s ?name WHERE {
        ?s <http://schema.org/name> ?name .
        FILTER(CONTAINS(STR(?name), "Pepe"))
      }`,
      'memes',
    );
    expect(filterResult.bindings.length).toBeGreaterThanOrEqual(1);
    expect(filterResult.bindings[0]['name']).toBe('"Rare Pepe #1"');

    // Multi-property query
    const detailResult = await nodeA.query(
      `SELECT ?name ?desc WHERE {
        <did:dkg:entity:doge-001> <http://schema.org/name> ?name ;
                                  <http://schema.org/description> ?desc .
      }`,
      'memes',
    );
    expect(detailResult.bindings.length).toBe(1);
    expect(detailResult.bindings[0]['name']).toBe('"Doge"');
    expect(detailResult.bindings[0]['desc']).toBe('"Much knowledge. Very DKG. Wow."');
  }, 10000);

  // ── Step 10: Chat ─────────────────────────────────────────────────

  it('nodes exchange encrypted messages', async () => {
    const receivedOnA: string[] = [];
    const receivedOnB: string[] = [];
    const receivedOnC: string[] = [];

    nodeA.onChat((text) => { receivedOnA.push(text); });
    nodeB.onChat((text) => { receivedOnB.push(text); });
    nodeC.onChat((text) => { receivedOnC.push(text); });

    // A → B
    const r1 = await nodeA.sendChat(nodeB.peerId, 'Hey B, check out my rare pepe');
    expect(r1.delivered).toBe(true);
    expect(receivedOnB).toContain('Hey B, check out my rare pepe');

    // B → C
    const r2 = await nodeB.sendChat(nodeC.peerId, 'C, join the memes contextGraph!');
    expect(r2.delivered).toBe(true);
    expect(receivedOnC).toContain('C, join the memes contextGraph!');

    // C → A (completes the triangle)
    const r3 = await nodeC.sendChat(nodeA.peerId, 'Much knowledge. Very DKG.');
    expect(r3.delivered).toBe(true);
    expect(receivedOnA).toContain('Much knowledge. Very DKG.');

    // Verify message isolation
    expect(receivedOnA).not.toContain('C, join the memes contextGraph!');
    expect(receivedOnC).not.toContain('Hey B, check out my rare pepe');
  }, 15000);

  // ── Step 11: Second contextGraph doesn't interfere ─────────────────────

  it('creating a second contextGraph keeps data isolated', async () => {
    await nodeB.createContextGraph({
      id: 'science',
      name: 'Science ContextGraph',
      description: 'Peer-reviewed knowledge',
    });

    await nodeB.publish('science', [
      { subject: 'did:dkg:entity:paper-001', predicate: 'http://schema.org/name', object: '"Attention Is All You Need"', graph: '' },
    ]);

    // Science data should not appear in the memes contextGraph
    const memesResult = await nodeB.query(
      'SELECT ?s WHERE { <did:dkg:entity:paper-001> <http://schema.org/name> ?name }',
      'memes',
    );
    expect(memesResult.bindings.length).toBe(0);

    // But should be in the science contextGraph
    const scienceResult = await nodeB.query(
      'SELECT ?name WHERE { <did:dkg:entity:paper-001> <http://schema.org/name> ?name }',
      'science',
    );
    expect(scienceResult.bindings.length).toBe(1);
    expect(scienceResult.bindings[0]['name']).toBe('"Attention Is All You Need"');
  }, 10000);
});
