// SPDX-License-Identifier: Apache-2.0
/**
 * OT-RFC-76 against the shared Hardhat node, which runs ContextGraphs 10.1.0: a
 * curated graph binds a Knowledge Asset only when its author is on the graph's
 * publisher list. A node that registers a curated graph without naming the
 * list lists its own keys, so its unnamed publish goes through. A graph whose
 * named list leaves the node's author out refuses that publish before any ACK
 * is collected. A PCA sponsors a registration only when the sending wallet
 * owns it or is registered to it, and only for a graph that wallet curates (or
 * a key that signs no transaction). The graph's curator changes the list, and
 * the publish follows it; the change, like a roster change, goes out from the
 * node wallet that owns the graph. Against a ContextGraphs without the views,
 * the capability probe answers false from the empty revert the node sends.
 */
import { TEST_SNAPSHOT_STORAGE } from '../../../scripts/testing/snapshot-storage.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ethers } from 'ethers';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { EVMChainAdapter } from '@origintrail-official/dkg-chain';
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
import { makeAdapterConfig, mintTokens } from '../../chain/test/hardhat-harness.js';

const OUTSIDER = '0x8ba1f109551bD432803012645Ac136ddd64DBA72';
const TIMEOUT_MS = 120_000;

let snapshotId: string;
let agent: DKGAgent;
let chain: ReturnType<typeof createEVMAdapter>;
let pcaOwner: ReturnType<typeof createEVMAdapter>;

function entity(name: string) {
  return { public: { '@context': { '@vocab': 'http://schema.org/' }, '@id': `http://example.org/${name}`, '@type': 'Thing', name } };
}

