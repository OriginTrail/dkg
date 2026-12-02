// SPDX-License-Identifier: Apache-2.0
import { multiaddr } from '@multiformats/multiaddr';
import { afterEach, expect, it } from 'vitest';
import type { DKGNodeConfig } from '@origintrail-official/dkg-core';
import { NoChainAdapter } from '@origintrail-official/dkg-chain';
import { createRfc64RolloutAgentHarness, RFC64_ROLLOUT_DEPLOYMENT as DEPLOYMENT } from './_helpers/rfc64-rollout-agent-harness.js';
import { makeTestKaNumberAllocator } from './_helpers/ka-allocator.js';
import { allowAllNetworkAdmission, asSyncOnConnectTestAgent } from './_helpers/sync-on-connect-test-fixture.js';
import type { DKGAgent } from '../src/index.js';

const { startAgent, stopAgent, cleanup } = createRfc64RolloutAgentHarness();
afterEach(cleanup);
function chain() {
  return Object.assign(new NoChainAdapter(), {
    chainId: DEPLOYMENT.networkId,
    getEvmChainId: async () => BigInt(DEPLOYMENT.assertedAtChainId),
    getKnowledgeAssetsLifecycleAddress: async () => DEPLOYMENT.assertedAtKav10Address,
    contextGraphAuthorityIndexRevisionReader: {
      resolveFinalizedContextGraphAuthoritySnapshotsByNameHashes: async () => new Map(),
      readContextGraphAuthorityIndexRevisions: async () => new Map(), whenIdle: async () => {},
    },
  });
}
async function node(name: string, byte: string) {
  const agent = await startAgent({ name, beforeStart: agent => { (agent.node as unknown as { config: DKGNodeConfig }).config.enableMdns = false; }, config: {
    rfc64CatalogDeploymentProfile: DEPLOYMENT, chainAdapter: chain(), kaNumberAllocator: makeTestKaNumberAllocator(),
    chainConfig: { rpcUrl: 'http://127.0.0.1:1', hubAddress: '0x3333333333333333333333333333333333333333',
      operationalKeys: [`0x${byte.repeat(32)}`] },
    syncOnConnectEnabled: true, syncSharedMemoryOnConnect: true, durableSyncEnabled: true,
  } });
  // Peer identity admission is outside this loopback catalog/data recovery test.
  allowAllNetworkAdmission(asSyncOnConnectTestAgent(agent));
  return agent;
}
async function connect(a: DKGAgent, b: DKGAgent) {
  const address = b.multiaddrs.find(value => value.includes('/tcp/'));
  if (!address) throw new Error('Missing loopback TCP address');
  await a.node.libp2p.dial(multiaddr(address));
}
it.each(['owner', 'member'])('delivers an offline %s share when a follower connects later, without another share', async role => {
  let author = await node('OfflineAuthor', '70');
  const identity = await author.registerAgent('Author');
  const contextGraphId = `${identity.agentAddress.toLowerCase()}/offline-catchup`;
  await author.createContextGraph({ id: contextGraphId, name: 'Offline catchup', accessPolicy: 0,
    callerAgentAddress: identity.agentAddress });
  await author.whenRfc64CatalogResponsibilitiesIdleV1();
  if (role === 'member') {
    const owner = author;
    author = await node('OfflineMember', '72');
    await author.registerAgent('Member');
    await connect(author, owner);
    await connect(owner, author);
    expect(await author.resolveContextGraphSubscriptionBootstrapAuthority(contextGraphId, { allowSubscriptionFallback: false }))
      .toMatchObject({ outcome: 'allowed' });
    author.subscribeToContextGraph(contextGraphId, { syncMode: 'always-on' });
    await author.whenRfc64CatalogResponsibilitiesIdleV1();
    await expect.poll(() => author.contextGraphExists(contextGraphId), { timeout: 10_000, interval: 100 }).toBe(true);
    await stopAgent(owner);
    await expect.poll(() => author.node.libp2p.getConnections().length).toBe(0);
  }
  expect(author.node.libp2p.getConnections()).toHaveLength(0);
  await author.assertion.create(contextGraphId, 'offline');
  await author.assertion.write(contextGraphId, 'offline', [{ subject: 'urn:offline', predicate: 'urn:value', object: '"before-connect"' }]);
  const shared = await author.assertion.promote(contextGraphId, 'offline');
  expect(shared.sealed).toBe(true);
  const follower = await node('LateFollower', '71');
  await connect(follower, author);
  await connect(author, follower);
  expect(await follower.resolveContextGraphSubscriptionBootstrapAuthority(contextGraphId, { allowSubscriptionFallback: false }))
    .toMatchObject({ outcome: 'allowed' });
  follower.subscribeToContextGraph(contextGraphId, { syncMode: 'always-on' });
  await follower.whenRfc64CatalogResponsibilitiesIdleV1();
  await expect.poll(async () => {
    const result = await follower.query('SELECT ?v WHERE { <urn:offline> <urn:value> ?v }',
      { contextGraphId, view: 'shared-working-memory' });
    return result.bindings;
  }, { timeout: 30_000, interval: 250 }).toEqual([{ v: '"before-connect"' }]);
}, 60_000);
