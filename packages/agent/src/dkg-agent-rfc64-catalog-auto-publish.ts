import type { ObserveRfc64ConfirmedVmParamsV1 } from './internal/confirmed-publication-types.js';
export type { ObserveRfc64ConfirmedVmParamsV1 } from './internal/confirmed-publication-types.js';
import { rfc64CatalogLaneAcceptsWorkspaceHeadV1 } from './internal/catalog-workspace-policy.js';
import type { AfterDurableSwmPromotionParamsV1, ObserveRfc64DurableSwmPromotionParamsV1, TransferRfc64ConfirmedVmParamsV1, ConfirmedInventoryRemovalOutcomeV1 } from './internal/promote/swm-handoff-types.js';
export type { AfterDurableSwmPromotionParamsV1, ObserveRfc64DurableSwmPromotionParamsV1, TransferRfc64ConfirmedVmParamsV1, ConfirmedInventoryRemovalOutcomeV1, BoundDurableSwmPromotionParamsV1 } from './internal/promote/swm-handoff-types.js';
import { repairConfirmedPlacement } from './internal/confirmed-placement-repair.js';
import { requireInventoryRemovalLane, type SwmInventoryAttemptOutcome, SwmInventoryWriteFailure, type SwmInventoryWriteOutcome } from './internal/swm-inventory-write.js';
import { finishDurableShare } from './internal/promote/durable-share-inventory.js';
// SPDX-License-Identifier: Apache-2.0

/**
 * Selected-CG RFC-64 SWM inventory and public-catalog authoring support.
 * Finalized VM remains inventoried by the chain. Public/owner-signed lanes
 * retract confirmed SWM-only rows; finalized private lanes publish the
 * authenticated recovery placement only after confirmation.
 */

import {
  assertAssertionCoordinateV1,
  assertContextGraphIdV1,
  assertSwmAuthorInventoryShareOperationIdV1,
  canonicalGraphScopedAuthorSealFromAssertionSealV1,
  computeCanonicalGraphScopedAuthorSealDigestV1,
  computeAuthorCatalogScopeDigestV1,
  computeKaProjectionDigestV1,
  computeSwmAuthorInventoryScopeDigestV1,
  contextGraphMetaUri,
  createOperationContext,
  encodeCanonicalCgSharedPublicRootProjectionV1,
  assertSafeIri,
  parseCanonicalDecimalU64,
  parseDeterministicKnowledgeAssetUal,
  type AssertionCoordinateV1,
  type AssertionSeal,
  type AuthorCatalogScopeV1,
  type ContextGraphIdV1,
  type CountV1,
  type Digest32V1,
  type EvmAddressV1,
  type SubGraphNameV1,
  type SwmAuthorInventoryRowV1,
  type SwmAuthorInventoryScopeV1,
  type LocalSwmInventorySnapshot,
  type TimestampMsV1,
} from '@origintrail-official/dkg-core';
import { GraphManager, isStoreOperationNotStarted, isStoreSchedulerBusyError, type Quad } from '@origintrail-official/dkg-storage';
import {
  verifyControlEnvelopeIssuerSignatureV1,
} from '@origintrail-official/dkg-chain';
import {
  readConfirmedGraphKnowledgeAssetMetadataEnvelope,
  resolveKnowledgeAssetOperationPublicQuads,
  resolvePublishedKnowledgeAssetWorkspaceHead,
  workspaceHeadIncludesShareOperationId,
} from '@origintrail-official/dkg-publisher';
import { observeConfirmedCatalogObligationV1, selectConfirmedCatalogObligationForAgentV1 } from './internal/confirmed-catalog-obligation.js';
import { captureConfirmedCatalogRecoveryFenceV1, recoverRetainedCatalogObligationV1 } from './internal/confirmed-catalog-obligation-recovery.js';
import { observeDurableSwmPromotionV1 } from './internal/durable-swm-promotion-observer.js';
import { DKGAgentBase } from './dkg-agent-base.js';
import type { DKGAgent } from './dkg-agent.js';
import type {
  Rfc64CatalogSuccessorAssetInputV1,
} from './dkg-agent-rfc64-catalog.js';
import {
  InventoryV1CandidateError,
  type AppliedCatalogHeadSnapshotV1,
} from './rfc64/inventory-v1/index.js';
import {
  maintainRfc64SwmAuthorInventoryV1,
  mergeRfc64SwmAuthorInventoryRowsV1,
  removeRfc64SwmAuthorInventoryRowV1,
  type Rfc64ConfirmedSwmAuthorInventoryRowIdentityV1,
} from './rfc64/swm-author-inventory-producer-v1.js';
import {
  rfc64SwmInventoryAssetKeyV1,
  rfc64SwmInventoryShadowRuntimeV1,
  type Rfc64SwmAuthorInventoryShadowMutationResultV1,
  type Rfc64SwmAuthorInventoryShadowStatusV1,
} from './rfc64/swm-inventory-shadow-runtime-v1.js';
import { resolveDurableGraphScopedAuthorSealCandidateV1 } from
  './durable-author-seal-resolver-v1.js';
import { throwIfRfc64AbortedV1 as throwIfAbortedV1 } from './rfc64/abort-v1.js';
import {
  type Rfc64FinalizedPrivatePlacementRepairV1,
} from './rfc64/finalized-private-placement-repair-store-v1.js';
import { loadExactAppliedCatalogRowsV1 } from
  './rfc64/applied-catalog-authority-transition-v1.js';
import type { CatalogPlacementAttemptV1 } from './internal/catalog-placement-timing.js';
import { transferSelectedConfirmedVmCatalogV1, type ConfirmedVmOwnershipOutcome } from './internal/confirmed-vm-catalog-observer.js';

export type {
  Rfc64SwmAuthorInventoryShadowMutationResultV1,
  Rfc64SwmAuthorInventoryShadowStatusV1,
} from './rfc64/swm-inventory-shadow-runtime-v1.js';

const RFC64_OWNER_INVENTORY_PROMOTION_MAX_SOURCE_PASSES_V1 = 4;

export interface PromoteRfc64OwnerInventoryAuthorityResultV1 {
  readonly authors: number;
  readonly rows: number;
}

type PreparedRfc64SwmAuthorInventoryRowV1 = Readonly<{
  status: 'live';
  laneKind: 'public' | 'private';
  scope: SwmAuthorInventoryScopeV1;
  row: SwmAuthorInventoryRowV1;
  issuedAt: TimestampMsV1;
}> | Readonly<{
  status: 'stale';
  reason: 'vm-confirmed' | 'missing-seal' | 'workspace-mismatch' | 'policy-mismatch';
}>;

function rfc64PromotionInventoryRowIdentityV1(row: SwmAuthorInventoryRowV1): string {
  const parsed = parseDeterministicKnowledgeAssetUal(row.kaUal);
  const packedKaId = (BigInt(parsed.agentAddress) << 96n) | BigInt(parsed.kaNumber);
  return [
    packedKaId.toString(),
    row.assertionCoordinate,
    row.assertionVersion,
    row.projectionDigest,
    row.sealDigest,
  ].join('\n');
}


