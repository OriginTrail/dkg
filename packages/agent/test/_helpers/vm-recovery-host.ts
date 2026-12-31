import type { VmRecoveryExecutionEntry, VmRecoveryRotationPolicy } from '../../src/vm-recovery-rotation-policy.js';
import { AgentWorkLifetime } from '../../src/agent-work-lifetime.js';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import type { OperationContext } from '@origintrail-official/dkg-core';
import type { PeerCapabilityRegistry } from '../../src/p2p/peer-capability.js';
import type { VmRecoveryCoreTransportPreferencePolicy } from '../../src/vm-recovery-core-transport-preference.js';
import type { VmRecoveryTransportBudgetPolicy } from '../../src/vm-recovery-transport-budget-policy.js';
import type { DurableSyncAdmissionOutcome } from '../../src/sync/requester/admission-boundary.js';

import type {
  OrdinalOutcome,
  OrdinalRecoveryTarget,
  PendingOrdinalRecoveryResult,
} from '../../src/chain-reconciler.js';
import type { VmReconcileRotationRecord } from '../../src/dkg-agent-types.js';
import type { CuratorPeerIdsResolution } from '../../src/dkg-agent-lifecycle.js';
import { DKGAgent } from '../../src/index.js';
import { exactAssetUalsForSelection, type ExactAssetSelection } from '../../src/sync/exact-assets.js';
import type { ExactBatchStreamOutcome, ExactRecoveryTransportMode } from '../../src/sync/requester/exact-recovery-transport.js';
import type { ExactExchangeInterruption } from '../../src/sync/requester/exact-durable-fetch.js';
import type {
  VmRecoveryProviderPolicy,
  VmRecoveryUalDisposition,
} from '../../src/vm-recovery-provider-policy.js';
import type { VmRecoveryRegisteredPublicEvidence } from '../../src/vm-recovery-pass-authority.js';

interface TestPeerId {
  toString(): string;
}

interface ExactFetchResult {
  admission: DurableSyncAdmissionOutcome;
  result: {
    fetchedDataTriples: number;
    fetchedMetaTriples: number;
    insertedTriples: number;
    failedPeers: number;
    failedPhases: number;
    deferredBackpressure?: number;
  };
  disposition: VmRecoveryUalDisposition;
  responderCapability?: 'legacy-filter-unsupported';
  /** Set by a fixture that plays the exact-batch stream; the default fixture never does. */
  streamOutcome?: ExactBatchStreamOutcome;
  /** How a paged exchange stopped early once the peer had begun to answer it. */
  interruption?: ExactExchangeInterruption;
  committedExactAssetUals?: readonly string[];
}

/**
 * Typed view of the private host seams exercised by exact-VM recovery tests.
 *
 * The production methods intentionally remain private. Keeping the one
 * unavoidable test-only cast here prevents each recovery suite from growing
 * a subtly different `Record<string, any>` model of the host.
 */
