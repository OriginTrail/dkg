import {
  assertCanonicalEvmAddress,
  type AuthorCatalogScopeV1,
  type ContextGraphIdV1,
  type KaIdV1,
} from '@origintrail-official/dkg-core';
import { createStrictCurrentFinalizedEvmSnapshotScopeV1 } from '@origintrail-official/dkg-chain';
import type { TripleStore } from '@origintrail-official/dkg-storage';

import type { AcceptedRfc64CatalogAccessSnapshotV1 } from './catalog-access-policy-v1.js';
import type {
  Rfc64PublicCatalogNativeAdmissionHandlerV1,
  Rfc64PublicCatalogNativeAdmissionPlanV1,
  Rfc64PublicCatalogNativePrimaryPrecommitHandlerV1,
  Rfc64PublicCatalogNativePrecommitTransactionV1,
} from './public-catalog-native-receiver-v1.js';
import {
  assertRfc64FinalizedPolicyAgentPrecommitSnapshotCurrentV1,
  resolveRfc64FinalizedPolicyAgentPrecommitV1,
  strictFinalityConfirmationsOptionV1,
} from './finalized-policy-agent-precommit-v1.js';
import { createFinalizedVmRuntimeV1 } from './finalized-vm-runtime-v1.js';
import type {
  FinalizedVmMaterializationReceiptV1,
  FinalizedVmTransactionalMaterializerV1,
} from './finalized-vm-runtime-v1.js';
import { FinalizedVmHeldCopyMemoryV1 } from './finalized-vm-held-copy-memory-v1.js';
import { FinalizedVmCompositionErrorV1 } from './finalized-vm-composer-v1.js';
import {
  createFinalizedVmStoreExistingMaterializationVerifierV1,
  createFinalizedVmStoreMaterializerV1,
} from './finalized-vm-store-materializer-v1.js';

export interface Rfc64FinalizedVmAgentPrecommitOptionsV1 {
  readonly acceptedPolicySnapshotForCatalogScope:
    (scope: Readonly<AuthorCatalogScopeV1>) => AcceptedRfc64CatalogAccessSnapshotV1;
  readonly rpcEndpoints: readonly string[] | null;
  /**
   * `chain.finalityConfirmations` — the node's SINGLE definition of finality,
   * forwarded verbatim to the strict snapshot scope. Omitted means the shared
   * default of 1 (anchor at head).
   */
  readonly finalityConfirmations?: number;
  readonly getOnChainContextGraphId:
    (contextGraphId: ContextGraphIdV1, signal: AbortSignal) => Promise<string | null>;
  readonly getEvmChainId: () => Promise<bigint>;
  readonly getKnowledgeAssetStorageAddress: () => Promise<string>;
  readonly getKnowledgeAssetsLifecycleAddress: () => Promise<string>;
  readonly store: TripleStore;
  /** Test or embedding seam; this coordinator-facing path is transactional by construction. */
  readonly materialize?: FinalizedVmTransactionalMaterializerV1;
}

/**
 * Exact process-local proof carried from finalized VM materialization into the
 * catalog applied-head coordinator. The coordinator deliberately refuses to
 * retire an SWM twin without this typed transaction: a generic precommit says
 * nothing about which VM rows were durably post-read.
 */
export interface Rfc64FinalizedVmAgentPrecommitTransactionV1
  extends Rfc64PublicCatalogNativePrecommitTransactionV1 {
  readonly kind: 'rfc64-finalized-vm-agent-precommit-transaction-v1';
  readonly materializationReceipts:
    readonly Readonly<FinalizedVmMaterializationReceiptV1>[];
  /** Rows that the chain has gone past: a new owner's version, or a newer one of the author; see the applied-head lifecycle. */
  readonly supersededKaIds?: readonly KaIdV1[];
}

export interface Rfc64FinalizedVmAgentPrecommitHandlerV1 {
  (
    plan: Parameters<Rfc64PublicCatalogNativePrimaryPrecommitHandlerV1>[0],
    signal: AbortSignal,
  ): Promise<Rfc64FinalizedVmAgentPrecommitTransactionV1>;
  /** The resolution below without materialization, asked before activation. */
  readonly admit?: Rfc64PublicCatalogNativeAdmissionHandlerV1;
}