class Rfc64SwmInventoryAuthorityTransitionV1 extends Error {
  constructor() {
    super('RFC-64 SWM inventory authority changed before commit');
  }
}


// Compatibility exports for consumers of the historically public dist/*
// subpath. The implementation moved to the projection owner, but the named
// types remain available from their original module path.
export type {
  ReconcileRfc64PublicCatalogFromSwmInventoryParamsV1,
  ReconcileRfc64PublicCatalogFromSwmInventoryResultV1,
} from './dkg-agent-rfc64-swm-catalog-projection.js';

/** Explicit catalog-authoring input; ordinary VM confirmation never calls it. */
export interface RecordRfc64PublicCatalogAssetParamsV1 {
  readonly contextGraphId: ContextGraphIdV1;
  readonly subGraphName?: SubGraphNameV1 | null;
  readonly assertionCoordinate: AssertionCoordinateV1;
  readonly publicQuads: readonly Quad[];
  readonly seal: AssertionSeal;
}

/** @deprecated Use RecordRfc64PublicCatalogAssetParamsV1. */
export type RecordConfirmedRfc64PublicCatalogAssetParamsV1 =
  RecordRfc64PublicCatalogAssetParamsV1;

function shadowResult(
  status: Rfc64SwmAuthorInventoryShadowMutationResultV1['status'],
  action: Rfc64SwmAuthorInventoryShadowMutationResultV1['action'],
  attempts: number,
  headObjectDigest: string | null,
  error: string | null,
  dormantReason?: Rfc64SwmAuthorInventoryShadowMutationResultV1['dormantReason'],
): Rfc64SwmAuthorInventoryShadowMutationResultV1 {
  return Object.freeze({
    status,
    action,
    attempts,
    headObjectDigest,
    error,
    ...(dormantReason === undefined ? {} : { dormantReason }),
  });
}

function rfc64InventoryFailureDetailV1(cause: unknown): string {
  const messages: string[] = [];
  let current: unknown = cause;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    messages.push(current.message);
    current = current.cause;
  }
  return messages.join(' <- ');
}

export interface RecordRfc64SwmAuthorInventoryShadowParamsV1 {
  readonly contextGraphId: string;
  readonly subGraphName?: string | null;
  readonly assertionCoordinate: string;
  /** Lifecycle identity whose assertion URI owns the durable seal. */
  readonly lifecycleAgentAddress: string;
  readonly shareOperationId: string;
  readonly sealDigest?: string;
}

export interface RemoveRfc64SwmAuthorInventoryShadowParamsV1 {
  readonly contextGraphId: string;
  readonly subGraphName?: string | null;
  readonly seal: AssertionSeal;
}

