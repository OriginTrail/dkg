// SPDX-License-Identifier: Apache-2.0
import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { contextGraphSharedMemoryUri } from '@origintrail-official/dkg-core';
import { DKGAgent } from '../src/index.js';
import type { ContextGraphMembershipStore, ContextGraphSubscriptionStore } from '../src/dkg-agent-types.js';

let directory: string;
const nodes: DKGAgent[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const node of nodes) { await node.stop(); await node.store.close(); }
  nodes.length = 0;
  if (directory) await rm(directory, { recursive: true, force: true });
});

/** Real disk-backed application ports; each restarted node rereads them from disk. */
function journals(path: string) {
  type State = Record<string, Record<string, any>>;
  const read = (): State => existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
  const rows = (table: string) => Object.values(read()[table] ?? {});
  const put = (table: string, key: string, value?: unknown) => {
    const state = read(); state[table] ??= {};
    if (value === undefined) delete state[table][key]; else state[table][key] = value;
    writeFileSync(`${path}.tmp`, JSON.stringify(state)); renameSync(`${path}.tmp`, path);
  };
  const contextGraphSubscriptionStore: ContextGraphSubscriptionStore = {
    loadAll: async () => rows('subscriptions'), load: async id => read().subscriptions?.[id] ?? null,
    save: async row => put('subscriptions', row.id, row), delete: async id => put('subscriptions', id),
  };
  const contextGraphMembershipStore: ContextGraphMembershipStore = {
    loadAll: async () => rows('members'),
    upsert: async row => put('members', JSON.stringify([row.contextGraphId, row.principalType, row.principalId]), row),
    delete: async (id, type, principal) => put('members', JSON.stringify([id, type, principal])),
    localOrigins: { loadLocalOrigins: async () => rows('origins'),
      recordLocalOrigin: async row => put('origins', row.contextGraphId, row) },
  };
  return { contextGraphSubscriptionStore, contextGraphMembershipStore };
}

it('waits after a persistent restart, then returns the original SWM data when catalog authority returns', async () => {
  directory = await mkdtemp(join(tmpdir(), 'dkg-swm-read-restart-'));
  const cg = 'swm-readiness-restart';
  const make = async () => {
    const node = await DKGAgent.create({ name: 'ReadinessRestart', dataDir: directory,
      ...journals(join(directory, 'journals.json')), chainAdapter: new MockChainAdapter('otp:20430'),
      nodeRole: 'edge', listenHost: '127.0.0.1', listenPort: 0, bootstrapPeers: [],
      syncOnConnectEnabled: false, syncReconcilerEnabled: false, vmReconcilerEnabled: false,
      durableSyncEnabled: false, agentProfileHeartbeatMs: 0 });
    nodes.push(node); return node;
  };
  const first = await make();
  const creator = await first.registerAgent('Creator');
  await first.start();
  await first.createContextGraph({ id: cg, name: 'Restart readiness' });
  await first.whenRfc64CatalogResponsibilitiesIdleV1();
  await first.store.insert([{ subject: 'urn:before-restart', predicate: 'urn:value', object: '"persisted"',
    graph: contextGraphSharedMemoryUri(cg) }]);
  const query = 'SELECT ?s ?v WHERE { ?s <urn:value> ?v }';
  const options = { contextGraphId: cg, view: 'shared-working-memory', callerAgentAddress: creator.agentAddress } as const;
  const expected = await first.query(query, options);
  expect(expected.bindings).toEqual([{ s: 'urn:before-restart', v: '"persisted"' }]);
  await first.stop(); await first.store.close(); nodes.splice(nodes.indexOf(first), 1);

  const restarted = await make();
  // Hold owner lookup at the metadata dependency, leaving the real catalog refresh fence in charge.
  const owner = vi.spyOn(restarted as any, 'getContextGraphOwner').mockResolvedValue(null);
  await restarted.start();
  await restarted.whenRfc64CatalogResponsibilitiesIdleV1();
  expect(restarted.listLocalAgents().some(local => local.agentAddress === creator.agentAddress)).toBe(true);
  expect(await restarted.resolveContextGraphReadAuthority(cg, { callerAgentAddress: creator.agentAddress }))
    .toMatchObject({ outcome: 'allowed' });
  expect(restarted.resolveRfc64CatalogReceiverAuthorityV1(cg))
    .toMatchObject({ reconciliationLane: 'disabled', suspensionReason: 'authority-refresh' });
  await expect(restarted.query(query, options))
    .rejects.toMatchObject({ code: 'CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE', retryable: true });
  owner.mockRestore();
  await restarted.reconcileRfc64CatalogResponsibilityV1(cg);
  await restarted.whenRfc64CatalogResponsibilitiesIdleV1();
  expect((await restarted.query(query, options)).bindings).toEqual(expected.bindings);
}, 60_000);