/**
 * The chain read of a precommit covers every asset of the graph while the
 * graph's shares wait. On a rate-limited endpoint it is given 25 seconds, else
 * 60. When a large graph has used them up, the next tries would most likely end
 * the same way. A single request that timed out earlier does not count, nor
 * does any other reason, such as a list that lacks an asset.
 */
const LONG_CHAIN_READ_MS_V1 = 24_000;
/** For how long the heads of such a graph are then refused before anything is held or written. */
const LONG_CHAIN_READ_PAUSE_MS_V1 = 600_000;

/**
 * Build the finalized-VM-specific implementation of the receiver's generic
 * pre-CAS barrier. The public catalog receiver owns synchronization ordering;
 * this service owns policy/RPC resolution and VM materialization only.
 */
export function createRfc64FinalizedVmAgentPrecommitV1(
  options: Rfc64FinalizedVmAgentPrecommitOptionsV1,
): Rfc64FinalizedVmAgentPrecommitHandlerV1 {
  const heldCopies = new FinalizedVmHeldCopyMemoryV1();
  const readPausedUntil = new Map<string, number>();
  return Object.freeze(Object.assign(async (
    plan: Parameters<Rfc64PublicCatalogNativePrimaryPrecommitHandlerV1>[0],
    signal: AbortSignal,
  ): Promise<Rfc64FinalizedVmAgentPrecommitTransactionV1> => {
    const resolved = await resolveRfc64FinalizedVmAgentPrecommitV1(options, plan, signal);
    const [knowledgeAssetStorageAddress, knowledgeAssetsLifecycleAddress] = await Promise.all([
      options.getKnowledgeAssetStorageAddress(),
      options.getKnowledgeAssetsLifecycleAddress(),
    ]);
    signal.throwIfAborted();
    const canonicalKnowledgeAssetStorageAddress = knowledgeAssetStorageAddress.toLowerCase();
    assertCanonicalEvmAddress(
      canonicalKnowledgeAssetStorageAddress,
      'RFC-64 finalized VM knowledge asset storage address',
    );
    const canonicalKnowledgeAssetsLifecycleAddress = knowledgeAssetsLifecycleAddress.toLowerCase();
    assertCanonicalEvmAddress(
      canonicalKnowledgeAssetsLifecycleAddress,
      'RFC-64 finalized VM knowledge assets lifecycle address',
    );
    const currentAuthority = (): boolean => {
      try {
        assertRfc64FinalizedPolicyAgentPrecommitSnapshotCurrentV1(
          options,
          plan,
          resolved.acceptedPolicy,
        );
        return true;
      } catch {
        return false;
      }
    };
    const materializer = options.materialize
      ?? createFinalizedVmStoreMaterializerV1({
        store: options.store,
        isCurrent: currentAuthority,
      });
    const readSnapshot = createStrictCurrentFinalizedEvmSnapshotScopeV1({
      chainId: resolved.chainId,
      endpoints: resolved.rpcEndpoints,
      ...strictFinalityConfirmationsOptionV1(options.finalityConfirmations),
      // This scope is constructed PER precommit invocation, so its admission
      // must come from the process-wide per-chain registry — a gate private
      // to this instance would have contended with nothing, and two
      // concurrent precommits on one chain would both admit.
      owner: 'rfc64',
    });
    const runtime = createFinalizedVmRuntimeV1({
      networkId: plan.catalogScope.networkId,
      chainId: resolved.chainId,
      contextGraphStorageAddress: resolved.contextGraphStorageAddress,
      knowledgeAssetStorageAddress: canonicalKnowledgeAssetStorageAddress,
      knowledgeAssetsLifecycleAddress: canonicalKnowledgeAssetsLifecycleAddress,
      snapshot: async (request, consume) => {
        const startedAt = performance.now();
        try {
          return await readSnapshot(request, consume);
        } catch (cause) {
          const endedAt = performance.now();
          const timedOut = (cause as { code?: unknown } | null)?.code === 'rpc-timeout';
          if (timedOut && !signal.aborted && endedAt - startedAt >= LONG_CHAIN_READ_MS_V1) {
            readPausedUntil.set(plan.catalogScope.contextGraphId, endedAt + LONG_CHAIN_READ_PAUSE_MS_V1);
          }
          throw cause;
        }
      },
      materialize: materializer,
      verifyExistingMaterialization:
        createFinalizedVmStoreExistingMaterializationVerifierV1({
          store: options.store,
          isCurrent: currentAuthority,
          heldCopies,
        }),
    });
    // Runtime materialization owns rollback for failures in its own execution.
    // Only a failure after a successful runtime reaches this layer's rollback,
    // so each failed precommit has exactly one transaction cleanup owner.
    const result = await runtime({
      catalogLane: Object.freeze({
        contextGraphId: plan.catalogScope.contextGraphId,
        subGraphName: plan.catalogScope.subGraphName,
      }),
      catalogAuthorAddress: plan.catalogScope.authorAddress,
      onChainContextGraphId: resolved.onChainContextGraphId,
      acceptedPolicy: resolved.acceptedPolicy,
      placements: Object.freeze(plan.rows.map((row) => Object.freeze({
        authorship: row.authorship,
        sealBinding: row.sealBinding,
      }))),
      signal,
    });
    try {
      assertRfc64FinalizedPolicyAgentPrecommitSnapshotCurrentV1(
        options,
        plan,
        resolved.acceptedPolicy,
      );
    } catch (cause) {
      try {
        await materializer.rollback(cause);
      } catch (rollbackCause) {
        throw new AggregateError(
          [cause, rollbackCause],
          'RFC-64 finalized VM precommit and exact rollback both failed',
        );
      }
      throw cause;
    }
    return Object.freeze({
      kind: 'rfc64-finalized-vm-agent-precommit-transaction-v1',
      materializationReceipts: result.receipts,
      supersededKaIds: Object.freeze(result.composed.existingMaterializationChecks
        .filter(({ reason }) => reason === 'other-signer' || reason === 'older-row')
        .map(({ candidate }) => candidate.kaId as KaIdV1)),
      commit: () => materializer.commit(),
      rollback: (cause?: unknown) => materializer.rollback(cause),
    }) satisfies Rfc64FinalizedVmAgentPrecommitTransactionV1;
  }, {
    admit: async (
      plan: Readonly<Rfc64PublicCatalogNativeAdmissionPlanV1>,
      signal: AbortSignal,
    ): Promise<void> => {
      const { contextGraphId } = plan.catalogScope;
      if ((readPausedUntil.get(contextGraphId) ?? 0) > performance.now()) {
        throw Object.assign(
          new Error('The last chain read of this graph ran out of time; its next one waits'),
          { code: 'finalized-vm-chain-read-paused' },
        );
      }
      readPausedUntil.delete(contextGraphId);
      await resolveRfc64FinalizedVmAgentPrecommitV1(options, plan, signal);
    },
  }));
}

/** The policy, RPC and chain resolution of a finalized VM precommit; it reads no row. */
async function resolveRfc64FinalizedVmAgentPrecommitV1(
  options: Rfc64FinalizedVmAgentPrecommitOptionsV1,
  plan: Readonly<Rfc64PublicCatalogNativeAdmissionPlanV1>,
  signal: AbortSignal,
) {
  const resolved = await resolveRfc64FinalizedPolicyAgentPrecommitV1(
    options,
    plan,
    signal,
    (acceptedPolicy) => {
      if (
        acceptedPolicy.policy.accessPolicy === 1
        && plan.catalogScope.subGraphName !== null
      ) {
        throw new FinalizedVmCompositionErrorV1(
          'finalized-vm-composition-input',
          'Release 2 private finalized VM recovery supports the root catalog only',
        );
      }
    },
  );
  if (resolved === null) {
    throw new Error(
      'RFC-64 finalized VM precommit requires a finalized-chain policy',
    );
  }
  return resolved;
}