export class Rfc64CatalogAutoPublishMethods extends DKGAgentBase {
  /**
   * Rebind still-live public SWM inventory from the owner-signed generation
   * into the accepted finalized-chain generation.
   *
   * Registration changes the inventory scope digest. The old signed snapshot
   * therefore remains durable but is invisible to the ordinary projection
   * lookup for the new authority. Re-observe every row through the normal
   * workspace/seal/VM-confirmation boundary instead of copying signed state.
   * A stale source row fails the whole source snapshot closed: selectively
   * dropping it would publish a smaller exact catalog before cross-generation
   * cleanup has durably established that omission. The old generation remains
   * the durable retry marker until the complete new projection commits, then
   * an exact-head CAS retires it.
   */
  async promoteRfc64OwnerSignedSwmInventoriesV1(
    this: DKGAgent,
    contextGraphId: string,
    signal?: AbortSignal,
  ): Promise<Readonly<PromoteRfc64OwnerInventoryAuthorityResultV1>> {
    assertContextGraphIdV1(contextGraphId, 'SWM inventory promotion contextGraphId');
    throwIfAbortedV1(signal);
    const lane = this.resolveRfc64CatalogAuthoringLaneV1(contextGraphId, null);
    if (
      lane === null
      || lane.kind !== 'public'
      || lane.policySourceKind !== 'finalized-chain'
    ) return Object.freeze({ authors: 0, rows: 0 });

    const persistence = this.rfc64PersistenceV1;
    if (persistence === undefined) throw new Error('RFC-64 persistence is unavailable');
    const authors = [...new Set([
      ...this.localAgents.keys(),
      ...(this.defaultAgentAddress === undefined ? [] : [this.defaultAgentAddress]),
    ].map((address) => address.toLowerCase()))]
      .filter((address): address is EvmAddressV1 => /^0x[0-9a-f]{40}$/u.test(address))
      .sort();

    let promotedAuthors = 0;
    let promotedRows = 0;
    for (const authorAddress of authors) {
      throwIfAbortedV1(signal);
      const ownerScope = Object.freeze({
        networkId: lane.networkId,
        contextGraphId: contextGraphId as ContextGraphIdV1,
        governanceChainId: null,
        governanceContractAddress: null,
        ownershipTransitionDigest: null,
        subGraphName: null,
        authorAddress,
        era: '0',
      }) as SwmAuthorInventoryScopeV1;
      const ownerScopeDigest = computeSwmAuthorInventoryScopeDigestV1(ownerScope);
      const ownerScopeKey = `${ownerScopeDigest}\n${authorAddress}`;
      const readOwnerSnapshot = () => rfc64SwmInventoryShadowRuntimeV1(this)
        .runScopeExclusive(
          ownerScopeKey,
          () => Promise.resolve(
            persistence.swmAuthorInventory.readSwmAuthorInventorySnapshotV1(
              ownerScopeDigest,
              authorAddress,
            ),
          ),
          signal,
        );
      let promoted = false;
      for (
        let pass = 0;
        pass < RFC64_OWNER_INVENTORY_PROMOTION_MAX_SOURCE_PASSES_V1;
        pass += 1
      ) {
        throwIfAbortedV1(signal);
        const source = await readOwnerSnapshot();
        if (source === null) {
          promoted = true;
          break;
        }
        const current = await readOwnerSnapshot();
        if (current?.head.objectDigest !== source.head.objectDigest) continue;

        // The owner inventory starts at v0 with one row. Every later upsert or
        // removal advances the version once while adding at most one row, so
        // version + 1 === row count proves the entire durable source lineage
        // is additions-only. Without this proof, even a missing/reset applied
        // catalog could have announced an earlier row that is absent now.
        if (
          BigInt(source.head.payload.version) + 1n
            !== BigInt(source.head.payload.totalRows)
        ) {
          throw new Error(
            'RFC-64 owner inventory promotion requires an additions-only source lineage',
          );
        }

        // An owner catalog can momentarily lag its inventory because inventory
        // commits before detached catalog projection. It can also have remote
        // receivers on any earlier announced head. Only an additions-only
        // lineage proves every earlier receiver row is a subset of this exact
        // source snapshot; a removal/replacement increments catalogVersion
        // without increasing inventoryRowCount and therefore fails closed.
        const ownerCatalogScope = Object.freeze({
          ...ownerScope,
          bucketCount: '1',
        }) as AuthorCatalogScopeV1;
        const ownerApplied = persistence.inventory.readAppliedCatalogHeadV1(
          computeAuthorCatalogScopeDigestV1(ownerCatalogScope),
          authorAddress,
        );
        if (ownerApplied !== null) {
          if (BigInt(ownerApplied.catalogVersion) !== BigInt(ownerApplied.inventoryRowCount)) {
            throw new Error(
              'RFC-64 owner inventory promotion requires an additions-only applied catalog lineage',
            );
          }
          const storedOwnerHead = await persistence.controlObjects.getVerifiedObjectByDigest({
            objectDigest: ownerApplied.currentCatalogHeadDigest,
            verifyIssuerSignature: verifyControlEnvelopeIssuerSignatureV1,
          });
          if (storedOwnerHead === null) {
            throw new Error('RFC-64 owner inventory applied catalog head is not staged');
          }
          const appliedRows = await loadExactAppliedCatalogRowsV1(
            persistence.controlObjects,
            storedOwnerHead,
            ownerCatalogScope,
            verifyControlEnvelopeIssuerSignatureV1,
          );
          const sourceIdentities = source.rows
            .map(rfc64PromotionInventoryRowIdentityV1)
            .sort();
          const appliedIdentities = appliedRows.map((row) => [
            row.kaId,
            row.assertionCoordinate,
            row.assertionVersion,
            row.projectionDigest,
            row.sealDigest,
          ].join('\n')).sort();
          if (
            sourceIdentities.length !== appliedIdentities.length
            || sourceIdentities.some((identity, index) => identity !== appliedIdentities[index])
          ) {
            throw new Error(
              'RFC-64 owner inventory differs from its exact applied catalog row set',
            );
          }
        }
        const targetScope = Object.freeze({
          ...lane.scopeBase,
          authorAddress,
        }) as SwmAuthorInventoryScopeV1;
        const targetScopeDigest = computeSwmAuthorInventoryScopeDigestV1(targetScope);
        const targetScopeKey = `${targetScopeDigest}\n${authorAddress}`;
        const signer = this.createRfc64CatalogAuthorSignerV1(authorAddress, signal);
        let newlyMergedRows = 0;
        await rfc64SwmInventoryShadowRuntimeV1(this).runScopeExclusive(
          targetScopeKey,
          async () => {
            const currentLane = this.resolveRfc64CatalogAuthoringLaneV1(contextGraphId, null);
            const currentScope = currentLane === null
              ? null
              : Object.freeze({
                ...currentLane.scopeBase,
                authorAddress,
              }) as SwmAuthorInventoryScopeV1;
            if (
              currentLane === null
              || currentLane.kind !== 'public'
              || currentLane.policySourceKind !== 'finalized-chain'
              || currentScope === null
              || computeSwmAuthorInventoryScopeDigestV1(currentScope) !== targetScopeDigest
            ) throw new Error('RFC-64 catalog authority changed during inventory promotion');

            // Revalidate under the target-generation lock. A VM confirmation
            // or target write/removal that wins this lock must not be undone by
            // a source candidate prepared under the prior generation.
            const graphManager = new GraphManager(this.store);
            const liveRows = new Map<string, SwmAuthorInventoryRowV1>();
            const staleRows: Array<Readonly<{
              assertionCoordinate: AssertionCoordinateV1;
              reason: Extract<
                PreparedRfc64SwmAuthorInventoryRowV1,
                { status: 'stale' }
              >['reason'];
            }>> = [];
            let issuedAt = '0' as TimestampMsV1;
            for (const row of source.rows) {
              throwIfAbortedV1(signal);
              const prepared = await this.prepareRfc64SwmAuthorInventoryRowV1(
                {
                  contextGraphId,
                  subGraphName: null,
                  assertionCoordinate: row.assertionCoordinate,
                  lifecycleAgentAddress: authorAddress,
                  shareOperationId: row.shareOperationId,
                },
                { graphManager },
              );
              if (prepared.status === 'stale') {
                staleRows.push(Object.freeze({
                  assertionCoordinate: row.assertionCoordinate,
                  reason: prepared.reason,
                }));
                continue;
              }
              if (computeSwmAuthorInventoryScopeDigestV1(prepared.scope) !== targetScopeDigest) {
                throw new Error('RFC-64 owner inventory promotion changed target scope');
              }
              liveRows.set(prepared.row.kaUal, prepared.row);
              if (BigInt(prepared.issuedAt) > BigInt(issuedAt)) issuedAt = prepared.issuedAt;
            }
            if (staleRows.length > 0) {
              const first = staleRows[0]!;
              throw new Error(
                `RFC-64 owner inventory promotion found ${staleRows.length} stale source row(s); `
                + `first=${first.assertionCoordinate}:${first.reason}`,
              );
            }

            // The finalized generation is authoritative for any duplicate
            // UAL. Keeping its row prevents a delayed source migration from
            // overwriting a newer target update. A target removal is protected
            // by the same lock and the liveness revalidation above.
            const target = persistence.swmAuthorInventory.readSwmAuthorInventorySnapshotV1(
              targetScopeDigest,
              authorAddress,
            );
            for (const targetRow of target?.rows ?? []) liveRows.delete(targetRow.kaUal);
            newlyMergedRows = liveRows.size;
            if (liveRows.size === 0) return;
            await mergeRfc64SwmAuthorInventoryRowsV1(
              persistence.swmAuthorInventory,
              {
                scope: currentScope,
                rows: Object.freeze([...liveRows.values()]),
                issuedAt,
                signer: Object.freeze({
                  issuer: signer.address as EvmAddressV1,
                  signDigest: signer.signMessage,
                }),
              },
            );
          },
          signal,
        );
        // Build and announce the finalized-generation head before retiring
        // the source marker or requesting peer replay.
        await this.reconcileRfc64PublicCatalogFromSwmInventoryV1({
          contextGraphId: contextGraphId as ContextGraphIdV1,
          authorAddress,
          signal,
        });

        try {
          await rfc64SwmInventoryShadowRuntimeV1(this).runScopeExclusive(
            ownerScopeKey,
            () => {
              const currentLane = this.resolveRfc64CatalogAuthoringLaneV1(contextGraphId, null);
              if (
                currentLane === null
                || currentLane.kind !== 'public'
                || currentLane.policySourceKind !== 'finalized-chain'
                || computeSwmAuthorInventoryScopeDigestV1(Object.freeze({
                  ...currentLane.scopeBase,
                  authorAddress,
                }) as SwmAuthorInventoryScopeV1)
                  !== computeSwmAuthorInventoryScopeDigestV1(Object.freeze({
                    ...lane.scopeBase,
                    authorAddress,
                  }) as SwmAuthorInventoryScopeV1)
              ) throw new Error('RFC-64 catalog authority changed during inventory promotion');
              persistence.swmAuthorInventory.deleteSwmAuthorInventoryV1({
                inventoryScopeDigest: ownerScopeDigest,
                authorAddress,
                expectedCurrentHeadDigest: source.head.objectDigest as Digest32V1,
              });
              return Promise.resolve();
            },
            signal,
          );
        } catch (cause) {
          if (
            cause instanceof InventoryV1CandidateError
            && cause.code === 'swm-inventory-cas-conflict'
          ) continue;
          throw cause;
        }
        promotedAuthors += 1;
        promotedRows += newlyMergedRows;
        promoted = true;
        break;
      }
      if (!promoted) {
        throw new Error(
          `RFC-64 owner inventory changed during ${
            RFC64_OWNER_INVENTORY_PROMOTION_MAX_SOURCE_PASSES_V1
          } promotion pass(es)`,
        );
      }
    }
    return Object.freeze({ authors: promotedAuthors, rows: promotedRows });
  }

