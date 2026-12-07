// SPDX-License-Identifier: Apache-2.0
/**
 * OT-RFC-76 against the shared Hardhat node, which runs ContextGraphs 10.1.0: a
 * curated graph binds a Knowledge Asset only when its author is on the graph's
 * publisher list. A node that registers a curated graph without naming the
 * list lists its own keys, so its unnamed publish goes through. A graph whose
 * named list leaves the node's author out refuses that publish before any ACK
 * is collected. A PCA sponsors a registration only when the sending wallet
 * owns it or is registered to it.
 */
import { TEST_SNAPSHOT_STORAGE } from '../../../scripts/testing/snapshot-storage.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ethers } from 'ethers';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { DKGAgent } from '../src/index.js';
import { makeTestKaNumberAllocator } from './_helpers/ka-allocator.js';
import { installHardhatACKProvider } from './_helpers/v10-acks.js';
import {
  createEVMAdapter,
  createProvider,
  getSharedContext,
  HARDHAT_KEYS,
  revertSnapshot,
  takeSnapshot,
} from '../../chain/test/evm-test-context.js';
import { mintTokens } from '../../chain/test/hardhat-harness.js';

const OUTSIDER = '0x8ba1f109551bD432803012645Ac136ddd64DBA72';
const TIMEOUT_MS = 120_000;

let snapshotId: string;
let agent: DKGAgent;
let chain: ReturnType<typeof createEVMAdapter>;
let pcaOwner: ReturnType<typeof createEVMAdapter>;

function entity(name: string) {
  return { public: { '@context': { '@vocab': 'http://schema.org/' }, '@id': `http://example.org/${name}`, '@type': 'Thing', name } };
}

async function registerCurated(id: string, opts?: { publishers?: string[] }): Promise<bigint> {
  await agent.createContextGraph({ id, name: id, accessPolicy: 1 });
  return BigInt((await agent.registerContextGraph(id, opts)).onChainId);
}

describe('OT-RFC-76 publisher lists on ContextGraphs 10.1.0', () => {
  beforeAll(async () => {
    snapshotId = await takeSnapshot();
    const { hubAddress } = getSharedContext();
    const coreOp = new ethers.Wallet(HARDHAT_KEYS.CORE_OP);
    await mintTokens(createProvider(), hubAddress, HARDHAT_KEYS.DEPLOYER, coreOp.address, ethers.parseEther('50000000'));
    chain = createEVMAdapter(HARDHAT_KEYS.CORE_OP);
    pcaOwner = createEVMAdapter(HARDHAT_KEYS.EXTRA1);
    agent = await DKGAgent.create({
      kaNumberAllocator: makeTestKaNumberAllocator(),
      name: 'PublisherListCurator',
      listenPort: 0,
      listenHost: '127.0.0.1',
      skills: [],
      chainAdapter: chain,
      nodeRole: 'edge',
      rfc64CatalogActivation: { enabled: false },
      sharedMemoryPublicSnapshotStorage: TEST_SNAPSHOT_STORAGE,
      store: new OxigraphStore(),
    });
    await agent.start();
    await installHardhatACKProvider(agent);
  }, TIMEOUT_MS);

  afterAll(async () => {
    await agent?.stop().catch(() => {});
    pcaOwner?.destroy();
    if (snapshotId) await revertSnapshot(snapshotId);
  });

  it("lists the node's own keys by default, so its unnamed publish goes through", async () => {
    expect(await chain.supportsContextGraphPublisherList()).toBe(true);
    const onChainId = await registerCurated('listed-by-default');
    expect(await chain.isAuthorizedAuthor(onChainId, agent.getDefaultAgentAddress()!)).toBe(true);
    expect(await chain.isAuthorizedAuthor(onChainId, OUTSIDER)).toBe(false);
    const result = await agent.publish('listed-by-default', entity('ListedByDefault'));
    expect(result.status).toBe('confirmed');
  }, TIMEOUT_MS);

  it('refuses, before any ACK, an author the named list leaves out', async () => {
    const onChainId = await registerCurated('listed-by-name', { publishers: [OUTSIDER] });
    expect(await chain.isAuthorizedAuthor(onChainId, OUTSIDER)).toBe(true);
    expect(await chain.isAuthorizedAuthor(onChainId, agent.getDefaultAgentAddress()!)).toBe(false);
    await expect(agent.publish('listed-by-name', entity('ListedByName')))
      .rejects.toMatchObject({ code: 'AUTHOR_NOT_CONTEXT_GRAPH_PUBLISHER' });
  }, TIMEOUT_MS);

  it("refuses a PCA sponsor that the node's wallet neither owns nor is registered to, before sending", async () => {
    const committed = ethers.parseEther('100000');
    await mintTokens(createProvider(), getSharedContext().hubAddress, HARDHAT_KEYS.DEPLOYER, pcaOwner.getSignerAddress(), committed);
    const { accountId } = await pcaOwner.createPublishingConvictionAccount(committed);
    await agent.createContextGraph({ id: 'foreign-sponsor', name: 'foreign-sponsor', accessPolicy: 1 });
    await expect(agent.registerContextGraph('foreign-sponsor', { publishAuthorityAccountId: accountId }))
      .rejects.toThrow(/neither owns it nor is registered to it/);
    expect(await agent.readLocalContextGraphRegistrationStatus('foreign-sponsor')).toBe('unregistered');
  }, TIMEOUT_MS);
});
