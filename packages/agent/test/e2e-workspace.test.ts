/**
 * E2E tests for the workspace graph: a finalized assertion is shared → the
 * other node holds it in its workspace → it is published → both nodes hold it
 * in the data graph.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { makeTestKaNumberAllocator } from "./_helpers/ka-allocator.js";
import { DKGAgent as RealDKGAgent } from '../src/index.js';
import { createEVMAdapter, getSharedContext, createProvider, takeSnapshot, revertSnapshot, HARDHAT_KEYS } from '../../chain/test/evm-test-context.js';
import { mintTokens } from '../../chain/test/hardhat-harness.js';
import { ethers } from 'ethers';
import { waitForSharedMemorySubscriber } from './_helpers/gossip-readiness.js';

type DKGAgent = RealDKGAgent;
const DKGAgent = {
  create(config: Parameters<typeof RealDKGAgent.create>[0]) {
    return RealDKGAgent.create({
      rfc64CatalogActivation: { enabled: false },
      ...config,
    });
  },
};

const CONTEXT_GRAPH = 'workspace-e2e';
const ENTITY = 'urn:e2e:workspace:entity:1';
const ASSERTION = 'workspace-draft';

/** The entity's names in the node's workspace, or without `graphSuffix` in its data graph. */
async function namesOn(node: DKGAgent, graphSuffix?: '_shared_memory'): Promise<string[]> {
  const result = await node.query(
    `SELECT ?name WHERE { <${ENTITY}> <http://schema.org/name> ?name }`,
    { contextGraphId: CONTEXT_GRAPH, ...(graphSuffix ? { graphSuffix } : {}) },
  );
  return result.bindings.map((row) => String(row['name']));
}

let _fileSnapshot: string;
beforeAll(async () => {
  _fileSnapshot = await takeSnapshot();
  const { hubAddress } = getSharedContext();
  const provider = createProvider();
  const coreOp = new ethers.Wallet(HARDHAT_KEYS.CORE_OP);
  await mintTokens(provider, hubAddress, HARDHAT_KEYS.DEPLOYER, coreOp.address, ethers.parseEther('50000000'));
});
afterAll(async () => {
  await revertSnapshot(_fileSnapshot);
});

describe('Workspace E2E (2 nodes)', () => {
  let nodeA: DKGAgent;
  let nodeB: DKGAgent;

  afterAll(async () => {
    try {
      await nodeA?.stop();
      await nodeB?.stop();
    } catch (err) {
      console.warn('Teardown:', err);
    }
  });

  it('bootstraps two agent nodes and connects them', async () => {
    nodeA = await DKGAgent.create({
      kaNumberAllocator: makeTestKaNumberAllocator(),
      name: 'WorkspaceA',
      listenPort: 0,
      chainAdapter: createEVMAdapter(HARDHAT_KEYS.CORE_OP),
      nodeRole: 'core',
    });
    nodeB = await DKGAgent.create({
      kaNumberAllocator: makeTestKaNumberAllocator(),
      name: 'WorkspaceB',
      listenPort: 0,
      chainAdapter: createEVMAdapter(HARDHAT_KEYS.REC1_OP),
      nodeRole: 'core',
    });

    await nodeA.start();
    await nodeB.start();

    const addrA = nodeA.multiaddrs.find((a) => a.includes('/tcp/') && !a.includes('/p2p-circuit'))!;
    await nodeB.connectTo(addrA);
    await expect.poll(() => nodeA.node.libp2p.getPeers().map(String), {
      timeout: 5_000, message: 'the peers of node A',
    }).toContain(nodeB.peerId);
  }, 10000);

  it('node A shares into the workspace of its contextGraph, and node B, which subscribed, receives it', async () => {
    await nodeA.createContextGraph({
      id: CONTEXT_GRAPH,
      name: 'Workspace E2E ContextGraph',
      description: 'For workspace graph tests',
    });
    await nodeA.registerContextGraph(CONTEXT_GRAPH);
    await expect.poll(() => nodeB.contextGraphExists(CONTEXT_GRAPH), {
      timeout: 10_000, message: 'node B knows the contextGraph',
    }).toBe(true);
    nodeA.subscribeToContextGraph(CONTEXT_GRAPH);
    nodeB.subscribeToContextGraph(CONTEXT_GRAPH);
    await waitForSharedMemorySubscriber(nodeA, CONTEXT_GRAPH, nodeB);

    await nodeA.assertion.create(CONTEXT_GRAPH, ASSERTION);
    await nodeA.assertion.write(CONTEXT_GRAPH, ASSERTION, [
      { subject: ENTITY, predicate: 'http://schema.org/name', object: '"Workspace Draft"' },
      { subject: ENTITY, predicate: 'http://schema.org/description', object: '"Replicated via workspace topic"' },
    ]);
    const shared = await nodeA.assertion.promote(CONTEXT_GRAPH, ASSERTION);
    expect(shared.publishReady).toBe(true);

    expect(await namesOn(nodeA, '_shared_memory')).toEqual(['"Workspace Draft"']);
    await expect.poll(() => namesOn(nodeB, '_shared_memory'), {
      timeout: 20_000, message: 'the workspace of node B',
    }).toEqual(['"Workspace Draft"']);
    // Shared is not published: neither data graph has it yet.
    expect(await namesOn(nodeA)).toEqual([]);
    expect(await namesOn(nodeB)).toEqual([]);
  }, 60_000);

  it('query with includeSharedMemory returns workspace data', async () => {
    const unionResult = await nodeA.query(
      'SELECT ?name WHERE { ?s <http://schema.org/name> ?name }',
      { contextGraphId: CONTEXT_GRAPH, includeSharedMemory: true },
    );
    expect(unionResult.bindings.length).toBeGreaterThanOrEqual(1);
    const names = unionResult.bindings.map((r) => String(r['name']));
    expect(names.some((n) => n.includes('Workspace Draft'))).toBe(true);
  }, 5000);

  it('node A enshrines workspace to data graph, and both nodes hold it there', async () => {
    const result = await nodeA.publishFromFinalizedAssertion(CONTEXT_GRAPH, ASSERTION);
    expect(result.status).toBe('confirmed');
    expect(result.ual).toBeDefined();
    expect(await namesOn(nodeA)).toEqual(['"Workspace Draft"']);
    await expect.poll(() => namesOn(nodeB), {
      timeout: 30_000, message: 'the data graph of node B',
    }).toEqual(['"Workspace Draft"']);
  }, 60_000);
});