  /**
   * Durable finalization fence for observers that outlive the bounded
   * process-local tombstone cache (or the process itself).
   */
  private async hasRfc64DurableVmConfirmationV1(
    this: DKGAgent,
    contextGraphId: string,
    subGraphName: string | null,
    kaUal: string,
    candidateAssertionVersion: string,
  ): Promise<boolean> {
    const confirmed = await readConfirmedGraphKnowledgeAssetMetadataEnvelope(this.store, {
      contextGraphId,
      ual: kaUal,
    });
    const safeUal = assertSafeIri(kaUal);
    const labelMetaGraph = assertSafeIri(contextGraphMetaUri(contextGraphId));
    const partitionMetaGraph = assertSafeIri(contextGraphMetaUri(
      contextGraphId,
      subGraphName ?? undefined,
    ));
    if (
      confirmed.state === 'confirmed'
      && (confirmed.envelope.subGraphName ?? null) === subGraphName
    ) {
      try {
        const durableVersion = parseCanonicalDecimalU64(
          confirmed.envelope.assertionVersion,
          'durable VM assertionVersion',
        );
        const candidateVersion = parseCanonicalDecimalU64(
          candidateAssertionVersion,
          'candidate SWM assertionVersion',
        );
        if (durableVersion >= candidateVersion) return true;
        // The strict root-label envelope definitively proves this exact
        // partition has only an older confirmation. Do not let its own status
        // marker collapse the comparison back to UAL-only semantics.
        if (partitionMetaGraph === labelMetaGraph) return false;
      } catch {
        // Fall through to the conservative legacy marker fence below.
      }
    }

    // Older/subgraph writers may have persisted only the confirmation status.
    // Preserve that conservative restart fence: uncertainty suppresses replay
    // rather than resurrecting a possibly finalized public placement. When a
    // strict older root-label version was proven above, only a distinct
    // partition marker remains ambiguous.
    const status = '<http://dkg.io/ontology/status> "confirmed"';
    const partitionPattern = `GRAPH <${partitionMetaGraph}> { <${safeUal}> ${status} }`;
    const strictOlderVersion = confirmed.state === 'confirmed'
      && (confirmed.envelope.subGraphName ?? null) === subGraphName
      && (() => {
        try {
          return parseCanonicalDecimalU64(confirmed.envelope.assertionVersion)
            < parseCanonicalDecimalU64(candidateAssertionVersion);
        } catch {
          return false;
        }
      })();
    const ask = partitionMetaGraph === labelMetaGraph || strictOlderVersion
      ? `ASK { ${partitionPattern} }`
      : `ASK { { ${partitionPattern} } UNION { GRAPH <${labelMetaGraph}> { <${safeUal}> ${status} } } }`;
    const result = await this.store.query(ask, {
      source: 'agent.rfc64.swmInventory.durableVmConfirmation',
    });
    if (result.type !== 'boolean') {
      throw new Error('RFC-64 durable VM confirmation ASK did not return a boolean');
    }
    return result.value === true;
  }

  /**
   * One post-commit hook shared by every durable WM to SWM promotion path.
   * The pointer stamp is classified by the canonical durable-finalization
   * boundary: a storage failure proven never to have started keeps its raw type
   * (the queue retries it directly), anything else becomes a post-commit
   * failure, and a replay of the same committed operation repairs both. The
   * Bound synchronous jobs await the authorized inventory CAS under the asset
   * write lock before completion. Other callers retain the detached RFC-64
   * shadow observer, scheduled even when the pointer stamp fails.
   */
  async afterDurableSwmPromotionV1(
    this: DKGAgent,
    params: AfterDurableSwmPromotionParamsV1,
  ): Promise<void> {
    await finishDurableShare(this, params, () => this._stampSwmPointer(
      params.contextGraphId, params.assertionCoordinate, params.lifecycleAgentAddress,
      params.subGraphName ?? undefined,
    ), (observation) => this.scheduleRfc64SwmInventoryObserverV1(observation));
  }

  /**
   * Background observer body; failures are contained and logged. A durable
   * inventory mutation for a selected CG requests its scope-owned signed
   * catalog target. Public lanes reconcile an exact SWM set; finalized private
   * lanes monotonically merge the same tier-neutral rows so VM placement does
   * not remove authored content. Retrying an already-present row also
   * re-requests a catalog reconciliation that may have failed after the prior
   * inventory commit, without making the detached observer own projection
   * lifetime.
   */
  async observeRfc64DurableSwmPromotionV1(
    this: DKGAgent,
    params: ObserveRfc64DurableSwmPromotionParamsV1,
  ): Promise<void> {
    await observeDurableSwmPromotionV1(this, params, (message) => this.log.warn(params.ctx, message));
  }

  /** Await a point-in-time observer snapshot for tests and controlled drains. */
  async awaitInFlightRfc64SwmInventoryObserversV1(this: DKGAgent): Promise<void> {
    await rfc64SwmInventoryShadowRuntimeV1(this).drain();
    await this.whenRfc64SwmCatalogProjectionSupervisorIdleV1();
  }

  /** Reopen the fully drained observer owner for same-instance restart. */
  openRfc64SwmInventoryObserversV1(this: DKGAgent): void {
    rfc64SwmInventoryShadowRuntimeV1(this).reopen();
  }

  /** Fence detached inventory observers before projection and persistence close. */
  async closeRfc64SwmInventoryObserversV1(this: DKGAgent): Promise<void> {
    await rfc64SwmInventoryShadowRuntimeV1(this).closeAndDrain();
  }

  inFlightRfc64SwmInventoryObserverCountV1(this: DKGAgent): number {
    return rfc64SwmInventoryShadowRuntimeV1(this).inFlightCount;
  }

  private scheduleRfc64SwmInventoryObserverV1(
    this: DKGAgent,
    params: ObserveRfc64DurableSwmPromotionParamsV1,
  ): void {
    rfc64SwmInventoryShadowRuntimeV1(this).scheduleInventoryObservation({
      contextGraphId: params.contextGraphId,
      subGraphName: params.subGraphName,
      authorAddress: params.lifecycleAgentAddress,
      assertionCoordinate: params.assertionCoordinate,
    }, params.shareOperationId, () => observeDurableSwmPromotionV1(this, params, (message) => this.log.warn(params.ctx, message)), (reason) => {
      this.log.warn(params.ctx, `RFC-64 SWM inventory preparation-read retries exhausted (${reason}): ${params.contextGraphId} ${params.assertionCoordinate} ${params.shareOperationId}`);
    });
  }

