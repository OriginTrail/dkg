/// <reference lib="es2024.promise" />
import { InventoryAdmissionClosedV1, rfc64SwmInventoryAssetKeyV1, rfc64SwmInventoryShadowRuntimeV1 } from '../src/rfc64/swm-inventory-shadow-runtime-v1.js';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createOperationContext,
  type ContextGraphIdV1,
  type Digest32V1,
  type TimestampMsV1,
  type PositiveDecimalU64V1, type DecimalU64V1,
} from '@origintrail-official/dkg-core';
import {
  OxigraphStore,
  StorePriorityScheduler,
  withDefaultStoreWorkPriority,
} from '@origintrail-official/dkg-storage';
import {
  buildOpenOwnerContextGraphPolicyV1,
  unsignedOpenContextGraphPolicyEnvelopeV1,
} from '../src/rfc64/open-catalog-policy-v1.js';
import {
  AUTHOR,
  AUTHOR_WALLET,
  CONTEXT_GRAPH_ID,
  LEGACY_CONTEXT_GRAPH_ID,
  NATIVE_DEPLOYMENT,
  NETWORK_ID,
  REMOTE_AUTHOR,
  catalogScopeDigestV1,
  scheduledRepairStoreV1,
  seedInventoryAssetV1,
  startRepairAgentV1,
} from './support/rfc64-local-catalog-repair-fixture.js';

import { observeConfirmedV1, seedPlacementAssetV1, startPlacementAgentV1 } from './support/rfc64-publication-placement-fixture.js';

afterEach(() => {
  vi.useRealTimers();
});