async function fund(address: string): Promise<void> {
  await mintTokens(createProvider(), getSharedContext().hubAddress, HARDHAT_KEYS.DEPLOYER, address, ethers.parseEther('100000'));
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

  it("refuses the node wallet's PCA for a graph another local agent curates, before sending; its own curator may use it", async () => {
    const committed = ethers.parseEther('100000');
    const { accountId } = await chain.createPublishingConvictionAccount(committed);
    const { agentAddress: other } = await agent.registerAgent('other-curator');
    const sender = chain.getSignerAddress();
    const provider = createProvider();
    for (const [id, accessPolicy] of [['other-curated', 1], ['other-open', 0]] as const) {
      await agent.createContextGraph({ id, name: id, accessPolicy, callerAgentAddress: other });
      const sent = await provider.getTransactionCount(sender);
      await expect(agent.registerContextGraph(id, { publishAuthorityAccountId: accountId, callerAgentAddress: other }))
        .rejects.toThrow(`local curator ${other} differs from registration chain signer ${sender}`);
      expect(await provider.getTransactionCount(sender)).toBe(sent);
      expect(await agent.readLocalContextGraphRegistrationStatus(id)).toBe('unregistered');
    }
    await agent.createContextGraph({ id: 'own-sponsored', name: 'own-sponsored', accessPolicy: 1 });
    const { onChainId } = await agent.registerContextGraph('own-sponsored', { publishAuthorityAccountId: accountId });
    expect(await chain.isAuthorizedAuthor(BigInt(onChainId), agent.getDefaultAgentAddress()!)).toBe(true);
  }, TIMEOUT_MS);

  it('adds and removes authors at the curator\'s request, and the publish follows the list', async () => {
    const nodeKeys = await chain.getContextGraphPublishers(await registerCurated('node-keys'));
    await registerCurated('changed-list', { publishers: [OUTSIDER] });
    const refused = { code: 'AUTHOR_NOT_CONTEXT_GRAPH_PUBLISHER' };
    await expect(agent.publish('changed-list', entity('BeforeAdd'))).rejects.toMatchObject(refused);

    const added = await agent.changeContextGraphPublishers('changed-list', 'add', nodeKeys);
    expect(added).toMatchObject({ publishers: [OUTSIDER, ...nodeKeys!], changed: nodeKeys, txHash: expect.stringMatching(/^0x/) });
    expect((await agent.publish('changed-list', entity('AfterAdd'))).status).toBe('confirmed');

    const removed = await agent.changeContextGraphPublishers('changed-list', 'remove', nodeKeys);
    expect(removed.changed).toEqual(nodeKeys);
    expect((await agent.getContextGraphPublishers('changed-list')).publishers).toEqual([OUTSIDER]);
    await expect(agent.publish('changed-list', entity('AfterRemove'))).rejects.toMatchObject(refused);
  }, TIMEOUT_MS);

  it('refuses another local agent even when this node holds the graph owner wallet', async () => {
    const id = 'curator-required';
    const onChainId = await registerCurated(id, { publishers: [OUTSIDER] });
    const { agentAddress: other } = await agent.registerAgent('publisher-list-non-curator');
    await expect(agent.changeContextGraphPublishers(id, 'add', [other], other))
      .rejects.toThrow(/Only the context graph curator/);
    expect(await chain.getContextGraphPublishers(onChainId)).toEqual([OUTSIDER]);
  }, TIMEOUT_MS);

  it('refuses, before sending, a change to a graph owned by a wallet the node does not hold', async () => {
    await fund(pcaOwner.getSignerAddress());
    const { contextGraphId } = await pcaOwner.createOnChainContextGraph({
      accessPolicy: 1, publishPolicy: 0, publishers: [pcaOwner.getSignerAddress()],
    });
    await expect(chain.changeContextGraphPublishers(contextGraphId, 'add', [OUTSIDER]))
      .rejects.toMatchObject({ code: 'CONTEXT_GRAPH_OWNER_NOT_HELD', owner: pcaOwner.getSignerAddress() });
    expect(await chain.getContextGraphPublishers(contextGraphId)).toEqual([pcaOwner.getSignerAddress()]);
  }, TIMEOUT_MS);

  it("changes the roster and the list of a graph from the node's wallet that owns it, not its first one", async () => {
    const { rpcUrl, hubAddress } = getSharedContext();
    const second = createEVMAdapter(HARDHAT_KEYS.EXTRA2);
    const twoWallets = new EVMChainAdapter(makeAdapterConfig(rpcUrl, hubAddress, HARDHAT_KEYS.CORE_OP, [HARDHAT_KEYS.EXTRA2]));
    try {
      await fund(second.getSignerAddress());
      const { contextGraphId } = await second.createOnChainContextGraph({
        accessPolicy: 1, publishPolicy: 0, publishers: [second.getSignerAddress()],
      });
      await expect(twoWallets.addContextGraphParticipantAgent(contextGraphId, OUTSIDER)).resolves.toMatchObject({ success: true });
      expect(await twoWallets.getContextGraphParticipantAgents(contextGraphId)).toContain(OUTSIDER);
      await expect(twoWallets.changeContextGraphPublishers(contextGraphId, 'add', [OUTSIDER])).resolves.toMatchObject({ success: true });
      expect(await twoWallets.isAuthorizedAuthor(contextGraphId, OUTSIDER)).toBe(true);
    } finally {
      second.destroy();
      twoWallets.destroy();
    }
  }, TIMEOUT_MS);

  it('reads a ContextGraphs without the views as an older network, from the empty revert this node sends', async () => {
    const { rpcUrl, hubAddress } = getSharedContext();
    const older = new EVMChainAdapter(makeAdapterConfig(rpcUrl, hubAddress, HARDHAT_KEYS.CORE_OP));
    try {
      expect(await older.supportsContextGraphPublisherList()).toBe(true);
      // Bind the facade to a deployed contract with neither the views nor a fallback (the Hub), as before 10.1.0.
      const contracts = (older as any).contracts;
      contracts.contextGraphs = contracts.contextGraphs.attach(hubAddress);
      // Hardhat echoes the empty revert data, so ethers reports data 0x and its own reason require(false).
      await expect(contracts.contextGraphs.isAuthorizedAuthor(0n, ethers.ZeroAddress))
        .rejects.toMatchObject({ code: 'CALL_EXCEPTION', data: '0x', reason: 'require(false)' });
      await expect(older.supportsContextGraphPublisherList()).resolves.toBe(false);
      await expect(older.isAuthorizedAuthor(1n, OUTSIDER)).resolves.toBeUndefined();
      await expect(older.getContextGraphPublishers(1n)).resolves.toBeUndefined();
    } finally {
      older.destroy();
    }
  }, TIMEOUT_MS);
});