  /** Persist owed named-publication work before allowing its confirmation tail to complete. */
  async observeRfc64ConfirmedVmV1(this: DKGAgent, params: ObserveRfc64ConfirmedVmParamsV1): Promise<void> {
    await observeConfirmedCatalogObligationV1(params, {
      select: () => selectConfirmedCatalogObligationForAgentV1(this, { plan: this.config.rfc64CatalogExecutionPlan, authoring: this.config.rfc64CatalogAuthoringPolicy }, params),
      persistence: this.rfc64PersistenceV1, log: this.log,
      owner: this,
      request: (repair, ctx, observer) => this.requestRfc64FinalizedPrivateCatalogPlacementRepairV1({ repair, ctx }, observer).accepted,
    });
  }

  /** Validate retained confirmation evidence and retry only its catalog observer. */
  async recoverRfc64ConfirmedCatalogObligationV1(this: DKGAgent, input: unknown): Promise<void> {
    return recoverRetainedCatalogObligationV1(input, {
      chain: this.chain, store: this.store, signal: () => this.workLifetime.signal,
      captureFence: graph => captureConfirmedCatalogRecoveryFenceV1(this.contextGraphBindingState, graph),
      resolveBinding: (graph, signal) => this.resolveContextGraphOnChainIdBinding(graph, { signal }),
      observe: params => this.observeRfc64ConfirmedVmV1(params),
    });
  }

  async transferRfc64ConfirmedVmV1(this: DKGAgent, params: TransferRfc64ConfirmedVmParamsV1): Promise<ConfirmedVmOwnershipOutcome> {
    return transferSelectedConfirmedVmCatalogV1({
      owner: this,
      log: this.log,
      resolveLane: () => this.resolveRfc64CatalogAuthoringLaneV1(params.contextGraphId, params.subGraphName),
      storeRepair: async (repair) => {
        if (this.rfc64PersistenceV1 === undefined) throw new Error('RFC-64 persistence is unavailable');
        await this.rfc64PersistenceV1.finalizedPrivatePlacementRepairs.put(repair);
      },
      requestPlacement: (request, observer) => this.requestObservedRfc64FinalizedPrivateCatalogPlacementRepairV1(request, observer),
      removeInventory: (request) => this.observeRfc64ConfirmedInventoryRemovalV1(request),
      requestProjection: (request) => this.requestRfc64SwmCatalogProjectionV1(request),
    }, params);
  }

  /** Idempotent durable repair body owned by the catalog supervisor, charged to the attempt it admitted. */
  protected async repairObservedRfc64FinalizedPrivateCatalogPlacementV1(
    this: DKGAgent,
    repair: Readonly<Rfc64FinalizedPrivatePlacementRepairV1>,
    placement: CatalogPlacementAttemptV1,
  ): Promise<'repaired' | 'already-complete'> {
    const persistence = this.rfc64PersistenceV1;
    if (persistence === undefined) throw new Error('RFC-64 persistence is unavailable');
    return repairConfirmedPlacement(this, repair, persistence.finalizedPrivatePlacementRepairs,
      () => this.publishRfc64FinalizedPrivateCatalogPlacementV1(repair, placement));
  }

  readPagedSwmAuthorInventoryProof(this: DKGAgent, input: import('./rfc64/inventory-v1/paged-inventory-authority.js').PagedLookup) {
    return this.rfc64PersistenceV1?.swmAuthorInventory.readPagedSwmAuthorInventoryProof?.(input) ?? null;
  }

  readRfc64SwmAuthorInventorySnapshotV1(this: DKGAgent,
    params: Readonly<{ inventoryScopeDigest: Digest32V1; authorAddress: EvmAddressV1 }>,
  ): LocalSwmInventorySnapshot | null {
    return this.rfc64PersistenceV1?.swmAuthorInventory.readSwmAuthorInventorySnapshotV1(
      params.inventoryScopeDigest,
      params.authorAddress,
    ) ?? null;
  }

  /** Read-only process-local evidence; authoritative state remains the signed SQLite snapshot. */
  rfc64SwmAuthorInventoryShadowStatusV1(
    this: DKGAgent,
  ): Readonly<Rfc64SwmAuthorInventoryShadowStatusV1> {
    return rfc64SwmInventoryShadowRuntimeV1(this).status();
  }

  /**
   * Reconstruct one live inventory row from durable semantic state without
   * mutating either authority generation. Promotion may treat missing or
   * superseded local evidence as a terminal stale source row; the ordinary
   * post-share observer keeps its stricter error reporting.
   */
  private async prepareRfc64SwmAuthorInventoryRowV1(
    this: DKGAgent,
    params: RecordRfc64SwmAuthorInventoryShadowParamsV1,
    options: Readonly<{
      graphManager?: GraphManager;
    }> = {},
  ): Promise<PreparedRfc64SwmAuthorInventoryRowV1> {
    const lane = this.resolveRfc64CatalogAuthoringLaneV1(
      params.contextGraphId,
      params.subGraphName,
    );
    if (lane === null) {
      throw new Error('RFC-64 SWM inventory lane is inactive');
    }
    assertContextGraphIdV1(params.contextGraphId, 'SWM inventory contextGraphId');
    assertAssertionCoordinateV1(
      params.assertionCoordinate,
      'SWM inventory assertionCoordinate',
    );
    const shareOperationId = params.shareOperationId;
    assertSwmAuthorInventoryShareOperationIdV1(shareOperationId);
    const candidate = await resolveDurableGraphScopedAuthorSealCandidateV1({
      store: this.store,
      contextGraphId: params.contextGraphId,
      agentAddress: params.lifecycleAgentAddress,
      assertionCoordinate: params.assertionCoordinate,
      subGraphName: params.subGraphName ?? undefined,
      source: 'agent.rfc64.swmInventory.seal',
      sealDigest: params.sealDigest,
    });
    if (candidate === undefined) {
      return Object.freeze({ status: 'stale', reason: 'missing-seal' });
    }
    const expectedScope = params.subGraphName
      ? `${params.contextGraphId}/${params.subGraphName}`
      : params.contextGraphId;
    if (
      candidate.coordinate.scope !== expectedScope
      || candidate.coordinate.agentAddress.toLowerCase()
        !== params.lifecycleAgentAddress.toLowerCase()
      || candidate.coordinate.name !== params.assertionCoordinate
    ) {
      throw new Error('durable SWM author seal coordinate differs from the committed share');
    }
    const canonicalSeal = canonicalGraphScopedAuthorSealFromAssertionSealV1(candidate.seal);
    const assetKey = rfc64SwmInventoryAssetKeyV1({
      contextGraphId: params.contextGraphId,
      subGraphName: params.subGraphName,
      authorAddress: canonicalSeal.authorAddress,
      assertionCoordinate: params.assertionCoordinate,
    });
    const exactPromotionWasConfirmed = rfc64SwmInventoryShadowRuntimeV1(this).isVmConfirmed(
      assetKey,
      canonicalSeal.assertionVersion,
      shareOperationId,
    );
    const publicPlacementWasConfirmed = !lane.acceptsFinalizedVmRepair
      && await this.hasRfc64DurableVmConfirmationV1(
        params.contextGraphId,
        params.subGraphName ?? null,
        canonicalSeal.kaUal,
        canonicalSeal.assertionVersion,
      );
    if (exactPromotionWasConfirmed || publicPlacementWasConfirmed) {
      return Object.freeze({ status: 'stale', reason: 'vm-confirmed' });
    }
    const graphManager = options.graphManager ?? new GraphManager(this.store);
    const head = await resolvePublishedKnowledgeAssetWorkspaceHead({
      store: this.store,
      graphManager,
      contextGraphId: params.contextGraphId,
      kaUal: canonicalSeal.kaUal,
      subGraphName: params.subGraphName ?? undefined,
    });
    if (
      head === undefined
      || !workspaceHeadIncludesShareOperationId(head, shareOperationId)
      || head.assertionVersion !== canonicalSeal.assertionVersion
      || head.publicTripleCount !== Number(canonicalSeal.publicTripleCount)
      || head.privateTripleCount !== Number(canonicalSeal.privateTripleCount)
    ) {
      return Object.freeze({ status: 'stale', reason: 'workspace-mismatch' });
    }
    if (!rfc64CatalogLaneAcceptsWorkspaceHeadV1(lane, head.access.accessPolicy)) {
      return Object.freeze({ status: 'stale', reason: 'policy-mismatch' });
    }
    const snapshot = await resolveKnowledgeAssetOperationPublicQuads({
      store: this.store,
      graphManager,
      contextGraphId: params.contextGraphId,
      shareOperationId,
      kaUal: canonicalSeal.kaUal,
      assertionVersion: canonicalSeal.assertionVersion,
      subGraphName: params.subGraphName ?? undefined,
      publicSnapshotStore: this.publicSnapshotStore,
    });
    const sharedAt = head.publishedAt;
    const projectionBytes = encodeCanonicalCgSharedPublicRootProjectionV1(snapshot.quads);
    return Object.freeze({
      status: 'live',
      laneKind: lane.kind,
      scope: Object.freeze({
        ...lane.scopeBase,
        authorAddress: canonicalSeal.authorAddress,
      }) as SwmAuthorInventoryScopeV1,
      row: Object.freeze({
        assertionCoordinate: params.assertionCoordinate as AssertionCoordinateV1,
        assertionVersion: canonicalSeal.assertionVersion,
        kaUal: canonicalSeal.kaUal,
        shareOperationId,
        projectionDigest: computeKaProjectionDigestV1(projectionBytes),
        publicTripleCount: canonicalSeal.publicTripleCount,
        privateTripleCount: canonicalSeal.privateTripleCount,
        sealDigest: computeCanonicalGraphScopedAuthorSealDigestV1(canonicalSeal),
        sharedAt,
        expiresAt: null,
      }),
      issuedAt: Math.max(Date.now(), Number(sharedAt)).toString() as TimestampMsV1,
    });
  }

