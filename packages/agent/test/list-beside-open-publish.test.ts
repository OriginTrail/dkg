/**
 * A node publishes the share that it holds of an asset, while the author's list names a later one. That asset waits for the
 * result, and the author's other new assets don't: the list is the only lane that brings them. Two connected agents
 * with their stores, lists and deliveries; only the state of the publish is given.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { afterEach, expect, it, vi } from 'vitest';

import { DKGAgent } from '../src/index.js';
import { makeTestKaNumberAllocator } from './_helpers/ka-allocator.js';
import { NETWORK_ID } from './support/rfc64-local-catalog-repair-fixture.js';

const KAV10 = '0x4444444444444444444444444444444444444444';
const OWNER = `0x${'c1'.repeat(20)}`;
const CG = `${OWNER}/beside-publish`;
const TEXT = 'https://schema.org/text';
const agents: DKGAgent[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const agent of agents.splice(0)) await agent.stop().catch(() => undefined);
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function startAgent(name: string, peers: readonly string[] = []) {
  const dataDir = await mkdtemp(join(tmpdir(), `dkg-beside-publish-${name}-`));
  tempDirs.push(dataDir);
  const chain = new MockChainAdapter(NETWORK_ID, OWNER);
  vi.spyOn(chain, 'getEvmChainId').mockResolvedValue(20430n);
  vi.spyOn(chain, 'getKnowledgeAssetsLifecycleAddress').mockResolvedValue(KAV10);
  const agent = await DKGAgent.create({
    name, dataDir, listenHost: '127.0.0.1', listenPort: 0, bootstrapPeers: [], nodeRole: 'edge', store: new OxigraphStore(),
    chainAdapter: chain, kaNumberAllocator: makeTestKaNumberAllocator(),
    syncSharedMemoryOnConnect: false, syncReconcilerEnabled: false, vmReconcilerEnabled: false, syncOnConnectEnabled: false,
    durableSyncEnabled: false, agentProfileHeartbeatMs: 0,
    rfc64CatalogDeploymentProfile: { networkId: NETWORK_ID, assertedAtChainId: '20430', assertedAtKav10Address: KAV10 } as never,
    rfc64PublicCatalogAutoPublish: { peers, catalogIssuerDelegationExpiresAt: '1893456000000' as never },
  });
  agents.push(agent);
  await agent.start();
  agent.acceptOpenContextGraphPolicyV1({ networkId: NETWORK_ID, contextGraphId: CG, ownerAddress: OWNER } as never);
  return agent;
}

/** The texts that a node has in shared memory. */
async function texts(agent: DKGAgent): Promise<string[]> {
  const found = await agent.store.query(`SELECT ?text { GRAPH ?graph { ?s <${TEXT}> ?text } FILTER(CONTAINS(STR(?graph), "/_shared_memory/")) } ORDER BY ?text`);
  return found.type === 'bindings' ? found.bindings.map(({ text }) => JSON.parse(text!) as string) : [];
}

it('brings the author\'s other new asset at once, and the later share without a new list when the publish has its result', async () => {
  const member = await startAgent('member');
  const author = await startAgent('author', [member.peerId]);
  await member.connectTo(author.multiaddrs.find(address => address.includes('/tcp/'))!);
  const { agentAddress } = await author.registerAgent('author');
  const as = { agentAddress, authorAgentAddress: agentAddress };
  const share = async (name: string, text: string, subject = `urn:${name}`) => {
    await author.assertion.write(CG, name, [{ subject, predicate: TEXT, object: `"${text}"` }], as);
    await author.assertion.promote(CG, name, as);
    await author.awaitInFlightRfc64SwmInventoryObserversV1();
    await author.whenRfc64SwmCatalogProjectionSupervisorIdleV1();
    await author.whenRfc64CatalogHeadDeliveryIdleV1();
    await member.whenRfc64PublicCatalogReceiverIdleV1();
  };
  await author.assertion.create(CG, 'a', as);
  await share('a', 'first');
  expect(await texts(member)).toEqual(['first']);

  const isPublishOpen = vi.spyOn(member, 'isAnyPublishOpen').mockResolvedValue(true);
  await author.assertion.pullFrom(CG, 'a', 'swm', as);
  await share('a', 'more', 'urn:a:more');
  await author.assertion.create(CG, 'b', as);
  await share('b', 'other');
  expect(await texts(author)).toEqual(['first', 'more', 'other']);
  expect(isPublishOpen).toHaveBeenCalled();
  // No other lane runs on these nodes, so the list has brought it.
  await vi.waitFor(async () => { expect(await texts(member)).toEqual(['first', 'other']); }, { timeout: 10_000 });

  isPublishOpen.mockResolvedValue(false);
  await vi.waitFor(async () => { expect(await texts(member)).toEqual(['first', 'more', 'other']); }, { timeout: 40_000, interval: 250 });
}, 90_000);
