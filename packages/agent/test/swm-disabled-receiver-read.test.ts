// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { DKGAgent } from '../src/index.js';

let agent: DKGAgent | undefined;
let dataDir: string | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  await agent?.stop();
  await agent?.store.close();
  if (dataDir) await rm(dataDir, { recursive: true, force: true });
});
const CG = 'swm-disabled-receiver-read';
const COUNT = 'SELECT (COUNT(*) AS ?n) WHERE { ?s ?p ?o }';
async function create() {
  dataDir = await mkdtemp(join(tmpdir(), 'dkg-swm-disabled-read-'));
  agent = await DKGAgent.create({ name: 'DisabledReceiverRead', dataDir,
    chainAdapter: new MockChainAdapter('otp:20430'), nodeRole: 'edge',
    listenHost: '127.0.0.1', listenPort: 0, bootstrapPeers: [],
    syncOnConnectEnabled: false, syncReconcilerEnabled: false, vmReconcilerEnabled: false,
    durableSyncEnabled: false, agentProfileHeartbeatMs: 0,
  });
  await agent.registerAgent('Creator');
  await agent.start();
  await agent.createContextGraph({ id: CG, name: 'Disabled receiver' });
  await agent.whenRfc64CatalogResponsibilitiesIdleV1();
  expect(agent.readRfc64CatalogResponsibilityV1(CG).active).toBe(true);
  expect(await agent.resolveSharedMemoryReadAdmission(CG)).toMatchObject({ outcome: 'allowed' });
  return agent;
}

it('keeps a public creator read denied after create and unsubscribe, rather than retrying forever', async () => {
  const node = await create();
  node.unsubscribeFromContextGraph(CG);
  await node.whenRfc64CatalogResponsibilitiesIdleV1();
  expect(node.resolveRfc64CatalogReceiverAuthorityV1(CG)).toMatchObject({ active: false, reconciliationLane: 'disabled' });
  expect(await node.resolveContextGraphReadAuthority(CG)).toMatchObject({ outcome: 'allowed' });
  expect(await node.resolveSharedMemoryReadAdmission(CG)).toMatchObject({ outcome: 'denied' });
  await expect(node.query(COUNT, { contextGraphId: CG, view: 'shared-working-memory', accessDenied: 'error' }))
    .rejects.toMatchObject({ code: 'QUERY_ACCESS_DENIED' });
  const result = await node.query(COUNT, { contextGraphId: CG, view: 'shared-working-memory' });
  expect(result.bindings).toHaveLength(1);
  expect(String(result.bindings[0].n)).toContain('0');
});

it('still reports a retryable wait while active responsibility awaits accepted authority', async () => {
  const node = await create();
  const accepted = node.resolveRfc64CatalogReceiverAuthorityV1(CG);
  // The production refresh fence suspends the receiver without withdrawing responsibility.
  vi.spyOn(node, 'resolveRfc64CatalogReceiverAuthorityV1').mockReturnValue({ ...accepted,
    active: false, reconciliationLane: 'disabled', suspensionReason: 'authority-refresh', track2Enabled: false, authoringAllowed: false });
  expect(await node.resolveSharedMemoryReadAdmission(CG)).toMatchObject({ outcome: 'pending' });
  await expect(node.query(COUNT, { contextGraphId: CG, view: 'shared-working-memory' }))
    .rejects.toMatchObject({ code: 'CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE', retryable: true });
});
