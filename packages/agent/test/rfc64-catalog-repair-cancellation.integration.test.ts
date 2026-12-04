import { describe, expect, it, vi } from 'vitest';
import type { TimestampMsV1 } from '@origintrail-official/dkg-core';
import { GraphManager, StoreSchedulerBusyError } from '@origintrail-official/dkg-storage';
import type { Rfc64CatalogAuthoringLaneDecisionV1 } from '../src/dkg-agent-rfc64-swm-catalog-projection.js';
import { catalogRepairDiagnosticV1 } from '../src/rfc64/catalog-repair-diagnostics-v1.js';
import {
  AUTHOR, AUTHOR_WALLET, CONTEXT_GRAPH_ID, NETWORK_ID, PROJECTION_QUADS,
  authorSealV1, publishInitialCatalogAssetV1, seedInventoryAssetV1, startRepairAgentV1,
} from './support/rfc64-local-catalog-repair-fixture.js';

function gate() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return { promise, release };
}

describe('catalog repair production cancellation handoff', () => {
  it('cancels sibling exact VM reads and physically drains them before settling', async () => {
    const agent = await startRepairAgentV1({
      name: 'catalog-repair-drain-signal',
      autoPublish: { peers: [], catalogIssuerDelegationExpiresAt: '1893456000000' as TimestampMsV1 },
      beforeStart: owner => {
        vi.spyOn(owner, 'getCustodialAgentPrivateKey').mockReturnValue(AUTHOR_WALLET.privateKey);
      },
    });
    agent.acceptOpenContextGraphPolicyV1({ networkId: NETWORK_ID, contextGraphId: CONTEXT_GRAPH_ID, ownerAddress: AUTHOR });
    for (let index = 1; index <= 10; index++) {
      await seedInventoryAssetV1(agent, `drain-${index}`, BigInt(index));
      await publishInitialCatalogAssetV1(agent, await authorSealV1(BigInt(index)), PROJECTION_QUADS, () => {});
    }
    // Model a finalized private lane's retained rows. Only authority selection
    // is adapted: the inventory, signatures, metadata and exact reads are real.
    const lanes = agent as unknown as {
      resolveRfc64CatalogAuthoringLaneDecisionV1(contextGraphId: string, subGraphName: string | null): Rfc64CatalogAuthoringLaneDecisionV1;
    };
    const decide = lanes.resolveRfc64CatalogAuthoringLaneDecisionV1.bind(agent);
    const lane = vi.spyOn(lanes, 'resolveRfc64CatalogAuthoringLaneDecisionV1').mockImplementation((contextGraphId, subGraphName) => {
      const decision = decide(contextGraphId, subGraphName);
      return decision.status !== 'active' ? decision : {
        ...decision,
        lane: { ...decision.lane, kind: 'private', projectionTargetPolicy: 'monotonic-union', acceptsFinalizedVmRepair: true },
      };
    });
    await agent.store.deleteByPattern({ graph: new GraphManager(agent.store).sharedMemoryMetaUri(CONTEXT_GRAPH_ID) });

    const failFirst = gate();
    const physicalDrain = gate();
    const supervisor = new AbortController();
    const failure = new StoreSchedulerBusyError('queue_wait_timeout', 'background', 'repair-drain-fixture');
    const signals: AbortSignal[] = [];
    let cancelled = 0;
    let settled = false;
    const query = agent.store.query.bind(agent.store);
    const reads = vi.spyOn(agent.store, 'query').mockImplementation(async (sparql, options) => {
      if (options?.source !== 'agent.rfc64.swmInventory.catalogReconcile.vmProjection') return query(sparql, options);
      const signal = options.signal;
      if (signal === undefined) throw new Error('VM projection read lost its cancellation signal');
      signals.push(signal);
      if (signals.length === 1) { await failFirst.promise; throw failure; }
      const onAbort = () => { cancelled++; };
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        // Cancellation is observable before the native/store work retires.
        await physicalDrain.promise;
        signal.throwIfAborted();
        return query(sparql, options);
      } finally { signal.removeEventListener('abort', onAbort); }
    });
    const result = agent.reconcileRfc64PublicCatalogFromSwmInventoryV1({
      contextGraphId: CONTEXT_GRAPH_ID, authorAddress: AUTHOR, signal: supervisor.signal,
    }).then(value => ({ value, error: undefined }), (error: unknown) => ({ value: undefined, error }))
      .finally(() => { settled = true; });
    try {
      await vi.waitFor(() => expect(signals).toHaveLength(8));
      failFirst.release();
      await vi.waitFor(() => expect(cancelled).toBe(7));
      expect(supervisor.signal.aborted).toBe(false);
      expect(signals.every(signal => signal !== supervisor.signal && signal.aborted)).toBe(true);
      expect(signals).toHaveLength(8); // Two more signed rows must remain undispatched.
      expect(settled).toBe(false);
      physicalDrain.release();
      const outcome = await result;
      expect(catalogRepairDiagnosticV1(outcome.error)).toMatchObject({ kind: 'queue_wait', stage: 'vm_projection' });
      expect(signals).toHaveLength(8);
    } finally {
      failFirst.release();
      physicalDrain.release();
      await result;
      reads.mockRestore();
      lane.mockRestore();
    }
  }, 30_000);
});
