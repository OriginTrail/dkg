import type { GraphOwnedRecoveryInput } from './requester/graph-owned-recovery.js';
import { recoveryActionDiagnostics, exactRecoveryActionOutcome, type DurableRecoveryDiagnostics, type ExactRecoveryActionOutcome } from './durable-recovery-action.js';
import { accountDurableRecoveryAction, type DurableRecoveryAccounting, type MutableDurableRecoveryPeerHealth } from './durable-recovery-peer-health.js';
import type { DurableRecoverySlice } from './durable-recovery-round.js';
import type { DurableSyncAdmissionOutcome } from './requester/admission-boundary.js';
import { HeldAssetsConfirmationRun, type MissingDurableAsset } from './requester/durable-data-holdings.js';
import type { DurableSyncResult } from '../dkg-agent-types.js';
import {
  createDurableSyncAccumulator,
  createFailedPeerDurableSyncResult,
  createIncompleteDurableSyncResult,
  recordDurableSyncDiagnostics,
} from './durable-progress.js';
import {
  getSyncCheckpointKey,
  type DurableManifestDigest,
  type SyncCheckpointStore,
} from './checkpoint/state.js';
import {
  DurableRecoveryCoordinator,
  classifyDurableRecoverySlice,
  rankDurableRecoveryPeers,
  selectCanonicalDurableRecoveryManifest,
  type DurableRecoveryContinuationOutcome,
  type DurableRecoveryOwnerControl,
  type DurableRecoveryPeerCandidate,
  type DurableRecoveryPeerHealth,
} from './durable-recovery-coordinator.js';
import { deleteSyncPageCheckpoint } from './requester/page-fetch.js';
import type { DurableMetaContinuation } from './requester/durable-sync.js';
import { DurableGraphResumePolicy } from './durable-recovery-boundary-seed.js';
import { DurableRecoveryFetchPolicy, type DurableRecoveryAction } from './durable-recovery-fetch-policy.js';
import { DurableRecoveryTurns, type DurableRecoveryRetry } from './durable-recovery-turns.js';
import { syncProgressUsage } from '@origintrail-official/dkg-core';

/**
 * `deferred`: a slice found no free local sync slot. The round ended there, tried
 * no other peer and charged no peer; the runner retries the graph in its turn.
 */
export type DurableRecoveryExecutionOutcome = DurableRecoveryContinuationOutcome | 'deferred';

export interface DurableRecoveryExecution {
  readonly outcome: DurableRecoveryExecutionOutcome;
  readonly result: DurableSyncResult;
  readonly peerResults: readonly DurableRecoveryPeerExecution[];
  readonly slices: number;
  readonly peerId?: string;
  readonly manifestDigest?: DurableManifestDigest;
  readonly safeOffset: number;
}

export interface DurableRecoveryPeerExecution {
  readonly peerId: string;
  readonly result: DurableSyncResult;
}

export interface DurableRecoveryRunOptions {
  readonly candidatePeerIds?: readonly string[];
  readonly restrictToCandidatePeerIds?: boolean;
  readonly candidatesAreSyncCapable?: boolean;
}

export interface DurableRecoveryRunnerDependencies {
  readonly checkpointStore: SyncCheckpointStore;
  isRunning(): boolean;
  resolvePreferredPeerId(): Promise<string | undefined>;
  connectRequestedPeer(peerId: string): Promise<void>;
  primeConnections(): Promise<void>;
  liveConnectionPeerIds(): string[];
  /**
   * Whether the peer's identity probe is in its retry backoff. A round leaves a
   * requested peer that is in backoff when the round starts out, with no
   * connect or admission attempt, and asks again once the window has ended.
   * Every other peer goes to `admitPeer`. Without it, every peer is asked.
   */
  isAdmissionBackedOff?(peerId: string): boolean;
  admitPeer(peerId: string): Promise<boolean>;
  isPrivateContextGraph(): Promise<boolean>;
  orderPeerIds(
    peerIds: readonly string[],
    preferredPeerId: string | undefined,
    privateOnly: boolean,
  ): string[];
  isSyncCapable(peerId: string): Promise<boolean>;
  executeSlice(
    peerId: string,
    recovery: GraphOwnedRecoveryInput,
  ): Promise<DurableRecoverySlice>;
  /**
   * Fetch a selection with one exact request and report its disposition separately
   * from diagnostics. Without it, rounds pull the full graph.
   */
  executeExactSlice?(
    peerId: string,
    assetUals: readonly string[],
  ): Promise<ExactRecoveryActionOutcome>;
  logDebug(message: string): void;
  logInfo(message: string): void;
  logWarn(message: string): void;
  /** The node's current stop signal: an owner waiting for its next turn stops waiting when it fires. */
  stopSignal?(): AbortSignal | undefined;
  /** Whether the node's sync admission would take a slice of this graph now. A read: nothing is claimed. */
  admissionAvailable?(): boolean;
  /** Whether the node still recovers this graph (its sync scope). The runner retries no graph that left it. */
  inRecoveryScope?(): boolean;
}