export interface VmRecoveryHostInternals {
  node: {
    peerId: string;
    libp2p: {
      getConnections(): Array<{
        remotePeer: TestPeerId;
        direction?: string;
        timeline?: { open?: number };
      }>;
    };
  };
  preferredSyncPeers: Map<string, string>;
  peerCapabilityRegistry: PeerCapabilityRegistry;
  workLifetime: AgentWorkLifetime;
  contextGraphBindingState: { bump(contextGraphId: string): number };
  selectedVmReconcileCursors: Map<string, { bindingGeneration: number }>;
  vmReconcilePublicCoreTransportPreferencePolicy: VmRecoveryCoreTransportPreferencePolicy;
  getSyncReconcilerConnectionKey(peerId: string): string | null;
  clearVmReconcileRotationStateForContextGraph(localCgId: string): void;
  closeVmReconcileRotationState(): void;
  openVmReconcileRotationState(): void;
  clearNetworkRejectedPeerState(peerId: string): void;
  vmReconcileRotationPolicy: VmRecoveryRotationPolicy;
  vmReconcileTransportBudgetPolicy: VmRecoveryTransportBudgetPolicy;
  vmReconcileRotationNow(): number;
  selectVmReconcileExactCandidate(
    record: VmReconcileRotationRecord | undefined,
    fallbackCandidatePeerIds: readonly string[],
    policy: VmRecoveryProviderPolicy,
    binding?: { localCgId: string; onChainCgId: string; experimentalStreamPeerIds?: ReadonlySet<string> },
  ): string | undefined;
  shouldRunVmReconcileActiveFetch(localCgId: string): boolean;
  installVmReconcileActiveFetchCooldown(localCgId: string, now: number): symbol;
  readVmReconcileActiveFetchCooldown(
    localCgId: string,
  ): Readonly<{ startedAt: number; owner: symbol }> | undefined;
  clearVmReconcileActiveFetchCooldown(localCgId: string, expectedOwner?: symbol): boolean;
  resolveCuratorPeerIdsForCg(
    contextGraphId: string,
    options?: {
      maxPeerIds?: number;
      pagePeerIds?: number;
      afterPeerId?: string;
      signal?: AbortSignal;
      isCurrent?: () => boolean;
    },
  ): Promise<CuratorPeerIdsResolution>;
  ensurePeerConnected(peerId: string, options?: { signal?: AbortSignal }): Promise<void>;
  selectCatchupPeers(peers: TestPeerId[]): TestPeerId[];
  waitForSyncProtocol(peer: TestPeerId, signal?: AbortSignal): Promise<boolean>;
  ensurePeerAdmittedForRecovery(
    peerId: string,
    context?: unknown,
    operation?: string,
    signal?: AbortSignal,
  ): Promise<boolean>;
  syncExactKnowledgeAssetsFromPeerDetailed(
    peerId: string,
    contextGraphId: string,
    selection: readonly string[] | ExactAssetSelection,
    options?: { signal?: AbortSignal; isCurrent?: () => boolean; onWorkStarted?: () => void;
      exactRecoveryTransportMode?: ExactRecoveryTransportMode;
      totalTimeoutMs?: number;
      registeredPublicEvidence?: VmRecoveryRegisteredPublicEvidence },
  ): Promise<ExactFetchResult>;
  reconcileChainOrdinal(
    localCgId: string,
    onChainCgId: bigint,
    ordinal: number,
    headBlock: number | undefined,
    options?: {
      isTargetCurrent?: () => boolean;
    },
  ): Promise<OrdinalOutcome>;
  executeVmRecoveryBatch(input: {
    localCgId: string;
    onChainCgId: bigint;
    peerId: string;
    attempts: readonly {
      entry: VmRecoveryExecutionEntry;
      installedRecord: VmReconcileRotationRecord | undefined;
      candidatePeerIds: readonly string[];
    }[];
    unavailablePeerIds: readonly string[];
    headBlock: number | undefined;
    signal?: AbortSignal;
    isRecoveryCurrent: () => boolean;
    revalidateTarget?: () => Promise<boolean>;
    ctx: OperationContext;
    exactRecoveryTransportMode?: ExactRecoveryTransportMode;
    legacyAttemptTimeoutMs?: number;
    registeredPublicEvidence?: VmRecoveryRegisteredPublicEvidence;
  }): Promise<{ kind: 'not-started-stale' | 'stale-after-attempt' | 'completed' | 'local-admission-deferred' }>;
  recoverVmReconcileBatch(
    localCgId: string,
    onChainCgId: bigint,
    targets: readonly OrdinalRecoveryTarget[],
    headBlock: number | undefined,
    isTargetCurrent: () => boolean,
    signal?: AbortSignal,
  ): Promise<PendingOrdinalRecoveryResult>;
}

export interface VmRecoveryExactFetch {
  readonly peerId: string;
  readonly uals: readonly string[];
}

/** What a fixture peer answers: a disposition, or an exchange interrupted after it began to answer. */
export type VmRecoveryFetchAnswer =
  | VmRecoveryUalDisposition
  | { readonly disposition: VmRecoveryUalDisposition; readonly interruption?: ExactExchangeInterruption;
      readonly streamOutcome?: ExactBatchStreamOutcome;
      readonly committedExactAssetUals?: readonly string[] };

export interface VmRecoveryHostHarness<TTarget extends OrdinalRecoveryTarget> {
  readonly agent: DKGAgent;
  readonly chainAdapter: MockChainAdapter;
  readonly contextGraphId: bigint;
  readonly internals: VmRecoveryHostInternals;
  readonly targets: readonly TTarget[];
  readonly fetched: VmRecoveryExactFetch[];
  readonly recovered: Set<number>;
  maxActiveFetches(): number;
  run(): Promise<PendingOrdinalRecoveryResult>;
}

export interface VmRecoveryHostHarnessOptions<TTarget extends OrdinalRecoveryTarget> {
  readonly name: string;
  readonly localCgId: string;
  readonly peers: readonly string[];
  readonly targetCount: number;
  readonly targetForOrdinal: (ordinal: number) => TTarget;
  readonly sizingUnavailable?: boolean;
  readonly accessPolicy?: 0 | 1;
  /**
   * Keep MockChainAdapter's prototype implementation so integration tests can
   * exercise the real stateful adapter boundary after seeding KAs with
   * `__registerKC`. Narrow planner tests use the synthetic footprint callback
   * below instead.
   */
  readonly useRegisteredChainFootprints?: boolean;
  readonly footprintForOrdinal?: (
    ordinal: number,
  ) => Readonly<{ byteSize: bigint; merkleLeafCount: number | bigint; merkleRootsCount?: bigint }>;
  readonly onFetch: (
    peerId: string,
    targets: readonly TTarget[],
    recovered: Set<number>,
    signal?: AbortSignal,
  ) => VmRecoveryFetchAnswer | Promise<VmRecoveryFetchAnswer>;
}

export async function createVmRecoveryHostHarness<
  TTarget extends OrdinalRecoveryTarget,
