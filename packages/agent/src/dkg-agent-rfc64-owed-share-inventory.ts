// SPDX-License-Identifier: Apache-2.0

/**
 * The signed inventory row a synchronous share owes when it is admitted while this node's
 * catalog authority for the graph cannot author (refresh-fenced, or not responsible).
 *
 * Such a share completes without the inventory handoff, so that it does not wait on a lane that
 * only an authority refresh or a responsibility change can open. Before it reports success it
 * leaves a durable marker; the owed-inventory owner writes the row through the same writer and
 * under the same per-asset lock as the handoff once the lane opens, at a later start included.
 * A durable marker selects this owner instead of the detached observer.
 */

import { admitDurableSwmInventoryProjectionV1 } from './internal/durable-swm-inventory-execution.js';
import { computeCanonicalGraphScopedAuthorSealDigestV1, type OperationContext } from '@origintrail-official/dkg-core';
import { readOrdinarySwmObservationIntent, type PreparedSwmObservation } from '@origintrail-official/dkg-publisher';
import { assertShareInventorySigningCapability } from './internal/promote/share-inventory-signing-capability.js';
import { withOwnedRpcRequestContext } from '@origintrail-official/dkg-chain';
import { withDefaultStoreWorkPriority } from '@origintrail-official/dkg-storage';

import { DKGAgentBase } from './dkg-agent-base.js';
import type { DKGAgent } from './dkg-agent.js';
import type { BoundDurableSwmPromotionParamsV1 } from './internal/promote/swm-handoff-types.js';
import {
  Rfc64OwedShareInventoryOwnerV1,
  type OwedShareInventoryDrainOutcomeV1,
} from './internal/owed-share-inventory-owner.js';
import {
  SwmCatalogAuthorityNotReady,
  SwmInventoryWriteFailure,
  type SwmInventoryAttemptOutcome,
} from './internal/swm-inventory-write.js';
import {
  snapshotRfc64OwedShareInventoryV1,
  type Rfc64OwedShareInventoryV1,
} from './rfc64/owed-share-inventory-store-v1.js';
import { rfc64SwmInventoryShadowRuntimeV1 } from './rfc64/swm-inventory-shadow-runtime-v1.js';
import { DEFAULT_PROJECTION_RETRY_INTERVAL_MS_V1 } from './dkg-agent-rfc64-swm-catalog-projection-supervisor.js';

import { rfc64SwmInventorySettlementCanConvergeV1 } from './rfc64/swm-inventory-settlement-outlook-v1.js';

const ownersV1 = new WeakMap<DKGAgent, Rfc64OwedShareInventoryOwnerV1>();

type InventoryDrainAttempt = Exclude<SwmInventoryAttemptOutcome, { status: 'uncommitted' | 'superseded' }>
  | { status: 'waiting' | 'superseded' };

export class Rfc64OwedShareInventoryMethods extends DKGAgentBase {
  /** This agent's owner of owed rows, run by the catalog runtime with its other workloads at the projection's retry interval. */
  createRfc64OwedShareInventoryOwnerV1(
    this: DKGAgent, resolvePartition: () => Readonly<{ retryIntervalMs?: number }> | undefined,
  ): Rfc64OwedShareInventoryOwnerV1 {
    const owner = new Rfc64OwedShareInventoryOwnerV1({
      list: () => this.rfc64PersistenceV1?.owedShareInventories.list() ?? [],
      unreadableAtOpen: () => this.rfc64PersistenceV1?.owedShareInventories.unreadableAtOpen ?? 0,
      drain: (marker, ctx) => this.drainRfc64OwedShareInventoryV1(marker, ctx),
      requestGraphSettlement: contextGraphId => {
        if (rfc64SwmInventorySettlementCanConvergeV1(this.rfc64CatalogAuthorityRefreshFailureReasonV1(contextGraphId))) {
          this.scheduleRfc64CatalogResponsibilityReconciliationV1(contextGraphId, { coalesceExisting: true });
        }
      },
      remove: async (marker) => { await this.rfc64PersistenceV1?.owedShareInventories.delete(marker); },
      retryIntervalMs: () => resolvePartition()?.retryIntervalMs ?? DEFAULT_PROJECTION_RETRY_INTERVAL_MS_V1,
      warn: (ctx, line) => this.log.warn(ctx, line),
    });
    ownersV1.set(this, owner);
    return owner;
  }

  /** Try every owed row now, e.g. once a graph's catalog authority is accepted. */
  requestRfc64OwedShareInventoryDrainV1(this: DKGAgent): void {
    ownersV1.get(this)?.request();
  }