const PROGRESS_COUNTERS = [
  'insertedTriples',
  'fetchedMetaTriples',
  'fetchedDataTriples',
  'insertedMetaTriples',
  'insertedDataTriples',
  'bytesReceived',
  'resumedPhases',
  'completedPhases',
  'checkpointAdvances',
  'emptyResponses',
  'metaOnlyResponses',
  'verifiedPrivateOnlyResponses',
  'verifiedHeldAssets',
] as const satisfies readonly (keyof DurableSyncResult)[];

type ProgressTotals = Record<typeof PROGRESS_COUNTERS[number], number>;

function createProgressTotals(): ProgressTotals {
  return Object.fromEntries(PROGRESS_COUNTERS.map((key) => [key, 0])) as ProgressTotals;
}

function accumulateProgress(totals: ProgressTotals, result: DurableRecoveryDiagnostics): void {
  for (const key of PROGRESS_COUNTERS) totals[key] += result[key] ?? 0;
}

function withProgressTotals(
  result: DurableRecoveryDiagnostics,
  totals: ProgressTotals,
): DurableRecoveryDiagnostics {
  return { ...result, ...totals };
}

type MutablePeerExecution = {
  diagnostics: DurableRecoveryDiagnostics;
  progressTotals: ProgressTotals;
};

/**
 * The answer for a graph that waits for a sync slot: no slice ran. A caller that
 * reads results per peer finds the deferral on the first peer it offered.
 */
function deferredExecution(options: DurableRecoveryRunOptions | undefined): DurableRecoveryExecution {
  const result = { ...createIncompleteDurableSyncResult(), deferredBackpressure: 1 };
  const peerId = options?.candidatePeerIds?.[0];
  return { outcome: 'deferred', result, peerResults: peerId === undefined ? [] : [{ peerId, result }], slices: 0, safeOffset: 0 };
}

interface RecoveryActionOutcome {
  readonly diagnostics: DurableRecoveryDiagnostics;
  readonly next: 'terminal' | 'continue' | 'next-peer' | 'deferred';
  readonly accounting: DurableRecoveryAccounting;
  /** The action worked with its peer or failed at it. False when this node did not start it. */
  readonly peerAsked: boolean;
}

const peerWasAsked = (admission: DurableSyncAdmissionOutcome, result: DurableRecoveryDiagnostics): boolean => (
  admission === 'work-started' || (result.failedPeers ?? 0) > 0
);

/** What one recovery attempt tells the `sync_progress` line about its graph, from the outcomes of its actions. */
class RecoveryAttemptProgress {
  /** What came of the last peer asked. Before one is asked, the attempt says nothing about the graph. */
  private lastPeer: 'none' | 'answered' | 'failed' = 'none';

  constructor(private readonly contextGraphId: string, private readonly inScope: (() => boolean) | undefined) {}

  actionEnded({ diagnostics, next, accounting, peerAsked }: RecoveryActionOutcome): void {
    // Unchanged is no verdict: the same peer is asked again.
    if (peerAsked && accounting !== 'unchanged') this.lastPeer = accounting === 'failure' ? 'failed' : 'answered';
    if (next === 'terminal') {
      syncProgressUsage.recordRecoveryReached(this.contextGraphId, (diagnostics.emptyResponses ?? 0) > 0);
    } else if (this.lastPeer !== 'none') {
      syncProgressUsage.recordRecoveryShort(this.contextGraphId, false, this.inScope);
    }
  }