  /** Preserve strict handoff/observer errors at their existing boundary. */
  async commitRfc64SwmAuthorInventoryV1(
    this: DKGAgent, params: RecordRfc64SwmAuthorInventoryShadowParamsV1,
  ): Promise<SwmInventoryWriteOutcome> {
    const result = await this.tryCommitRfc64SwmAuthorInventoryV1(params);
    if (result.status !== 'superseded') return result;
    throw new SwmInventoryWriteFailure('preparation-read', null, new Error(result.reason === 'missing-seal'
      ? 'durable SWM assertion has no strict graph-scoped author seal'
      : 'durable SWM head does not match the committed share and author seal'));
  }

  /** Prepare and commit with scope fencing; superseded shares are domain outcomes. */
  async tryCommitRfc64SwmAuthorInventoryV1(
    this: DKGAgent, params: RecordRfc64SwmAuthorInventoryShadowParamsV1,
  ): Promise<SwmInventoryAttemptOutcome> {
    let kaUal: string | null = null;
    let phase: SwmInventoryWriteFailure['phase'] = 'authority';
    const dormant = (dormantReason: Extract<SwmInventoryWriteOutcome, { status: 'dormant' }>['dormantReason']): SwmInventoryWriteOutcome =>
      ({ status: 'dormant', dormantReason, attempts: 0, headObjectDigest: null, kaUal });
    try {
      if (this.resolveRfc64CatalogAuthoringLaneV1(params.contextGraphId, params.subGraphName) === null) return dormant('inactive-lane');
      phase = 'preparation-read';
      const prepared = await this.prepareRfc64SwmAuthorInventoryRowV1(params);
      if (prepared.status === 'stale' && (prepared.reason === 'missing-seal' || prepared.reason === 'workspace-mismatch')) return { status: 'superseded', reason: prepared.reason };
      if (prepared.status === 'stale') return dormant(prepared.reason === 'policy-mismatch' ? 'policy-mismatch' : 'vm-confirmed');
      kaUal = prepared.row.kaUal;
      phase = 'authority';
      const persistence = this.rfc64PersistenceV1;
      if (persistence === undefined) throw new Error('RFC-64 persistence is unavailable');
      const signer = this.createRfc64CatalogAuthorSignerV1(prepared.scope.authorAddress);
      const inventoryScopeDigest = computeSwmAuthorInventoryScopeDigestV1(prepared.scope);
      const maintained = await rfc64SwmInventoryShadowRuntimeV1(this).runScopeExclusive(
        `${inventoryScopeDigest}\n${prepared.scope.authorAddress}`, async () => {
          // Recheck authority under the source-scope lock, before the CAS phase.
          const currentLane = this.resolveRfc64CatalogAuthoringLaneV1(params.contextGraphId, params.subGraphName);
          if (currentLane === null || currentLane.kind !== prepared.laneKind) throw new Rfc64SwmInventoryAuthorityTransitionV1();
          const currentScope = Object.freeze({ ...currentLane.scopeBase, authorAddress: prepared.scope.authorAddress }) as SwmAuthorInventoryScopeV1;
          if (computeSwmAuthorInventoryScopeDigestV1(currentScope) !== inventoryScopeDigest) throw new Rfc64SwmInventoryAuthorityTransitionV1();
          phase = 'inventory-maintenance';
          const input = {
            scope: currentScope, row: prepared.row, issuedAt: prepared.issuedAt,
            signer: Object.freeze({ issuer: signer.address as EvmAddressV1, signDigest: signer.signMessage }),
          };
          const store = persistence.swmAuthorInventory;
          if (currentLane.kind === 'private' && currentLane.policySourceKind === 'finalized-chain' && store.maintainPagedSwmAuthorInventory) {
            const result = await store.maintainPagedSwmAuthorInventory(input);
            if (result.status === 'absent' || !result.headObjectDigest) throw new Error('Invalid paged inventory upsert outcome');
            return { status: result.status, attempts: result.attempts, headObjectDigest: result.headObjectDigest };
          }
          const result = await maintainRfc64SwmAuthorInventoryV1(store, input);
          return { status: result.status, attempts: result.attempts, headObjectDigest: result.snapshot.head.objectDigest };
        });
      return { ...maintained, kaUal };
    } catch (cause) {
      if (cause instanceof Rfc64SwmInventoryAuthorityTransitionV1) return dormant('authority-transition');
      throw new SwmInventoryWriteFailure(phase, kaUal, cause);
    }
  }

