import { expect, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import { makeTestKaNumberAllocator } from './ka-allocator.js';
import { DKGAgent as RealDKGAgent, type DKGAgentConfig } from '../../src/index.js';
import {
  createEVMAdapter,
  getSharedContext,
  createProvider,
  takeSnapshot,
  revertSnapshot,
  HARDHAT_KEYS,
} from '../../../chain/test/evm-test-context.js';
import { mintTokens } from '../../../chain/test/hardhat-harness.js';
import { ethers } from 'ethers';
import type {
  TripleStoreAsyncLiftPublisher,
  KnowledgeAssetVmPublishRequest,
} from '@origintrail-official/dkg-publisher';
import { installHardhatACKProvider } from './v10-acks.js';

export type DKGAgent = RealDKGAgent;
export const DKGAgent = {
  create(config: Parameters<typeof RealDKGAgent.create>[0]) {
    return RealDKGAgent.create({
      rfc64CatalogActivation: { enabled: false },
      ...config,
    });
  },
};

export const agents: DKGAgent[] = [];

// Every file takes and restores its own isolated Hardhat snapshot. Agents
// belong to the current case and must stop before reverting that snapshot.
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

afterEach(async () => {
  for (const a of agents) {
    try { await a.stop(); } catch {}
  }
  agents.length = 0;
});

export function sleep(ms: number) { return new Promise(r => setTimeout(r, ms)); }

// The cases of a file share a chain and an owner, so under one name they would
// all get the registration of the first case.
export let CG_ID: string;
let cases = 0;
beforeEach(() => { CG_ID = `memory-layers-e2e-${cases += 1}`; });
export const ENTITY_BASE = 'urn:mem:entity';

export async function createAgent(name: string, overrides: Partial<DKGAgentConfig> = {}) {
  const chain = createEVMAdapter(HARDHAT_KEYS.CORE_OP);
  const agent = await DKGAgent.create({
    ...overrides,
    kaNumberAllocator: makeTestKaNumberAllocator(),
    name,
    listenPort: 0,
    chainAdapter: chain,
    nodeRole: 'core',
  });
  agents.push(agent);
  await agent.start();
  await installHardhatACKProvider(agent, chain);
  return agent;
}

export async function registerGraph(agent: DKGAgent, name: string) {
  await agent.createContextGraph({ id: CG_ID, name });
  await agent.registerContextGraph(CG_ID);
}

export async function writeDraft(
  agent: DKGAgent, name: string, quads: Parameters<DKGAgent['assertion']['write']>[2],
) {
  await agent.assertion.create(CG_ID, name);
  await agent.assertion.write(CG_ID, name, quads);
}

/**
 * Reopens a published asset for an update that replaces its content. Writing
 * appends, and the reopened draft holds the published statements, so the draft
 * is dropped and started again; a later "only the new value" is then exact.
 */
export async function reopenEmpty(agent: DKGAgent, contextGraphId: string, name: string, subGraphName?: string) {
  const scope = subGraphName === undefined ? {} : { subGraphName };
  const reopened = await agent.assertion.pullFrom(contextGraphId, name, 'vm', { ...scope, onConflict: 'replace' });
  expect(reopened.seeded).toBe(1);
  await agent.assertion.discard(contextGraphId, name, scope);
  await agent.assertion.create(contextGraphId, name, scope);
}

/**
 * What a user sees of the published names of `root`, exactly. The
 * `verifiable-memory` view and a query without a view read different graphs: an
 * old version that an update leaves behind can show in one of them only.
 */
export async function expectPublishedNames(
  agent: DKGAgent, contextGraphId: string, root: string, names: string[], subGraphName?: string,
) {
  const read = async (options: { view?: 'verifiable-memory'; subGraphName?: string }) => {
    const result = await agent.query(
      `SELECT ?name WHERE { <${root}> <http://schema.org/name> ?name }`,
      { contextGraphId, ...options },
    );
    return result.bindings.map((row) => String(row['name'])).sort();
  };
  const scope = subGraphName === undefined ? {} : { subGraphName };
  expect(await read({ view: 'verifiable-memory', ...scope }), 'in the verifiable-memory view').toEqual(names);
  expect(await read(scope), 'without a view').toEqual(names);
  // A sub-graph's asset does not show up in the graph's root.
  if (subGraphName !== undefined) expect(await read({}), 'in the root').toEqual([]);
}

export async function shareReady(agent: DKGAgent, name: string) {
  const share = await agent.assertion.promote(CG_ID, name);
  expect(share.publishReady).toBe(true);
  return share;
}

export async function processIntent(queue: TripleStoreAsyncLiftPublisher, intent: KnowledgeAssetVmPublishRequest) {
  const jobId = await queue.enqueueKnowledgeAssetVmPublish(intent);
  const processed = await queue.processNext('wallet-1');
  expect(processed?.jobId).toBe(jobId);
  return { jobId, processed };
}

export async function expectSharedNames(agent: DKGAgent, root: string, count: number) {
  const result = await agent.query(
    `SELECT ?name WHERE { <${root}> <http://schema.org/name> ?name }`,
    { contextGraphId: CG_ID, graphSuffix: '_shared_memory' },
  );
  expect(result.bindings).toHaveLength(count);
}