  attemptEnded(outcome: DurableRecoveryExecutionOutcome): void {
    if (outcome === 'terminal') return;
    // A wait for a sync slot says nothing about the graph; a peer that failed right before it does.
    if (outcome === 'deferred' ? this.lastPeer === 'failed' : this.lastPeer !== 'none') {
      syncProgressUsage.recordRecoveryShort(this.contextGraphId, true, this.inScope);
    }
  }
}

/** Owns graph-level recovery single-flight, peer health, ranking, continuation and turns at the sync slots. */
export class DurableRecoveryRunner {
  private readonly coordinator = new DurableRecoveryCoordinator<DurableRecoveryExecution>();

  private readonly healthByGraphPeer = new Map<string, MutableDurableRecoveryPeerHealth>();

  private readonly resumePolicies = new Map<string, DurableGraphResumePolicy>();

  private metaScopeSequence = 0;

  private readonly turns: DurableRecoveryTurns;

  constructor(options: { readonly turns?: DurableRecoveryTurns } = {}) {
    this.turns = options.turns ?? new DurableRecoveryTurns();
  }

  run(input: {
    readonly contextGraphId: string;
    readonly options?: DurableRecoveryRunOptions;
    readonly dependencies: DurableRecoveryRunnerDependencies;
  }): Promise<DurableRecoveryExecution> {
    const { contextGraphId, dependencies } = input;
    const retry: DurableRecoveryRetry = {
      run: () => queueMicrotask(() => {
        // Ownership is already released. A microtask bounds the stack when skipped graphs
        // immediately hand their turn to the next waiter, without a macrotask delay.
        // An unsubscribed graph is not retried: its turn ends here and it leaves the line.
        if (dependencies.inRecoveryScope?.() === false) {
          this.turns.roundEnded(contextGraphId);
          return;
        }
        this.run(input).catch((error: unknown) => dependencies.logWarn(
          `Durable recovery retry for "${contextGraphId}" failed: ${error instanceof Error ? error.message : String(error)}`,
        ));
      }),
      admissible: () => dependencies.admissionAvailable?.() ?? true,
    };
    if (this.turns.isDeferred(contextGraphId)) {
      // The graph waits for a sync slot and the runner retries it: answer at once, without a round.
      this.turns.setRetry(contextGraphId, retry);
      syncProgressUsage.recordDurableDeferral(contextGraphId);
      return Promise.resolve(deferredExecution(input.options));
    }
    return this.coordinator.join({
      contextGraphId,
      runOwner: owner => this.runOwner(contextGraphId, input.options ?? {}, owner, dependencies, retry),
      onOwnerSettled: () => this.turns.roundEnded(contextGraphId),
    });
  }

  private healthFor(
    contextGraphId: string,
    peerId: string,
  ): MutableDurableRecoveryPeerHealth {
    const key = `${contextGraphId}\0${peerId}`;
    let health = this.healthByGraphPeer.get(key);
    if (!health) {
      health = {
        attempts: 0,
        successfulSlices: 0,
        recentTimeouts: 0,
        recentTransportResets: 0,
      };
      this.healthByGraphPeer.set(key, health);
    }
    return health;
  }

  private createMetaContinuation(): DurableMetaContinuation {
    this.metaScopeSequence += 1;
    return {
      requesterScope: `durable-recovery-meta:${this.metaScopeSequence}`,
    };
  }