  /**
   * Keep the row a committed share admitted without the inventory handoff still owes. Durable
   * when it resolves; a graph without a catalog obligation, or without RFC-64 persistence, owes
   * nothing here.
   */
  async recordRfc64OwedShareInventoryV1(this: DKGAgent, params: BoundDurableSwmPromotionParamsV1): Promise<boolean> {
    const store = this.rfc64PersistenceV1?.owedShareInventories;
    if (store === undefined) return false;
    let owed: boolean;
    // An authority that is not ready yet cannot rule the obligation out.
    try { owed = this.requiresRfc64ShareInventoryV1(params.contextGraphId, params.subGraphName ?? undefined); }
    catch (cause) { if (!(cause instanceof SwmCatalogAuthorityNotReady)) throw cause; owed = true; }
    if (!owed) return false;
    let marker: Readonly<Rfc64OwedShareInventoryV1>;
    try {
      marker = snapshotRfc64OwedShareInventoryV1({
        version: 1,
        contextGraphId: params.contextGraphId,
        subGraphName: (params.subGraphName ?? null),
        authorAddress: params.lifecycleAgentAddress.toLowerCase(),
        assertionCoordinate: params.assertionCoordinate,
        sealDigest: params.recoveryBinding.sealDigest,
        shareOperationId: params.recoveryBinding.intent.operationId,
      });
    } catch (cause) {
      // The catalog writer refuses the same identifiers, so no row could ever be written.
      this.log.warn(params.ctx, `Share ${params.recoveryBinding.intent.operationId} owes no catalog inventory row: `
        + (cause instanceof Error ? cause.message : String(cause)));
      return false;
    }
    await store.put(marker);
    this.requestRfc64OwedShareInventoryDrainV1();
    return true;
  }

  /** Persist ordinary local observation ownership before any external confirmation or SWM commit. */
  async retainPreparedSwmObservationV1(this: DKGAgent, prepared: PreparedSwmObservation): Promise<'durable' | undefined> {
    if (!this.config.dataDir) return;
    let required: boolean;
    try { required = this.requiresRfc64ShareInventoryV1(prepared.contextGraphId, prepared.subGraphName); }
    catch (cause) { if (!(cause instanceof SwmCatalogAuthorityNotReady)) throw cause; required = true; }
    if (!required) return;
    const store = this.rfc64PersistenceV1?.owedShareInventories;
    if (!store) throw new Error('Start the node before sharing: durable inventory ownership is unavailable');
    if (prepared.agentAddress.toLowerCase() !== prepared.seal.authorAddress.toLowerCase()) {
      throw new Error('Local share lifecycle identity differs from its inventory author');
    }
    await assertShareInventorySigningCapability(this, prepared.agentAddress);
    await store.put(snapshotRfc64OwedShareInventoryV1({
      version: 2, contextGraphId: prepared.contextGraphId, subGraphName: prepared.subGraphName ?? null,
      authorAddress: prepared.agentAddress.toLowerCase(), assertionCoordinate: prepared.assertionName,
      sealDigest: computeCanonicalGraphScopedAuthorSealDigestV1(prepared.seal), shareOperationId: prepared.shareOperationId,
    }));
    this.requestRfc64OwedShareInventoryDrainV1();
    return 'durable';
  }

  /** One attempt at an owed row, under the asset's inventory write lock. */
  async drainRfc64OwedShareInventoryV1(
    this: DKGAgent, marker: Readonly<Rfc64OwedShareInventoryV1>, ctx: OperationContext,
  ): Promise<OwedShareInventoryDrainOutcomeV1> {
    const runtime = rfc64SwmInventoryShadowRuntimeV1(this);
    const signal = runtime.shutdownSignal;
    if (signal.aborted) return 'waiting';
    const asset = { contextGraphId: marker.contextGraphId, subGraphName: marker.subGraphName,
      authorAddress: marker.authorAddress, assertionCoordinate: marker.assertionCoordinate };
    const params = { ...asset, lifecycleAgentAddress: marker.authorAddress, shareOperationId: marker.shareOperationId,
      sealDigest: marker.sealDigest, ctx };
    return withDefaultStoreWorkPriority('background', () => withOwnedRpcRequestContext({
      requestClass: 'background', signal,
    }, async (): Promise<OwedShareInventoryDrainOutcomeV1> => {
      let result: InventoryDrainAttempt;
      try {
        result = await runtime.runInventoryWriteExclusive(asset, async (): Promise<InventoryDrainAttempt> => {
          const result = await this.tryCommitRfc64SwmAuthorInventoryV1(params);
          // Exact committed workspace evidence wins over a newer draft's lifecycle.
          // A write-ahead obligation with no head yet remains pending only while
          // its immutable promote intent and seal still own the lifecycle.
          if (result.status === 'uncommitted' && marker.version === 2) {
            if (await readOrdinarySwmObservationIntent(this.store, marker) === 'pending') return { status: 'waiting' };
            // The publisher may have committed and reopened WM between our head
            // and intent reads. Recheck the committed head before retiring work.
            const current = await this.tryCommitRfc64SwmAuthorInventoryV1(params);
            return current.status === 'uncommitted' ? { status: 'superseded' } : current;
          }
          return result.status === 'uncommitted' ? { status: 'superseded' } : result;
        });
      } catch (error) {
        const cause = error instanceof SwmInventoryWriteFailure ? error.cause : error;
        if (cause instanceof SwmCatalogAuthorityNotReady) return 'lane-closed';
        throw error;
      }
      if (result.status === 'waiting' || result.status === 'superseded') return result.status;
      if (result.status === 'dormant') {
        if (result.dormantReason === 'inactive-lane') return 'lane-closed';
        return result.dormantReason === 'authority-transition' ? 'waiting' : result.dormantReason;
      }
      // Retain the durable obligation if authority turnover prevents projection admission.
      return admitDurableSwmInventoryProjectionV1(this, params) ? 'written' : 'waiting';
    }));
  }
}