  /** Best-effort observation wraps the throwing domain write; never owns share completion. */
  async recordRfc64SwmAuthorInventoryShadowV1(
    this: DKGAgent, params: RecordRfc64SwmAuthorInventoryShadowParamsV1,
  ): Promise<Rfc64SwmAuthorInventoryShadowMutationResultV1> {
    try {
      const result = await this.commitRfc64SwmAuthorInventoryV1(params);
      return this.recordRfc64SwmAuthorInventoryShadowStatsV1(
        shadowResult(result.status, 'upsert', result.attempts, result.headObjectDigest, null, result.dormantReason),
        params.contextGraphId, result.kaUal);
    } catch (error) {
      const cause = error instanceof SwmInventoryWriteFailure ? error.cause : error;
      const failed = this.failRfc64SwmAuthorInventoryShadowV1('upsert', cause);
      const preparationRejected = error instanceof SwmInventoryWriteFailure && error.phase === 'preparation-read'
        && isStoreSchedulerBusyError(cause) && isStoreOperationNotStarted(cause, 'query');
      return this.recordRfc64SwmAuthorInventoryShadowStatsV1(
        preparationRejected ? { ...failed, status: 'failed', action: 'upsert', failurePhase: 'preparation-read' } : failed,
        params.contextGraphId, error instanceof SwmInventoryWriteFailure ? error.kaUal : null);
    }
  }

  /** Throwing removal boundary used by durable confirmation ownership. */
  async commitRfc64ConfirmedInventoryRemovalV1(this: DKGAgent, params: RemoveRfc64SwmAuthorInventoryShadowParamsV1): Promise<ConfirmedInventoryRemovalOutcomeV1> {
    let phase: SwmInventoryWriteFailure['phase'] = 'authority';
    try {
      const lane = this.resolveRfc64CatalogAuthoringLaneV1(params.contextGraphId, params.subGraphName);
      if (lane === null) return { status: 'inactive' };
      phase = 'preparation-read';
      assertContextGraphIdV1(params.contextGraphId, 'SWM inventory contextGraphId');
      const seal = canonicalGraphScopedAuthorSealFromAssertionSealV1(params.seal);
      const scope = Object.freeze({ ...lane.scopeBase, authorAddress: seal.authorAddress }) as SwmAuthorInventoryScopeV1;
      const expectedRow = Object.freeze({ assertionVersion: seal.assertionVersion, kaUal: seal.kaUal,
        sealDigest: computeCanonicalGraphScopedAuthorSealDigestV1(seal) });
      phase = 'inventory-maintenance';
      return await this.removeRfc64SwmAuthorInventoryConfirmedRowV1({ scope, expectedRow });
    } catch (cause) { throw new SwmInventoryWriteFailure(phase, params.seal.kaUal ?? null, cause); }
  }

  private async observeRfc64ConfirmedInventoryRemovalV1(this: DKGAgent, params: RemoveRfc64SwmAuthorInventoryShadowParamsV1): Promise<ConfirmedInventoryRemovalOutcomeV1> {
    let outcome: ConfirmedInventoryRemovalOutcomeV1;
    try { outcome = await this.commitRfc64ConfirmedInventoryRemovalV1(params); }
    catch (cause) {
      this.observeRfc64RemovalAccountingV1(() => this.recordRfc64SwmAuthorInventoryShadowStatsV1(
        this.failRfc64SwmAuthorInventoryShadowV1('remove', cause instanceof SwmInventoryWriteFailure ? cause.cause : cause),
        params.contextGraphId, params.seal.kaUal ?? null));
      throw cause;
    }
    this.observeRfc64RemovalAccountingV1(() => this.recordRfc64ConfirmedInventoryRemovalOutcomeV1(params, outcome));
    return outcome;
  }

