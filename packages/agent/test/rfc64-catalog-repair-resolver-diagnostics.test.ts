import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GraphManager, OxigraphStore, StoreSchedulerBusyError } from '@origintrail-official/dkg-storage';
import { storeKnowledgeAssetOperationPublicQuads, storeKnowledgeAssetWorkspaceHead } from '@origintrail-official/dkg-publisher';
import type { Digest32V1 } from '@origintrail-official/dkg-core';
import { resolveRfc64InventoryWorkspaceCatalogAssetV1 } from '../src/rfc64/swm-catalog-durable-asset-resolver-v1.js';
import { catalogRepairDiagnosticV1, catalogRepairErrorSummaryV1 } from '../src/rfc64/catalog-repair-diagnostics-v1.js';
import { AUTHOR, CONTEXT_GRAPH_ID, PROJECTION_QUADS, createSeal, createInventoryRow, seedDurableSeal, seedVmProjection } from './support/durable-catalog-asset-fixture.js';

let store: OxigraphStore;
let seal: Awaited<ReturnType<typeof createSeal>>;
let row: ReturnType<typeof createInventoryRow>;
beforeEach(async () => {
  store = new OxigraphStore();
  seal = await createSeal();
  row = createInventoryRow(seal);
  await seedDurableSeal(store, seal);
});
afterEach(async () => { vi.restoreAllMocks(); await store.close(); });
const resolve = (laneKind: 'public' | 'private') => resolveRfc64InventoryWorkspaceCatalogAssetV1({
  store, contextGraphId: CONTEXT_GRAPH_ID, authorAddress: AUTHOR, laneKind, row,
});

function assertDiagnostic(error: unknown, stage: string, kind: string) {
  const diagnostic = catalogRepairDiagnosticV1(error);
  expect(diagnostic).toEqual({ kind, stage, source: `catalog.${stage}`, stageElapsedMs: expect.any(Number) });
  expect(Number.isFinite(diagnostic.stageElapsedMs)).toBe(true);
  expect(diagnostic.stageElapsedMs).toBeGreaterThanOrEqual(0);
  const publicText = JSON.stringify(diagnostic) + catalogRepairErrorSummaryV1(error);
  for (const secret of [seal.kaUal, AUTHOR, CONTEXT_GRAPH_ID, 'private-read-source']) expect(publicText).not.toContain(secret);
}

describe('production durable resolver diagnostic stages', () => {
  it.each(['workspace_head', 'public_snapshot', 'vm_metadata', 'vm_projection'] as const)(
    'attributes a typed queue timeout at the actual %s read', async stage => {
      const publicLane = stage === 'public_snapshot';
      if (publicLane) {
        const graphManager = new GraphManager(store);
        await storeKnowledgeAssetOperationPublicQuads({ store, graphManager, contextGraphId: CONTEXT_GRAPH_ID,
          shareOperationId: row.shareOperationId, kaUal: seal.kaUal, assertionVersion: seal.assertionVersion,
          quads: PROJECTION_QUADS, privateTripleCount: 0, publisherPeerId: 'diagnostic-fixture',
          accessPolicy: 'public', agentAddress: AUTHOR, timestamp: new Date(seal.assertionFinalizedAt) });
        await storeKnowledgeAssetWorkspaceHead({ store, graphManager, contextGraphId: CONTEXT_GRAPH_ID,
          shareOperationId: row.shareOperationId, kaUal: seal.kaUal, assertionVersion: seal.assertionVersion });
      } else await seedVmProjection(store, seal, PROJECTION_QUADS);
      const cause = new StoreSchedulerBusyError('queue_wait_timeout', 'background', 'private-read-source');
      const query = store.query.bind(store);
      let injected = false;
      const spy = vi.spyOn(store, 'query').mockImplementation((sparql, options) => {
        const target = stage === 'workspace_head' ? options?.source === 'publisher.workspaceHead.acquire'
          : stage === 'public_snapshot' ? sparql.includes('SELECT ?scopeVersion ?kaUal ?assertionVersion ?snapshotRef')
          : stage === 'vm_metadata' ? sparql.includes('SELECT ?predicate ?object') && sparql.includes(`<${seal.kaUal}>`)
          : options?.source === 'agent.rfc64.swmInventory.catalogReconcile.vmProjection';
        if (target && !injected) { injected = true; return Promise.reject(cause); }
        return query(sparql, options);
      });
      const error = await resolve(publicLane ? 'public' : 'private').catch((failure: unknown) => failure);
      expect(injected).toBe(true);
      assertDiagnostic(error, stage, 'queue_wait');
      const causes: unknown[] = [];
      for (let current = error; current instanceof Error && causes.length < 8; current = current.cause) causes.push(current);
      expect(causes).toContain(cause);
      spy.mockRestore();
      await expect(resolve(publicLane ? 'public' : 'private')).resolves.toMatchObject({ seal });
    },
  );

  it('attributes a signed-row digest mismatch to projection validation', async () => {
    await seedVmProjection(store, seal, PROJECTION_QUADS);
    row = Object.freeze({ ...row, projectionDigest: `0x${'ef'.repeat(32)}` as Digest32V1 });
    const error = await resolve('private').catch((failure: unknown) => failure);
    assertDiagnostic(error, 'projection_validation', 'integrity');
    expect(error).toHaveProperty('cause');
    row = createInventoryRow(seal);
    await expect(resolve('private')).resolves.toMatchObject({ seal });
  });
});