describe('RFC-64 local SWM catalog projection repair', () => {
  it('periodically repairs a default-mode projection without a bootstrap manifest', async () => {
    const agent = await startRepairAgentV1({
      name: 'default-mode-periodic-retry',
      autoPublish: {
        peers: [],
        catalogIssuerDelegationExpiresAt: '1893456000000' as TimestampMsV1,
      },
    });
    agent.acceptOpenContextGraphPolicyV1({
      networkId: NETWORK_ID,
      contextGraphId: CONTEXT_GRAPH_ID,
      ownerAddress: AUTHOR,
    });
    const repair = vi.spyOn(agent, 'reconcileRfc64PublicCatalogFromSwmInventoryV1')
      .mockRejectedValueOnce(new Error('simulated detached projection failure'))
      .mockResolvedValue(null);
    vi.useFakeTimers();

    expect(agent.requestRfc64SwmCatalogProjectionV1({
      contextGraphId: CONTEXT_GRAPH_ID,
      authorAddress: AUTHOR,
    })).toBe(true);
    await agent.whenRfc64SwmCatalogProjectionSupervisorIdleV1();
    expect(repair).toHaveBeenCalledTimes(1);
    expect(agent.readRfc64SwmCatalogProjectionSupervisorStatusV1())
      .toMatchObject({ retryIntervalMs: 5_000 });

    await vi.advanceTimersByTimeAsync(5_000);
    await agent.whenRfc64SwmCatalogProjectionSupervisorIdleV1();
    expect(repair).toHaveBeenCalledTimes(2);
    expect(agent.readRfc64SwmCatalogProjectionSupervisorStatusV1()?.repairs)
      .toEqual([expect.objectContaining({ outcome: 'no-inventory', attempts: 2 })]);
    vi.useRealTimers();
  });

  it('retries without widening graph or author scope', async () => {
    const policy = buildOpenOwnerContextGraphPolicyV1({
      networkId: NETWORK_ID,
      contextGraphId: CONTEXT_GRAPH_ID,
      ownerAddress: AUTHOR,
    });
    const legacyPolicy = buildOpenOwnerContextGraphPolicyV1({
      networkId: NETWORK_ID,
      contextGraphId: LEGACY_CONTEXT_GRAPH_ID,
      ownerAddress: AUTHOR,
    });
    const inventoryHeadObjectDigest = `0x${'91'.repeat(32)}` as Digest32V1;
    let repairSpy!: ReturnType<typeof vi.spyOn>;
    const agent = await startRepairAgentV1({
      name: 'bounded-retry',
      activation: {
        deploymentProfile: NATIVE_DEPLOYMENT,
        autoPublish: {
          peers: [],
          catalogIssuerDelegationExpiresAt: '1893456000000' as TimestampMsV1,
        },
        rollout: {
          contextGraphModes: {
            [CONTEXT_GRAPH_ID]: 'catalog',
            [LEGACY_CONTEXT_GRAPH_ID]: 'legacy',
          },
        },
        bootstrap: {
          acceptedPublicPolicies: [{
            policyEnvelope: unsignedOpenContextGraphPolicyEnvelopeV1(policy),
            targets: [{ authorAddress: AUTHOR, providers: ['local-provider'] }, {
              authorAddress: REMOTE_AUTHOR,
              providers: ['remote-provider'],
            }],
          }, {
            policyEnvelope: unsignedOpenContextGraphPolicyEnvelopeV1(legacyPolicy),
            targets: [{ authorAddress: AUTHOR, providers: ['legacy-provider'] }],
          }],
          retryIntervalMs: 1_000,
        },
      },
      beforeStart: (startingAgent) => {
        vi.spyOn(startingAgent, 'listLocalAgents').mockReturnValue([
          { agentAddress: AUTHOR } as never,
        ]);
        vi.spyOn(startingAgent, 'synchronizeRfc64CatalogRolloutFromProvidersV1')
          .mockResolvedValue(null);
        repairSpy = vi.spyOn(
          startingAgent,
          'reconcileRfc64PublicCatalogFromSwmInventoryV1',
        )
          .mockRejectedValueOnce(new Error('simulated projection failure'))
          .mockResolvedValue({
            status: 'existing',
            appliedHead: {
              catalogScopeDigest: catalogScopeDigestV1(),
              authorAddress: AUTHOR,
              currentCatalogHeadDigest: `0x${'92'.repeat(32)}` as Digest32V1,
              appliedInventoryDigest: `0x${'93'.repeat(32)}` as Digest32V1,
              catalogVersion: '1',
              inventoryRowCount: '1',
            },
            successorsApplied: 0,
            targetAssetCount: 1,
            inventoryHeadObjectDigest,
          });
      },
    });
    agent.subscribeToContextGraph(CONTEXT_GRAPH_ID);

    await vi.waitFor(() => {
      expect(agent.readRfc64SwmCatalogProjectionSupervisorStatusV1()?.repairs)
        .toEqual([expect.objectContaining({
          contextGraphId: CONTEXT_GRAPH_ID,
          authorAddress: AUTHOR,
          outcome: 'reconciled',
          attempts: 2,
          inventoryHeadObjectDigest,
        })]);
    }, { timeout: 10_000, interval: 20 });
    expect(repairSpy.mock.calls.map(([input]) => ({
      contextGraphId: input.contextGraphId,
      authorAddress: input.authorAddress,
    }))).toEqual([
      { contextGraphId: CONTEXT_GRAPH_ID, authorAddress: AUTHOR },
      { contextGraphId: CONTEXT_GRAPH_ID, authorAddress: AUTHOR },
    ]);
    expect(agent.readRfc64SwmCatalogProjectionSupervisorStatusV1()?.repairs).toHaveLength(1);
  }, 30_000);

  it('coalesces a live mutation burst into one latest-state follow-up pass', async () => {
    const firstInventoryHeadObjectDigest = `0x${'94'.repeat(32)}` as Digest32V1;
    const latestInventoryHeadObjectDigest = `0x${'97'.repeat(32)}` as Digest32V1;
    let markFirstRepairEntered!: () => void;
    let releaseFirstRepair!: () => void;
    const firstRepairEntered = new Promise<void>((resolve) => {
      markFirstRepairEntered = resolve;
    });
    const firstRepairGate = new Promise<void>((resolve) => {
      releaseFirstRepair = resolve;
    });
    let repairSpy!: ReturnType<typeof vi.spyOn>;
    const agent = await startRepairAgentV1({
      name: 'coalesced-live-burst',
      autoPublish: {
        peers: [],
        catalogIssuerDelegationExpiresAt: '1893456000000' as TimestampMsV1,
      },
      beforeStart: (startingAgent) => {
        let call = 0;
        repairSpy = vi.spyOn(startingAgent, 'reconcileRfc64PublicCatalogFromSwmInventoryV1')
          .mockImplementation(async () => {
            call += 1;
            if (call === 1) {
              markFirstRepairEntered();
              await firstRepairGate;
            }
            return {
              status: 'existing' as const,
              appliedHead: {
                catalogScopeDigest: catalogScopeDigestV1(),
                authorAddress: AUTHOR,
                currentCatalogHeadDigest: `0x${'95'.repeat(32)}` as Digest32V1,
                appliedInventoryDigest: `0x${'96'.repeat(32)}` as Digest32V1,
                catalogVersion: String(call),
                inventoryRowCount: String(call),
              },
              successorsApplied: 0,
              targetAssetCount: call,
              inventoryHeadObjectDigest: call === 1
                ? firstInventoryHeadObjectDigest
                : latestInventoryHeadObjectDigest,
            };
          });
      },
    });

    agent.acceptOpenContextGraphPolicyV1({
      networkId: NETWORK_ID,
      contextGraphId: CONTEXT_GRAPH_ID,
      ownerAddress: AUTHOR,
    });
    expect(agent.requestRfc64SwmCatalogProjectionV1({
      contextGraphId: CONTEXT_GRAPH_ID,
      authorAddress: AUTHOR,
    })).toBe(true);
    await firstRepairEntered;
    for (let index = 0; index < 16; index += 1) {
      expect(agent.requestRfc64SwmCatalogProjectionV1({
        contextGraphId: CONTEXT_GRAPH_ID,
        authorAddress: AUTHOR,
      })).toBe(true);
    }
    releaseFirstRepair();
    await agent.whenRfc64SwmCatalogProjectionSupervisorIdleV1();
    expect(repairSpy).toHaveBeenCalledTimes(2);
    expect(agent.readRfc64SwmCatalogProjectionSupervisorStatusV1()).toEqual(
      expect.objectContaining({
        pass: 2,
        repairs: [expect.objectContaining({
          attempts: 2,
          outcome: 'reconciled',
          inventoryHeadObjectDigest: latestInventoryHeadObjectDigest,
          catalogVersion: '2',
          inventoryRowCount: '2',
        })],
      }),
    );
    await agent.closeRfc64SwmCatalogProjectionSupervisorV1();
    expect(agent.requestRfc64SwmCatalogProjectionV1({
      contextGraphId: CONTEXT_GRAPH_ID,
      authorAddress: AUTHOR,
    })).toBe(false);
  }, 30_000);

  it('bounds distinct repair scopes to one background reconciliation', async () => {
    const agent = await startRepairAgentV1({
      name: 'bounded-distinct-repairs',
      autoPublish: {
        peers: [],
        catalogIssuerDelegationExpiresAt: '1893456000000' as TimestampMsV1,
      },
    });
    vi.spyOn(agent as any, 'resolveRfc64CatalogAuthoringLaneV1').mockReturnValue({
      projectionTargetPolicy: 'exact-replacement',
      acceptsFinalizedVmRepair: false,
    } as never);
    let active = 0;
    let maxActive = 0;
    let call = 0;
    let markFirstEntered!: () => void;
    let releaseFirst!: () => void;
    let markNextEntered!: () => void;
    let releaseRepairs!: () => void;
    const firstEntered = new Promise<void>((resolve) => { markFirstEntered = resolve; });
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const nextEntered = new Promise<void>((resolve) => { markNextEntered = resolve; });
    const repairGate = new Promise<void>((resolve) => { releaseRepairs = resolve; });
    const reconcile = vi.spyOn(agent, 'reconcileRfc64PublicCatalogFromSwmInventoryV1')
      .mockImplementation(async () => {
        call += 1;
        if (call === 1) {
          markFirstEntered();
          await firstGate;
          return null;
        }
        active += 1;
        maxActive = Math.max(maxActive, active);
        if (active === 1) markNextEntered();
        await repairGate;
        active -= 1;
        return null;
      });
    const contextGraphIds = Array.from({ length: 6 }, (_, index) => (
      `0x1111111111111111111111111111111111111111/bounded-${index}` as ContextGraphIdV1
    ));
    for (const contextGraphId of contextGraphIds) {
      expect(agent.requestRfc64SwmCatalogProjectionV1({
        contextGraphId,
        authorAddress: AUTHOR,
      })).toBe(true);
    }
    await firstEntered;
    releaseFirst();
    await nextEntered;
    expect(reconcile).toHaveBeenCalledTimes(2);
    expect(maxActive).toBe(1);
    releaseRepairs();
    await agent.whenRfc64SwmCatalogProjectionSupervisorIdleV1();
    expect(reconcile).toHaveBeenCalledTimes(6);
    expect(maxActive).toBe(1);
  }, 30_000);

  it('reads a ten-row inventory no wider than the background store lane admits', async () => {
    // The shipped store capacity: the background lane admits one read at a time.
    const scheduler = new StorePriorityScheduler({
      maxConcurrent: 4, ackReservedSlots: 1, healthReservedSlots: 1,
      normalReservedSlots: 1, backgroundReservedSlots: 1, queueWaitTimeoutMs: 60_000,
    });
    const scheduled = scheduledRepairStoreV1(new OxigraphStore(), scheduler);
    const agent = await startRepairAgentV1({
      name: 'lane-wide-resolve',
      store: scheduled.store,
      autoPublish: {
        peers: [],
        catalogIssuerDelegationExpiresAt: '1893456000000' as TimestampMsV1,
      },
    });
    vi.spyOn(agent, 'getCustodialAgentPrivateKey').mockReturnValue(AUTHOR_WALLET.privateKey);
    agent.acceptOpenContextGraphPolicyV1({
      networkId: NETWORK_ID,
      contextGraphId: CONTEXT_GRAPH_ID,
      ownerAddress: AUTHOR,
    });
    for (let row = 1; row <= 10; row += 1) {
      await seedInventoryAssetV1(agent, `lane-${row}`, BigInt(60 + row));
    }
    await agent.whenRfc64SwmCatalogProjectionSupervisorIdleV1();

    // The supervisor's own call: background priority, no width given here.
    const observed = await scheduled.observe(() => withDefaultStoreWorkPriority('background', () => (
      agent.reconcileRfc64PublicCatalogFromSwmInventoryV1({
        contextGraphId: CONTEXT_GRAPH_ID,
        authorAddress: AUTHOR,
      })
    )));

    expect(observed.result).toMatchObject({ targetAssetCount: 10 });
    expect(observed.queries).toBeGreaterThanOrEqual(10);
    expect(scheduler.snapshot.backgroundInflightLimit).toBe(1);
    // No read of the reconcile waits behind another one of its own.
    expect(observed.mostHeld).toBe(1);
  }, 60_000);

  async function placementFixture(track2 = false) {
    const autoPublish = { peers: [], catalogIssuerDelegationExpiresAt: '1893456000000' as TimestampMsV1 };
    const agent = await startRepairAgentV1({
      name: 'repair-scoped-completion',
      ...(track2 ? {
        activation: {
          deploymentProfile: NATIVE_DEPLOYMENT, autoPublish,
          bootstrap: { acceptedPublicPolicies: [{
            policyEnvelope: unsignedOpenContextGraphPolicyEnvelopeV1(buildOpenOwnerContextGraphPolicyV1({
              networkId: NETWORK_ID, contextGraphId: CONTEXT_GRAPH_ID, ownerAddress: AUTHOR,
            })) as import('../src/dkg-agent-types.js').Rfc64PublicCatalogBootstrapPolicyV1['policyEnvelope'],
            targets: [{ authorAddress: AUTHOR, providers: ['local-provider'] }],
          }] },
        },
        beforeStart(instance) {
          vi.spyOn(instance, 'synchronizeRfc64CatalogRolloutFromProvidersV1').mockResolvedValue(null);
        },
      } : { autoPublish }),
    });
    if (track2) {
      await agent.whenRfc64PublicCatalogBootstrapIdleV1();
      await agent.closeRfc64PublicCatalogBootstrapV1();
      await agent.closeRfc64SwmCatalogProjectionSupervisorV1();
    }
    const privateContextGraphId =
      '0x1111111111111111111111111111111111111111/private-repair' as ContextGraphIdV1;
    const ordinaryContextGraphId =
      '0x1111111111111111111111111111111111111111/blocked-repair' as ContextGraphIdV1;
    vi.spyOn(agent as any, 'resolveRfc64CatalogAuthoringLaneDecisionV1')
      .mockImplementation((contextGraphId: string) => ({ status: 'active', lane: {
        kind: contextGraphId === privateContextGraphId ? 'private' : 'public',
        projectionTargetPolicy: contextGraphId === privateContextGraphId
          ? 'monotonic-union'
          : 'exact-replacement',
        acceptsFinalizedVmRepair: contextGraphId === privateContextGraphId,
        scopeBase: {
          networkId: NETWORK_ID, contextGraphId, governanceChainId: null,
          governanceContractAddress: null, ownershipTransitionDigest: null,
          subGraphName: null, era: '1',
        },
      } } as never));
    const repair = Object.freeze({
      version: 1 as const,
      contextGraphId: privateContextGraphId,
      authorAddress: AUTHOR,
      inventoryScope: Object.freeze({
        networkId: NETWORK_ID,
        contextGraphId: privateContextGraphId,
        governanceChainId: null,
        governanceContractAddress: null,
        ownershipTransitionDigest: null,
        authorAddress: AUTHOR,
        subGraphName: null,
        era: '1' as DecimalU64V1,
      }),
      assertionCoordinate: 'private-repair' as never,
      assertionVersion: '1' as PositiveDecimalU64V1,
      kaUal: `did:dkg:otp:20430/${AUTHOR}/1` as never,
      sealDigest: `0x${'aa'.repeat(32)}` as Digest32V1,
    });
    await (agent as any).rfc64PersistenceV1.finalizedPrivatePlacementRepairs.put(repair);
    return { agent, repair, ordinaryContextGraphId };
  }

  it('keeps private admission closed through standalone Track-2 bootstrap restart', async () => {
    const { agent, repair } = await placementFixture(true);
    const ctx = createOperationContext('system');
    const store = (agent as any).rfc64PersistenceV1.finalizedPrivatePlacementRepairs;
    const accept = vi.spyOn(agent, 'acceptRfc64CatalogAccessSnapshotV1');
    const publish = vi.spyOn(agent as any, 'publishRfc64FinalizedPrivateCatalogPlacementV1')
      .mockResolvedValue({ action: 'private-placement', status: 'applied' });
    agent.startRfc64PublicCatalogBootstrapV1(ctx);
    await agent.whenRfc64PublicCatalogBootstrapIdleV1();
    expect(accept).toHaveBeenCalled();
    const request = agent.requestRfc64FinalizedPrivateCatalogPlacementRepairV1({ repair });
    expect(request.accepted).toBe(false);
    await agent.whenRfc64SwmCatalogProjectionSupervisorIdleV1();
    expect(publish).not.toHaveBeenCalled();
    expect(store.list()).toContainEqual(repair);
    agent.startRfc64SwmCatalogProjectionSupervisorV1(ctx);
    await agent.whenRfc64SwmCatalogProjectionSupervisorIdleV1();
    expect(publish).toHaveBeenCalledOnce();
    expect(store.list()).not.toContainEqual(repair);
  });

  it.each([true, false])('preserves ownership across queue refusal and admitted failure (closed=%s)', async closed => {
    const { agent, repair } = await placementFixture();
    const store = (agent as any).rfc64PersistenceV1.finalizedPrivatePlacementRepairs;
    const history = { kind: 'unknown', consecutiveFailures: 1, sameKindFailures: 1,
      firstFailedAtMs: 1_000, lastFailedAtMs: 2_000, nextAttemptAtMs: 3_000, parked: false };
    store.writeFailures([{ repair, state: history }]);
    const publish = vi.spyOn(agent as any, 'publishRfc64FinalizedPrivateCatalogPlacementV1')
      .mockResolvedValue({ action: 'private-placement', status: 'applied' });
    const queue = rfc64SwmInventoryShadowRuntimeV1(agent);
    if (closed) await queue.closeAndDrain();
    else publish.mockRejectedValueOnce(new InventoryAdmissionClosedV1());
    const observer = { cooldownSkipped: vi.fn(), released: vi.fn() };
    const request = agent.requestRfc64FinalizedPrivateCatalogPlacementRepairV1({ repair }, observer);
    expect(request.accepted).toBe(true);
    await request.whenAttempted;
    await agent.whenRfc64SwmCatalogProjectionSupervisorIdleV1();
    expect(store.list()).toContainEqual(repair);
    expect(observer.released).toHaveBeenCalledOnce();
    if (!closed) {
      expect(observer.released.mock.calls[0]![0].record.failed).toBe(true);
      expect(publish).toHaveBeenCalledOnce();
      expect(store.readFailure(repair)?.consecutiveFailures).toBe(2);
      return;
    }
    expect(observer.released.mock.calls[0]![0]).toBeUndefined();
    const status = () => agent.readRfc64SwmCatalogProjectionSupervisorStatusV1()?.finalizedPrivatePlacement;
    expect(status()).toMatchObject({ pending: 1, waiters: 0 });
    await expect(agent.repairRfc64FinalizedPrivateCatalogPlacementV1(repair)).rejects.toThrow(InventoryAdmissionClosedV1);
    expect(publish).not.toHaveBeenCalled();
    expect(store.readFailure(repair)).toEqual(history);
    await agent.closeRfc64SwmCatalogProjectionSupervisorV1();
    queue.reopen();
    agent.startRfc64SwmCatalogProjectionSupervisorV1(createOperationContext('system'));
    await agent.whenRfc64SwmCatalogProjectionSupervisorIdleV1();
    expect(publish).toHaveBeenCalledOnce();
    expect(store.list()).not.toContainEqual(repair);
    expect(status()).toMatchObject({ pending: 0, waiters: 0 });
  });

  it('commits an admitted same-asset placement before catalog close returns', async () => {
    const f = await startPlacementAgentV1({ name: 'queued-placement-close' });
    const asset = await seedPlacementAssetV1(f.agent, 'queued-close', 89n);
    const queue = rfc64SwmInventoryShadowRuntimeV1(f.agent);
    const gate = Promise.withResolvers<void>();
    let blocking: Promise<unknown> | undefined;
    let key: string;
    const admission = vi.spyOn(queue, 'tryRunExclusive');
    const close = vi.spyOn(queue, 'closeAndDrain');
    f.afterMarkerStored = () => {
      key = rfc64SwmInventoryAssetKeyV1(f.markers()[0]!);
      blocking = queue.runExclusive(key, () => gate.promise);
      admission.mockClear();
    };
    try {
      await observeConfirmedV1(f.agent, asset);
      await vi.waitFor(() => expect(admission).toHaveBeenCalledWith(key, expect.any(Function)));
      expect(admission.mock.results[0]!.value).toEqual({ kind: 'admitted', completion: expect.any(Promise) });
      let drained = false;
      const stopping = f.agent.closeRfc64CatalogRuntimeV1().then(() => {
        drained = true;
        expect(f.completions()).toEqual([{ status: 'applied', action: 'private-placement' }]);
        expect(f.catalogRows()).toBe('1');
        expect(f.markers()).toEqual([]);
      });
      await vi.waitFor(() => expect(close).toHaveBeenCalled());
      expect(drained).toBe(false);
      expect(f.completions()).toEqual([]);
      expect(f.markers()).toHaveLength(1);
      gate.resolve();
      await stopping;
    } finally {
      gate.resolve();
      await blocking;
    }
  });

  it('drains a queued placement and persists its failure before catalog close returns', async () => {
    const { agent, repair } = await placementFixture();
    const store = (agent as any).rfc64PersistenceV1.finalizedPrivatePlacementRepairs;
    const queue = rfc64SwmInventoryShadowRuntimeV1(agent);
    const key = rfc64SwmInventoryAssetKeyV1(repair);
    const gate = Promise.withResolvers<void>();
    const blocking = queue.runExclusive(key, () => gate.promise);
    const admission = vi.spyOn(queue, 'tryRunExclusive');
    const close = vi.spyOn(queue, 'closeAndDrain');
    const publish = vi.spyOn(agent as any, 'publishRfc64FinalizedPrivateCatalogPlacementV1')
      .mockRejectedValue(new Error('queued placement failed'));
    const observer = { released: vi.fn(), cooldownSkipped: vi.fn() };
    const request = agent.requestRfc64FinalizedPrivateCatalogPlacementRepairV1({ repair }, observer);
    let drained = false;
    try {
      await vi.waitFor(() => expect(admission).toHaveBeenCalledWith(key, expect.any(Function)));
      expect(request.accepted).toBe(true);
      expect(admission.mock.results[0]!.value).toEqual({ kind: 'admitted', completion: expect.any(Promise) });
      const stopping = agent.closeRfc64CatalogRuntimeV1().then(() => {
        drained = true;
        expect(store.readFailure(repair)?.consecutiveFailures).toBe(1);
      });
      await vi.waitFor(() => expect(close).toHaveBeenCalled());
      expect(publish).not.toHaveBeenCalled();
      expect(observer.released).not.toHaveBeenCalled();
      expect(drained).toBe(false);
      gate.resolve();
      await stopping;
      await request.whenAttempted;
      expect(publish).toHaveBeenCalledOnce();
      expect(observer.released.mock.calls[0]![0].record.failed).toBe(true);
      expect(store.list()).toContainEqual(repair);
    } finally {
      gate.resolve();
      await blocking;
    }
  });

  it('settles a finalized-private repair without waiting for an unrelated projection', async () => {
    const { agent, repair, ordinaryContextGraphId } = await placementFixture();
    let markOrdinaryEntered!: () => void;
    let releaseOrdinary!: () => void;
    const ordinaryEntered = new Promise<void>((resolve) => { markOrdinaryEntered = resolve; });
    const ordinaryGate = new Promise<void>((resolve) => { releaseOrdinary = resolve; });
    vi.spyOn(agent, 'reconcileRfc64PublicCatalogFromSwmInventoryV1')
      .mockImplementation(async () => {
        markOrdinaryEntered();
        await ordinaryGate;
        return null;
      });
    const completion = Promise.withResolvers<'repaired'>();
    const repairAttempt = vi.spyOn(agent as any, 'repairObservedRfc64FinalizedPrivateCatalogPlacementV1')
      .mockReturnValue({ kind: 'admitted', completion: completion.promise });

    expect(agent.requestRfc64SwmCatalogProjectionV1({
      contextGraphId: ordinaryContextGraphId,
      authorAddress: AUTHOR,
    })).toBe(true);
    await ordinaryEntered;
    try {
      const request = agent.requestRfc64FinalizedPrivateCatalogPlacementRepairV1({ repair });
      expect(request.accepted).toBe(true);
      const settled = vi.fn();
      const waiter = request.whenAttempted.then(settled);
      await vi.waitFor(() => expect(repairAttempt).toHaveBeenCalledWith(repair, expect.anything()));
      expect(settled).not.toHaveBeenCalled();
      completion.resolve('repaired');
      await waiter;
      expect(settled).toHaveBeenCalledOnce();
    } finally {
      completion.resolve('repaired');
      releaseOrdinary();
    }
    await agent.whenRfc64SwmCatalogProjectionSupervisorIdleV1();
  }, 30_000);

  it('retains confirmation-time repair work when the accepted policy era changes', async () => {
    const agent = await startRepairAgentV1({
      name: 'repair-policy-transition',
      autoPublish: {
        peers: [],
        catalogIssuerDelegationExpiresAt: '1893456000000' as TimestampMsV1,
      },
    });
    const privateContextGraphId =
      '0x1111111111111111111111111111111111111111/policy-transition' as ContextGraphIdV1;
    const repair = Object.freeze({
      version: 1 as const,
      contextGraphId: privateContextGraphId,
      authorAddress: AUTHOR,
      inventoryScope: Object.freeze({
        networkId: NETWORK_ID,
        contextGraphId: privateContextGraphId,
        governanceChainId: null,
        governanceContractAddress: null,
        ownershipTransitionDigest: null,
        authorAddress: AUTHOR,
        subGraphName: null,
        era: '1' as DecimalU64V1,
      }),
      assertionCoordinate: 'policy-transition' as never,
      assertionVersion: '1' as PositiveDecimalU64V1,
      kaUal: `did:dkg:otp:20430/${AUTHOR}/2` as never,
      sealDigest: `0x${'bb'.repeat(32)}` as Digest32V1,
    });
    const repairStore = (agent as any).rfc64PersistenceV1
      .finalizedPrivatePlacementRepairs;
    await repairStore.put(repair);
    vi.spyOn(agent as any, 'resolveRfc64CatalogAuthoringLaneDecisionV1').mockReturnValue({ status: 'active', lane: {
      projectionTargetPolicy: 'monotonic-union',
      acceptsFinalizedVmRepair: true,
      scopeBase: Object.freeze({
        networkId: NETWORK_ID,
        contextGraphId: privateContextGraphId,
        governanceChainId: null,
        governanceContractAddress: null,
        ownershipTransitionDigest: null,
        subGraphName: null,
        era: '2',
      }),
    } } as never);

    await expect(agent.repairRfc64FinalizedPrivateCatalogPlacementV1(repair))
      .rejects.toThrow('conflicts with a policy transition');
    expect(repairStore.list()).toEqual([repair]);
  }, 30_000);
});