>(
  options: VmRecoveryHostHarnessOptions<TTarget>,
): Promise<VmRecoveryHostHarness<TTarget>> {
  const chainAdapter = new MockChainAdapter();
  const { contextGraphId } = await chainAdapter.createOnChainContextGraph({
    accessPolicy: options.accessPolicy ?? 0,
    publishPolicy: 1,
  });
  if (contextGraphId !== 1n) {
    throw new Error(`unexpected mock context graph id ${contextGraphId}`);
  }

  const agent = await DKGAgent.create({ name: options.name, chainAdapter });
  const internals = agent as unknown as VmRecoveryHostInternals;
  const connected = options.peers.map((peerId): TestPeerId => ({
    toString: () => peerId,
  }));
  internals.node = {
    peerId: `12D3KooW${options.name}Local`,
    libp2p: {
      getConnections: () => connected.map((remotePeer) => ({ remotePeer })),
    },
  };
  const preferredPeer = options.peers[0];
  if (preferredPeer) internals.preferredSyncPeers.set(options.localCgId, preferredPeer);
  internals.resolveCuratorPeerIdsForCg = async () => ({
    peerIds: [...options.peers],
    curatorIsLocal: false,
    legacyTripleResolved: false,
  });
  internals.ensurePeerConnected = async () => undefined;
  internals.selectCatchupPeers = (peers) => peers;
  internals.waitForSyncProtocol = async () => true;
  internals.ensurePeerAdmittedForRecovery = async () => true;

  const targets = Array.from(
    { length: options.targetCount },
    (_, ordinal) => options.targetForOrdinal(ordinal),
  );
  const targetsByUal = new Map(targets.map((target) => [target.ual, target]));
  const fetched: VmRecoveryExactFetch[] = [];
  const recovered = new Set<number>();
  let activeFetches = 0;
  let maxActiveFetches = 0;

  if (!options.useRegisteredChainFootprints) {
    chainAdapter.getKnowledgeAssetUpdateContext = async (kaId) => {
      const ordinal = Number(kaId);
      if (options.sizingUnavailable) {
        return { merkleRootsCount: 0n, byteSize: 0n, merkleLeafCount: 0,
          minted: 0n, endEpoch: 0n, tokenAmount: 0n, isImmutable: false };
      }
      const footprint = options.footprintForOrdinal?.(ordinal);
      return {
        merkleRootsCount: footprint?.merkleRootsCount ?? 1n,
        byteSize: footprint?.byteSize ?? 1_024n,
        merkleLeafCount: Number(footprint?.merkleLeafCount ?? 8),
        minted: 1n, endEpoch: 1n, tokenAmount: 0n, isImmutable: false,
      };
    };
  }
  internals.syncExactKnowledgeAssetsFromPeerDetailed = async (
    peerId,
    _contextGraphId,
    selection,
    requestOptions,
  ) => {
    const uals = 'kind' in selection ? exactAssetUalsForSelection(selection) : selection;
    requestOptions?.onWorkStarted?.();
    activeFetches += 1;
    maxActiveFetches = Math.max(maxActiveFetches, activeFetches);
    try {
      const requested = uals.map((ual) => {
        const target = targetsByUal.get(ual);
        if (!target) throw new Error(`unexpected UAL ${ual}`);
        return target;
      });
      fetched.push({ peerId, uals: [...uals] });
      const answer = await options.onFetch(
        peerId,
        requested,
        recovered,
        requestOptions?.signal,
      );
      const disposition = typeof answer === 'string' ? answer : answer.disposition;
      return {
        admission: 'work-started',
        result: {
          fetchedDataTriples: disposition === 'found' ? requested.length : 0,
          fetchedMetaTriples: disposition === 'found' ? requested.length * 8 : 0,
          insertedTriples: disposition === 'found' ? requested.length * 9 : 0,
          failedPeers: disposition === 'incomplete' ? 1 : 0,
          failedPhases: 0,
          deferredBackpressure: 0,
        },
        disposition,
        ...(typeof answer === 'string' ? {} : answer),
      };
    } finally {
      activeFetches -= 1;
    }
  };
  internals.reconcileChainOrdinal = async (
    localCgId,
    onChainCgId,
    ordinal,
    _headBlock,
    _reconcileOptions,
  ) => recovered.has(ordinal)
    // The agent's own look forgets an asset that it finds here.
    ? (agent.clearVmReconcileRotationStateForSlot(localCgId, onChainCgId, ordinal), { status: 'reconciled', blockNumber: 100 })
    : {
        status: 'pending',
        recovery: {
          ...targets[ordinal]!,
        },
      };

  return {
    agent,
    chainAdapter,
    contextGraphId,
    internals,
    targets,
    fetched,
    recovered,
    maxActiveFetches: () => maxActiveFetches,
    run: () => internals.recoverVmReconcileBatch(
      options.localCgId,
      contextGraphId,
      targets,
      100,
      () => true,
    ),
  };
}
