import { describe, expect, it, vi } from 'vitest';
import type { Digest32V1, EvmAddressV1, TimestampMsV1 } from '@origintrail-official/dkg-core';
import {
  AUTHOR, AUTHOR_WALLET, CONTEXT_GRAPH_ID, LEGACY_CONTEXT_GRAPH_ID, NETWORK_ID, REMOTE_AUTHOR,
  seedInventoryAssetV1, startRepairAgentV1,
} from './support/rfc64-local-catalog-repair-fixture.js';

describe('catalog repair production revision composition', () => {
  it('wakes for its persisted signed head while retaining other scope and author cooldowns', async () => {
    const agent = await startRepairAgentV1({
      name: 'persisted-repair-head-change',
      autoPublish: { peers: [], catalogIssuerDelegationExpiresAt: '1893456000000' as TimestampMsV1 },
      beforeStart: owner => {
        vi.spyOn(owner, 'getCustodialAgentPrivateKey').mockReturnValue(AUTHOR_WALLET.privateKey);
      },
    });
    for (const contextGraphId of [CONTEXT_GRAPH_ID, LEGACY_CONTEXT_GRAPH_ID]) {
      agent.acceptOpenContextGraphPolicyV1({ networkId: NETWORK_ID, contextGraphId, ownerAddress: AUTHOR });
    }
    const seeded = await seedInventoryAssetV1(agent, 'revision-a', 41n);
    const persistence = (agent as unknown as {
      rfc64PersistenceV1: { swmAuthorInventory: {
        readSwmAuthorInventoryHeadDigestV1(scope: Digest32V1, author: EvmAddressV1): Digest32V1 | null;
      } };
    }).rfc64PersistenceV1.swmAuthorInventory;
    const headA = persistence.readSwmAuthorInventoryHeadDigestV1(seeded.scopeDigest, AUTHOR);
    expect(headA).toMatch(/^0x[0-9a-f]{64}$/);
    const reconcile = vi.spyOn(agent, 'reconcileRfc64PublicCatalogFromSwmInventoryV1')
      .mockRejectedValue(new Error('transient repair dependency unavailable'));
    const targets = [
      { contextGraphId: CONTEXT_GRAPH_ID, authorAddress: AUTHOR },
      { contextGraphId: CONTEXT_GRAPH_ID, authorAddress: REMOTE_AUTHOR },
      { contextGraphId: LEGACY_CONTEXT_GRAPH_ID, authorAddress: AUTHOR },
    ];
    const requestAll = () => {
      for (const target of targets) expect(agent.requestRfc64SwmCatalogProjectionV1(target)).toBe(true);
      return agent.whenRfc64SwmCatalogProjectionSupervisorIdleV1();
    };
    const statuses = () => agent.readRfc64SwmCatalogProjectionSupervisorStatusV1()!.repairs;
    vi.useFakeTimers();
    try {
      await requestAll();
      expect(reconcile).toHaveBeenCalledTimes(3);
      const first = statuses();
      for (const target of targets) expect(first).toContainEqual(expect.objectContaining({
        ...target, outcome: 'failed', attempts: 1, consecutiveFailures: 1,
        nextAttemptAtMs: expect.any(Number),
      }));
      const deadline = first.find(row => row.contextGraphId === CONTEXT_GRAPH_ID && row.authorAddress === AUTHOR)!.nextAttemptAtMs!;
      expect(deadline).toBeGreaterThan(Date.now());
      await requestAll();
      expect(reconcile).toHaveBeenCalledTimes(3);

      // This uses the real signed producer, durable persistence and production
      // readRepairRevision closure. No head/revision getter is substituted.
      await seedInventoryAssetV1(agent, 'revision-b', 42n);
      const headB = persistence.readSwmAuthorInventoryHeadDigestV1(seeded.scopeDigest, AUTHOR);
      expect(headB).not.toBe(headA);
      expect(headB).toMatch(/^0x[0-9a-f]{64}$/);
      expect(Date.now()).toBeLessThan(deadline);
      await requestAll();
      expect(reconcile).toHaveBeenCalledTimes(4);
      expect(reconcile.mock.calls[3][0]).toMatchObject(targets[0]);
      expect(statuses()).toContainEqual(expect.objectContaining({
        ...targets[0], attempts: 2, consecutiveFailures: 1,
      }));
      for (const target of targets.slice(1)) {
        const before = first.find(row => row.contextGraphId === target.contextGraphId && row.authorAddress === target.authorAddress);
        expect(statuses()).toContainEqual(before);
      }
      await requestAll();
      expect(reconcile).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  }, 30_000);
});