  private observeRfc64RemovalAccountingV1(this: DKGAgent, record: () => unknown): void {
    try { record(); } catch (cause) {
      this.log.warn(createOperationContext('publish'), `RFC-64 removal accounting failed: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  }

  recordRfc64ConfirmedInventoryRemovalOutcomeV1(this: DKGAgent, params: RemoveRfc64SwmAuthorInventoryShadowParamsV1,
    removed: ConfirmedInventoryRemovalOutcomeV1): Rfc64SwmAuthorInventoryShadowMutationResultV1 {
    return this.recordRfc64SwmAuthorInventoryShadowStatsV1(removed.status === 'inactive'
      ? shadowResult('dormant', 'remove', 0, null, null, 'inactive-lane')
      : shadowResult(removed.status, 'remove', removed.attempts, 'headObjectDigest' in removed ? removed.headObjectDigest : removed.snapshot?.head.objectDigest ?? null, null),
    params.contextGraphId, removed.status === 'inactive' ? null : params.seal.kaUal ?? null);
  }

  /** Best-effort observation retains the legacy result and failure counters. */
  async removeRfc64SwmAuthorInventoryShadowV1(this: DKGAgent, params: RemoveRfc64SwmAuthorInventoryShadowParamsV1): Promise<Rfc64SwmAuthorInventoryShadowMutationResultV1> {
    try {
      const removed = await this.commitRfc64ConfirmedInventoryRemovalV1(params);
      return this.recordRfc64ConfirmedInventoryRemovalOutcomeV1(params, removed);
    }
    catch (cause) { return this.recordRfc64SwmAuthorInventoryShadowStatsV1(
      this.failRfc64SwmAuthorInventoryShadowV1('remove', cause instanceof SwmInventoryWriteFailure ? cause.cause : cause), params.contextGraphId, params.seal.kaUal ?? null); }
  }

  /**
   * GH#3134 — the one way a confirmed asset's row leaves its author's SWM inventory: the exact
   * removal, a failure turned into its result, and its outcome counted. Callers pick the row,
   * whether to wait, and whether the author's catalog projection follows.
   */
  async removeRfc64SwmAuthorInventoryRowV1(
    this: DKGAgent,
    params: Parameters<DKGAgent['removeRfc64SwmAuthorInventoryRowStrictV1']>[0],
  ): Promise<Rfc64SwmAuthorInventoryShadowMutationResultV1> {
    try { return await this.removeRfc64SwmAuthorInventoryRowStrictV1(params); }
    catch (cause) {
      if (params.signal?.aborted === true) throw cause;
      return this.recordRfc64SwmAuthorInventoryShadowStatsV1(
        this.failRfc64SwmAuthorInventoryShadowV1('remove', cause), params.contextGraphId, params.expectedRow.kaUal);
    }
  }

  /** Strict repair shares exact removal/accounting while preserving the original failure cause. */
  async removeRfc64SwmAuthorInventoryRowStrictV1(this: DKGAgent,
    params: Parameters<DKGAgent['removeRfc64SwmAuthorInventoryConfirmedRowV1']>[0] & { readonly contextGraphId: string }): Promise<Rfc64SwmAuthorInventoryShadowMutationResultV1> {
    const removed = await this.removeRfc64SwmAuthorInventoryConfirmedRowV1(params);
    return this.recordRfc64SwmAuthorInventoryShadowStatsV1(
      shadowResult(removed.status, 'remove', removed.attempts, 'headObjectDigest' in removed ? removed.headObjectDigest : removed.snapshot?.head.objectDigest ?? null, null),
      params.contextGraphId, params.expectedRow.kaUal);
  }

  /** Remove the exact confirmed row without requiring its transient AssertionSeal object. */
  async removeRfc64SwmAuthorInventoryConfirmedRowV1(
    this: DKGAgent,
    params: Readonly<{
      readonly scope: SwmAuthorInventoryScopeV1;
      readonly expectedRow: Rfc64ConfirmedSwmAuthorInventoryRowIdentityV1;
      /** The caller's cancellation: it ends the wait for the scope and the signer, and no successor commits after it. */
      readonly signal?: AbortSignal;
    }>,
  ): Promise<Exclude<ConfirmedInventoryRemovalOutcomeV1, {status: 'inactive'}>> {
    const persistence = this.rfc64PersistenceV1;
    if (persistence === undefined) throw new Error('RFC-64 persistence is unavailable');
    const signer = this.createRfc64CatalogAuthorSignerV1(params.scope.authorAddress, params.signal);
    const inventoryScopeDigest = computeSwmAuthorInventoryScopeDigestV1(params.scope);
    return rfc64SwmInventoryShadowRuntimeV1(this).runScopeExclusive(
      `${inventoryScopeDigest}\n${params.scope.authorAddress}`,
      async () => {
        // A VM confirmation may begin under owner authority and reach this
        // lock after registration. Never mutate that obsolete generation: the
        // promotion pass will observe the durable VM confirmation and omit it.
        const currentLane = requireInventoryRemovalLane(this.resolveRfc64CatalogAuthoringLaneV1(
          params.scope.contextGraphId, params.scope.subGraphName,
        ), () => this.requiresRfc64ShareInventoryV1(params.scope.contextGraphId, params.scope.subGraphName ?? undefined));
        const currentScope = Object.freeze({
          ...currentLane.scopeBase,
          authorAddress: params.scope.authorAddress,
        }) as SwmAuthorInventoryScopeV1;
        if (computeSwmAuthorInventoryScopeDigestV1(currentScope) !== inventoryScopeDigest) {
          throw new Error('RFC-64 SWM inventory scope changed before removal');
        }
        const input = {
            scope: currentScope,
            expectedRow: params.expectedRow,
            issuedAt: Date.now().toString() as TimestampMsV1,
            signer: Object.freeze({
              issuer: signer.address as EvmAddressV1,
              signDigest: async (digest: Uint8Array) => {
                const signature = await signer.signMessage(digest);
                throwIfAbortedV1(params.signal);
                return signature;
              },
            }),
        };
        const store = persistence.swmAuthorInventory;
        if (currentLane.kind === 'private' && currentLane.policySourceKind === 'finalized-chain' && store.removePagedSwmAuthorInventory) {
          const result = await store.removePagedSwmAuthorInventory(input);
          if (result.status === 'existing') throw new Error('Invalid paged inventory removal outcome');
          return { status: result.status, attempts: result.attempts, headObjectDigest: result.headObjectDigest };
        }
        return removeRfc64SwmAuthorInventoryRowV1(store, input);
      },
      params.signal,
    );
  }

  /**
   * Explicit low-level public-root catalog authoring entrypoint. This is kept
   * for catalog construction and the upcoming SWM producer lane; it is not a
   * VM lifecycle hook. Objects and bundles are staged before the applied head
   * advances, then peer availability hints are sent best-effort.
   */
  async recordRfc64PublicCatalogAssetV1(
    this: DKGAgent,
    params: RecordRfc64PublicCatalogAssetParamsV1,
  ): Promise<AppliedCatalogHeadSnapshotV1 | null> {
    const lane = this.resolveRfc64CatalogAuthoringLaneV1(
      params.contextGraphId,
      params.subGraphName,
    );
    if (lane === null) return null;
    if (lane.kind !== 'public') return null;
    const seal = canonicalGraphScopedAuthorSealFromAssertionSealV1(params.seal);
    // V1 deliberately catalogs public-only KA projections. Private-bearing
    // assets require the reserved cg-shared-v1 anchor/hash statements in the
    // author-sealed public projection; this entrypoint does not synthesize them.
    if (BigInt(seal.privateTripleCount) > 0n) return null;
    if (params.publicQuads.length !== Number(seal.publicTripleCount)) {
      throw new Error(
        'RFC-64 public projection count differs from the supplied author seal',
      );
    }
    const projectionBytes = encodeCanonicalCgSharedPublicRootProjectionV1(params.publicQuads);
    const scope: AuthorCatalogScopeV1 = Object.freeze({
      ...lane.scopeBase,
      authorAddress: seal.authorAddress,
      bucketCount: '1' as CountV1,
    });
    lane.service.acceptedPolicySnapshotForCatalogScope(scope);
    const asset: Rfc64CatalogSuccessorAssetInputV1 = Object.freeze({
      assertionCoordinate: params.assertionCoordinate,
      projectionBytes,
      seal,
    });
    return this.upsertConfirmedRfc64PublicRootCatalogAssetV1({
      scope,
      author: this.createRfc64CatalogAuthorSignerV1(seal.authorAddress),
      asset,
      deployment: await this.resolveRfc64AutoPublishDeploymentProfileV1(lane.networkId),
      peers: this.resolveRfc64CatalogAnnouncementPeersV1(lane.announcementPeers),
      catalogIssuerDelegationEffectiveAt: lane.catalogIssuerDelegationEffectiveAt,
      catalogIssuerDelegationExpiresAt: lane.catalogIssuerDelegationExpiresAt,
    });
  }

  /** @deprecated Compatibility alias; ordinary VM confirmation uses chain-owned inventory. */
  recordConfirmedRfc64PublicCatalogAssetV1(
    this: DKGAgent,
    params: RecordConfirmedRfc64PublicCatalogAssetParamsV1,
  ): Promise<AppliedCatalogHeadSnapshotV1 | null> {
    return this.recordRfc64PublicCatalogAssetV1(params);
  }

  private failRfc64SwmAuthorInventoryShadowV1(
    this: DKGAgent,
    action: 'upsert' | 'remove',
    cause: unknown,
  ): Rfc64SwmAuthorInventoryShadowMutationResultV1 {
    const error = cause instanceof Error ? rfc64InventoryFailureDetailV1(cause) : String(cause);
    this.log.warn(
      createOperationContext('share'),
      `RFC-64 SWM inventory shadow ${action} failed after the user operation committed: ${error}`,
    );
    return shadowResult('failed', action, 0, null, error);
  }

  private recordRfc64SwmAuthorInventoryShadowStatsV1(
    this: DKGAgent,
    result: Rfc64SwmAuthorInventoryShadowMutationResultV1,
    contextGraphId: string,
    kaUal: string | null,
  ): Rfc64SwmAuthorInventoryShadowMutationResultV1 {
    if (result.status === 'dormant') return result;
    rfc64SwmInventoryShadowRuntimeV1(this).record(result, contextGraphId, kaUal);
    return result;
  }

}