  private async runOwner(
    contextGraphId: string,
    options: DurableRecoveryRunOptions,
    owner: DurableRecoveryOwnerControl,
    deps: DurableRecoveryRunnerDependencies,
    retry: DurableRecoveryRetry,
  ): Promise<DurableRecoveryExecution> {
    const progressTotals = createProgressTotals();
    const attemptedWithoutProgress = new Set<string>();
    const incompatiblePeers = new Set<string>();
    let policy = this.resumePolicies.get(contextGraphId);
    if (!policy) {
      policy = new DurableGraphResumePolicy();
      this.resumePolicies.set(contextGraphId, policy);
    }
    const resume = policy.startRun(deps.checkpointStore);
    const fetchPolicy = new DurableRecoveryFetchPolicy();
    const confirmation = new HeldAssetsConfirmationRun();
    let slices = 0;
    const progress = new RecoveryAttemptProgress(contextGraphId, deps.inRecoveryScope);
    let lastPeerId: string | undefined;
    let lastDiagnostics = recoveryActionDiagnostics(createIncompleteDurableSyncResult());
    let safeOffset = 0;
    const peerExecutions = new Map<string, MutablePeerExecution>();
    const metaContinuations = new Map<string, DurableMetaContinuation>();

    const recordPeerSlice = (peerId: string, diagnostics: DurableRecoveryDiagnostics): void => {
      let execution = peerExecutions.get(peerId);
      if (!execution) {
        execution = { diagnostics, progressTotals: createProgressTotals() };
        peerExecutions.set(peerId, execution);
      }
      execution.diagnostics = diagnostics;
      accumulateProgress(execution.progressTotals, diagnostics);
    };

    const finish = (
      outcome: DurableRecoveryExecutionOutcome,
    ): DurableRecoveryExecution => {
      owner.settle();
      progress.attemptEnded(outcome);
      for (const continuation of metaContinuations.values()) {
        if (continuation.state) {
          deleteSyncPageCheckpoint(deps.checkpointStore, continuation.state.checkpointKey);
          continuation.state = undefined;
        }
      }
      const peers = [...peerExecutions].map(([peerId, execution]) => ({
        peerId, diagnostics: withProgressTotals(execution.diagnostics, execution.progressTotals),
      }));
      let diagnostics = withProgressTotals(lastDiagnostics, progressTotals);
      if (outcome !== 'terminal' && peers.length > 1) {
        const accumulator = createDurableSyncAccumulator();
        for (const peer of peers) {
          recordDurableSyncDiagnostics(accumulator, peer.diagnostics);
        }
        diagnostics = accumulator.diagnosticsSnapshot();
      }
      // An owner that stopped waiting for its next turn is deferred by local backpressure too, on its last peer as well.
      const deferred = <T extends DurableRecoveryDiagnostics>(value: T): T => (
        { ...value, deferredBackpressure: Math.max(1, value.deferredBackpressure ?? 0) }
      );
      if (outcome === 'deferred') diagnostics = deferred(diagnostics);
      return {
        outcome,
        result: { ...diagnostics, complete: outcome === 'terminal' },
        peerResults: peers.map(({ peerId, diagnostics }) => ({ peerId,
          result: { ...(outcome === 'deferred' && peerId === lastPeerId ? deferred(diagnostics) : diagnostics),
            complete: outcome === 'terminal' && peerId === lastPeerId } })),
        slices,
        ...(lastPeerId ? { peerId: lastPeerId } : {}),
        ...(owner.manifestDigest ? { manifestDigest: owner.manifestDigest } : {}),
        safeOffset,
      };
    };

    const discoverRankedCandidates = async (): Promise<Array<
    DurableRecoveryPeerCandidate<string>
    >> => {
      const preferredPeerId = await deps.resolvePreferredPeerId().catch(() => undefined);
      const requestedPeerIds = [...new Set(options.restrictToCandidatePeerIds
        ? (options.candidatePeerIds ?? [])
        : [
            ...(preferredPeerId ? [preferredPeerId] : []),
            ...(options.candidatePeerIds ?? []),
          ])];
      // Requested peers in probe backoff when the round starts sit it out:
      // their failed probe was logged once, and asking would only repeat a skip.
      const backedOff = new Set(requestedPeerIds.filter((peerId) => deps.isAdmissionBackedOff?.(peerId) === true));
      for (const peerId of backedOff) syncProgressUsage.recordPeerSkip(peerId);
      for (const peerId of requestedPeerIds) {
        if (backedOff.has(peerId)) continue;
        try {
          await deps.connectRequestedPeer(peerId);
        } catch (error) {
          deps.logDebug(
            `Durable recovery peer ${peerId.slice(-8)} is not currently connectable for "${contextGraphId}": ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      if (!options.restrictToCandidatePeerIds) {
        await deps.primeConnections().catch(() => undefined);
      }

      let liveConnectionPeerIds: string[] = [];
      if (!options.restrictToCandidatePeerIds) {
        try {
          liveConnectionPeerIds = deps.liveConnectionPeerIds();
        } catch {
          // The caller-supplied triggering peer remains a valid candidate even
          // when an embedder's live-connection facade is unavailable.
        }
      }
      const connectedPeerIds = options.restrictToCandidatePeerIds
        ? requestedPeerIds
        : [...new Set([...requestedPeerIds, ...liveConnectionPeerIds])];
      const admittedPeerIds: string[] = [];
      for (const peerId of connectedPeerIds) {
        if (!backedOff.has(peerId) && await deps.admitPeer(peerId)) admittedPeerIds.push(peerId);
      }
      const privateOnly = await deps.isPrivateContextGraph().catch(() => false);
      const discoveryOrdered = options.restrictToCandidatePeerIds
        ? admittedPeerIds
        : deps.orderPeerIds(admittedPeerIds, preferredPeerId, privateOnly);

      const capable: string[] = [];
      const preProvenPeerIds = new Set(options.candidatePeerIds ?? []);
      for (const peerId of discoveryOrdered) {
        if (
          (options.candidatesAreSyncCapable && preProvenPeerIds.has(peerId))
          || await deps.isSyncCapable(peerId)
        ) capable.push(peerId);
      }
      const candidates = capable.map((peerId, discoveryRank) => ({
        peer: peerId,
        peerId,
        checkpoint: deps.checkpointStore.get(getSyncCheckpointKey(
          peerId,
          contextGraphId,
          false,
          'data',
        )),
        health: this.healthFor(contextGraphId, peerId) as DurableRecoveryPeerHealth,
        discoveryRank,
      }));
      const canonicalManifestDigest = owner.manifestDigest
        ?? selectCanonicalDurableRecoveryManifest(candidates);
      if (canonicalManifestDigest) owner.bindManifest(canonicalManifestDigest);
      resume.discover(candidates.map(candidate => ({ checkpoint: candidate.checkpoint,
        checkpointKey: getSyncCheckpointKey(candidate.peerId, contextGraphId, false, 'data') })));
      return rankDurableRecoveryPeers(candidates, canonicalManifestDigest);
    };

    type RoundStep =
      | { readonly kind: 'missing-assets'; readonly batches: readonly (readonly MissingDurableAsset[])[] }
      | { readonly kind: DurableRecoveryContinuationOutcome };
    // No free local sync slot: the slice never started, so it says nothing about the peer.
    const deferredAction = (diagnostics: DurableRecoveryDiagnostics): RecoveryActionOutcome => (
      { diagnostics, next: 'deferred', accounting: 'unchanged', peerAsked: false }
    );
    const failedSlice = (peerId: string, error: unknown): DurableSyncResult => {
      deps.logWarn(`Durable recovery slice ${slices} for "${contextGraphId}" from ${peerId.slice(-8)} failed: ${error instanceof Error ? error.message : String(error)}`);
      return createFailedPeerDurableSyncResult();
    };

    const executeExactAction = async (action: Extract<DurableRecoveryAction, { kind: 'exact-batch' }>): Promise<RecoveryActionOutcome> => {
      let exact: ExactRecoveryActionOutcome;
      try { exact = await deps.executeExactSlice!(action.peerId, action.assets.map(asset => asset.ual)); }
      catch (error) { exact = exactRecoveryActionOutcome(failedSlice(action.peerId, error), true, 'not-started'); }
      if (exact.admission === 'local-admission-deferred') return deferredAction(exact.diagnostics);
      const selectionComplete = exact.selection === 'complete';
      fetchPolicy.recordExact(selectionComplete);
      if (selectionComplete) {
        attemptedWithoutProgress.clear();
      } else {
        deps.logWarn(`Durable recovery for "${contextGraphId}" did not store ${action.assets.length} missing asset(s) from ${action.peerId.slice(-8)} with an exact request; continuing with full-graph rounds`);
      }
      return { diagnostics: exact.diagnostics, next: 'continue', accounting: selectionComplete ? 'success' : 'failure',
        peerAsked: peerWasAsked(exact.admission, exact.diagnostics) };
    };

    const executeGraphAction = async (action: Extract<DurableRecoveryAction, { kind: 'graph-round' }>): Promise<RecoveryActionOutcome> => {
      const checkpointKey = getSyncCheckpointKey(
        action.peerId,
        contextGraphId,
        false,
        'data',
      );
      const seed = resume.seed(action.peerId, checkpointKey);
      if (seed?.kind === 'candidate') {
        deps.logInfo(`Durable recovery for "${contextGraphId}" offers ${action.peerId.slice(-8)} verified offset ${seed.boundary.offset}`);
      }
      const before = deps.checkpointStore.get(checkpointKey);
      let round: DurableRecoverySlice;
      try {
        let metaContinuation = metaContinuations.get(action.peerId);
        if (!metaContinuation) {
          metaContinuation = this.createMetaContinuation();
          metaContinuations.set(action.peerId, metaContinuation);
        }
        const recovery: GraphOwnedRecoveryInput = {
          meta: metaContinuation,
          holdings: fetchPolicy.holdings(deps.executeExactSlice !== undefined),
          boundary: seed?.kind === 'candidate' ? seed.boundary : undefined,
          confirmation,
        };
        round = await deps.executeSlice(action.peerId, recovery);
      } catch (error) {
        round = { result: failedSlice(action.peerId, error), decision: { strategy: 'not-started' }, admission: 'not-started' };
      }
      const result = round.result;
      if (round.admission === 'local-admission-deferred') return deferredAction(recoveryActionDiagnostics(result));
      const peerAsked = peerWasAsked(round.admission, result);
      const after = deps.checkpointStore.get(checkpointKey);
      resume.recordSlice({ peerId: action.peerId, checkpointKey, after,
        rejection: round.decision.resumeRejection, candidate: seed?.kind === 'candidate' ? seed.boundary : undefined });
      const manifestDigest = after?.manifestDigest ?? before?.manifestDigest;
      const checkpointOffset = after?.offset ?? before?.offset ?? 0;
      if (manifestDigest && manifestDigest !== owner.manifestDigest) {
        owner.bindManifest(manifestDigest);
        safeOffset = checkpointOffset;
      } else {
        safeOffset = Math.max(safeOffset, checkpointOffset);
      }

      const checkpointAdvanced = (after?.offset ?? 0) > (before?.offset ?? 0);
      const manifestRebound = after?.manifestDigest !== undefined
        && after.manifestDigest !== before?.manifestDigest
        && (after.offset ?? 0) > 0
        && after.manifestPrefixDigest !== undefined;
      const metadataContinuationAdvanced = (
        metaContinuations.get(action.peerId)?.state !== undefined
        && (result.checkpointAdvances ?? 0) > 0
      );
      // One step per slice, acted on in one place. A round that found this node holding the rest
      // of the generation and left the missing assets to the owner comes before the slice classes.
      const step: RoundStep = round.decision.strategy === 'exact-missing' && deps.executeExactSlice
        ? { kind: 'missing-assets', batches: round.decision.batches }
        : { kind: classifyDurableRecoverySlice({
          terminalPersisted: result.complete === true
            && (round.decision.strategy === 'legacy' || (after?.terminal === true
              && after.manifestDigest !== undefined && after.manifestPrefixDigest !== undefined)),
          checkpointAdvanced,
          manifestRebound,
          metadataContinuationAdvanced,
          deniedPhases: result.deniedPhases ?? 0,
          rejectedKcs: result.rejectedKcs ?? 0,
          dataRejectedMissingMeta: result.dataRejectedMissingMeta ?? 0,
        }) };
      if (step.kind !== 'terminal' && step.kind !== 'missing-assets' && result.complete === true) {
        deps.logWarn(
          `Durable recovery for "${contextGraphId}" refused an unpersisted terminal result from ${action.peerId.slice(-8)}`,
        );
      }
      switch (step.kind) {
        case 'missing-assets': {
          const stillMissing = fetchPolicy.queueMissing(action.peerId, step.batches);
          if (stillMissing > 0) {
            deps.logWarn(`Durable recovery for "${contextGraphId}" still lacks ${stillMissing} asset version(s) it fetched with exact requests; continuing with full-graph rounds`);
          } else {
            deps.logInfo(`Durable recovery for "${contextGraphId}" fetches ${step.batches.flat().length} missing asset(s) from ${action.peerId.slice(-8)} in ${step.batches.length} exact request(s)`);
          }
          // The next round confirms the generation is held, or pulls what is still missing.
          return { diagnostics: recoveryActionDiagnostics(result), next: 'continue', accounting: 'success', peerAsked };
        }
        case 'terminal':
          deps.logInfo(
            `Durable recovery for "${contextGraphId}" reached its terminal verified boundary after ${slices} slice(s) via ${action.peerId.slice(-8)}`,
          );
          return { diagnostics: recoveryActionDiagnostics(result), next: 'terminal', accounting: 'terminal', peerAsked };
        case 'partial-progress':
          fetchPolicy.recordRound(round.decision, checkpointAdvanced || manifestRebound);
          attemptedWithoutProgress.clear();
          incompatiblePeers.delete(action.peerId);
          deps.logInfo(
            `Durable recovery partial-progress for "${contextGraphId}" via ${action.peerId.slice(-8)}: safeOffset=${safeOffset}; scheduling one continuation after releasing admission`,
          );
          return { diagnostics: recoveryActionDiagnostics(result), next: 'continue', accounting: 'partial-progress', peerAsked };
        default:
          if (resume.retryRejectedSlice(action.peerId)) {
            // Its round discarded the checkpoint: retry the peer once, from its own state, without the boundary.
            return { diagnostics: recoveryActionDiagnostics(result), next: 'continue', accounting: 'unchanged', peerAsked };
          }
          attemptedWithoutProgress.add(action.peerId);
          if (step.kind === 'incompatible') incompatiblePeers.add(action.peerId);
          return { diagnostics: recoveryActionDiagnostics(result), next: 'next-peer', accounting: 'failure', peerAsked };
      }
    };

    for (;;) {
      if (!deps.isRunning()) return finish('no-progress');

      // Exact batches are actions of this same owner loop; their order is retained
      // across admission releases without a nested execution/bookkeeping loop.
      let action: DurableRecoveryAction | undefined = fetchPolicy.nextExact();
      if (!action) {
        const rankedCandidates = await discoverRankedCandidates();
        const candidate = rankedCandidates.find(({ peerId }) => !attemptedWithoutProgress.has(peerId));
        if (!candidate) {
          return finish(rankedCandidates.length > 0
            && rankedCandidates.every(({ peerId }) => incompatiblePeers.has(peerId)) ? 'incompatible' : 'no-progress');
        }
        action = { kind: 'graph-round', peerId: candidate.peerId };
      }

      slices += 1;
      lastPeerId = action.peerId;
      this.turns.sliceStarting(contextGraphId);
      const outcome = await (action.kind === 'exact-batch' ? executeExactAction(action) : executeGraphAction(action));
      progress.actionEnded(outcome);
      if (outcome.next === 'deferred') {
        // The round ends here: the next peer would meet the same busy slot. The graph waits its turn.
        this.turns.refused(contextGraphId, retry);
        lastDiagnostics = outcome.diagnostics;
        recordPeerSlice(action.peerId, lastDiagnostics);
        return finish('deferred');
      }
      this.turns.sliceRan(contextGraphId);
      const health = this.healthFor(contextGraphId, action.peerId);
      health.attempts += 1;
      accountDurableRecoveryAction(health, outcome.accounting, outcome.diagnostics);
      lastDiagnostics = outcome.diagnostics;
      accumulateProgress(progressTotals, lastDiagnostics);
      recordPeerSlice(action.peerId, lastDiagnostics);
      if (outcome.next === 'terminal') return finish('terminal');
      if (outcome.next === 'continue') {
        await owner.scheduleContinuation();
        // While graphs wait for a slot, take the next slice after them. A retained META prefix
        // is not held through the wait: its owner keeps the turn until META is complete.
        const metaRetained = [...metaContinuations.values()].some((continuation) => continuation.state !== undefined);
        if (!metaRetained && !await this.turns.handOver(contextGraphId, retry, deps.stopSignal?.())) return finish('deferred');
      }
    }
  }
}
