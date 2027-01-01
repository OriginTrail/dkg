import { addAttempts, type Counts } from './catchup-attempt-totals.js';
import type { GraphOwnedRecoveryInput } from './requester/graph-owned-recovery.js';
import {
  exactRecoveryActionOutcome, observationOf, recoveryActionDiagnostics, runRecoveryRequest,
  type DurableRecoveryDiagnostics, type ExactRecoveryActionOutcome, type RecoveryActionDecision, type RecoveryActionOutcome,
  type RecoveryObservation,
} from './durable-recovery-action.js';
import type { RecoveryAttemptObserver } from './durable-recovery-progress.js';
import { accountDurableRecoveryAction, type MutableDurableRecoveryPeerHealth } from './durable-recovery-peer-health.js';
import type { DurableRecoveryRoundOutcome } from './durable-recovery-round.js';
import type { DurableSyncAdmissionBoundary } from './requester/admission-boundary.js';
import { HeldAssetsConfirmationRun, type MissingDurableAsset } from './requester/durable-data-holdings.js';
import type { DurableSyncResult } from '../dkg-agent-types.js';
import {
  createDurableSyncAccumulator,
  createFailedPeerDurableSyncResult,
  createIncompleteDurableSyncResult, skippedDurableSync,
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
import { DurableDownloadWait } from './durable-download-wait.js';
import { DurableRecoveryTurns, type DurableRecoveryRetry, type DurableRecoveryTurnsClock } from './durable-recovery-turns.js';

/**
 * `deferred`: a slice found no free local sync slot. The round ended there, tried
 * no other peer and charged no peer; the runner retries the graph in its turn.
 */
export type DurableRecoveryExecutionOutcome = DurableRecoveryContinuationOutcome | 'deferred';

export interface DurableRecoveryExecution {
  readonly outcome: DurableRecoveryExecutionOutcome;
  /** A failed policy lookup stopped the owner. No peer is responsible for that failure. */
  readonly eligibilityFailed?: true;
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
  /**
   * An operator or a catch-up job waits for the answer. When the check of what this node holds
   * does not end soon, the graph is downloaded, instead of checking on for long or answering
   * that the graph is left as it is. This also holds for a recovery that runs already.
   */
  readonly callerWaits?: boolean;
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
  graphRoundRefusal?(): Promise<DurableSyncResult['notAttempted']>;
  /**
   * One round of the graph with a peer. Like the exact request below, it has local admission report to
   * the given boundary, the request's own: that alone says whether its work started or was put off,
   * also when it throws. A request whose work never started says nothing about the peer.
   */
  executeSlice(
    peerId: string,
    recovery: GraphOwnedRecoveryInput,
    admission: DurableSyncAdmissionBoundary,
  ): Promise<DurableRecoveryRoundOutcome>;
  /**
   * Fetch a selection with one exact request and report its disposition separately
   * from diagnostics. Without it, rounds pull the full graph.
   */
  executeExactSlice?(
    peerId: string,
    assetUals: readonly string[],
    admission: DurableSyncAdmissionBoundary,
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
  counts: Counts;
};

type LocalStop = { stop: 'local'; refusal: NonNullable<DurableSyncResult['notAttempted']>; eligibilityFailed?: true };
type Stop = LocalStop | { stop: 'incompatible' | 'no-progress' };
async function graphStop(contextGraphId: string, deps: DurableRecoveryRunnerDependencies): Promise<LocalStop | undefined> {
  try {
    const refusal = await deps.graphRoundRefusal?.();
    if (refusal || !deps.isRunning()) return { stop: 'local', refusal: refusal ?? true };
  } catch (error) {
    deps.logWarn(`Durable recovery eligibility for "${contextGraphId}" failed: ${error instanceof Error ? error.message : String(error)}`);
    return { stop: 'local', refusal: true, eligibilityFailed: true };
  }
}

/**
 * The answer for a graph that waits for a sync slot: no slice ran. A caller that
 * reads results per peer finds the deferral on the first peer it offered.
 */
function deferredExecution(options: DurableRecoveryRunOptions | undefined): DurableRecoveryExecution {
  const result = { ...createIncompleteDurableSyncResult(), deferredBackpressure: 1,
    recoveryAttempts: { attempts: 0, deferredBackpressure: 1 } };
  const peerId = options?.candidatePeerIds?.[0];
  return { outcome: 'deferred', result, peerResults: peerId === undefined ? [] : [{ peerId, result }], slices: 0, safeOffset: 0 };
}

/** Owns graph-level recovery single-flight, peer health, ranking, continuation and turns at the sync slots. */
export class DurableRecoveryRunner {
  private readonly coordinator = new DurableRecoveryCoordinator<DurableRecoveryExecution>();

  private readonly healthByGraphPeer = new Map<string, MutableDurableRecoveryPeerHealth>();

  private readonly resumePolicies = new Map<string, DurableGraphResumePolicy>();

  private readonly downloadWait = new DurableDownloadWait();

  /** Graphs whose running recovery has a caller that waits for its end. */
  private readonly awaited = new Set<string>();

  private metaScopeSequence = 0;

  /** @internal The scheduler, which the runner alone drives. Readable for the tests that watch the graphs in line. */
  readonly turns: DurableRecoveryTurns;

  /** Calls are numbered, so a slow eligibility read cannot put an older caller's inputs over a newer one's. */
  private lastCall = 0;

  private readonly retryCalls = new Map<string, number>();

  private readonly observer: RecoveryAttemptObserver | undefined;

  /** `observer` hears of what the runner and its scheduler do, if someone wants to. `clock` replaces the scheduler's own. */
  constructor(options: {
    readonly observer?: RecoveryAttemptObserver;
    readonly clock?: Partial<DurableRecoveryTurnsClock>;
  } = {}) {
    this.observer = options.observer;
    this.turns = new DurableRecoveryTurns(options.clock, (contextGraphId) => this.observer?.putOffAgain(contextGraphId));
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
    const call = ++this.lastCall;
    if (this.turns.isDeferred(contextGraphId)) {
      // Waiting for capacity is not a lease on the graph. Leave the
      // queued owner intact if today's caller no longer needs the lane.
      return graphStop(contextGraphId, dependencies).then(stop => {
        if (stop) return {
          outcome: 'no-progress' as const, result: skippedDurableSync(stop.refusal),
          ...(stop.eligibilityFailed ? { eligibilityFailed: true as const } : {}),
          peerResults: [], slices: 0, safeOffset: 0,
        };
        // The retry may have acquired the slot during the eligibility read.
        if (!this.turns.isDeferred(contextGraphId)) return this.run(input);
        const isLatestCall = call > (this.retryCalls.get(contextGraphId) ?? 0);
        if (isLatestCall) this.retryCalls.set(contextGraphId, call);
        this.turns.askedAgain(contextGraphId, isLatestCall ? retry : undefined);
        return deferredExecution(input.options);
      });
    }
    if (input.options?.callerWaits) this.awaited.add(contextGraphId);
    return this.coordinator.join({
      contextGraphId,
      runOwner: async (owner) => {
        const attempt = this.observer?.startAttempt(contextGraphId);
        let execution: DurableRecoveryExecution | undefined;
        try {
          execution = await this.runOwner(contextGraphId, input.options ?? {}, owner, dependencies, retry,
            (observation) => attempt?.actionEnded(observation));
          return execution;
        } finally { attempt?.attemptEnded(execution?.outcome); }
      },
      onOwnerSettled: () => { this.awaited.delete(contextGraphId); this.turns.roundEnded(contextGraphId); },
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
    observe: (observation: RecoveryObservation) => void,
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
    let lastPeerId: string | undefined;
    let lastDiagnostics = recoveryActionDiagnostics(createIncompleteDurableSyncResult());
    let safeOffset = 0;
    const peerExecutions = new Map<string, MutablePeerExecution>();
    const metaContinuations = new Map<string, DurableMetaContinuation>();

    const recordPeerSlice = (peerId: string, diagnostics: DurableRecoveryDiagnostics): void => {
      let execution = peerExecutions.get(peerId);
      if (!execution) {
        execution = { diagnostics, progressTotals: createProgressTotals(), counts: { attempts: 0 } };
        peerExecutions.set(peerId, execution);
      }
      addAttempts(execution.counts, diagnostics);
      execution.diagnostics = diagnostics;
      accumulateProgress(execution.progressTotals, diagnostics);
    };

    const finish = (
      exit: DurableRecoveryExecutionOutcome | LocalStop,
    ): DurableRecoveryExecution => {
      const local = typeof exit === 'string' ? undefined : exit;
      const outcome = typeof exit === 'string' ? exit : 'no-progress';
      const interrupted = local?.eligibilityFailed ? { eligibilityFailed: true as const } : {};
      owner.settle();
      for (const continuation of metaContinuations.values()) {
        if (continuation.state) {
          deleteSyncPageCheckpoint(deps.checkpointStore, continuation.state.checkpointKey);
          continuation.state = undefined;
        }
      }
      const peers = [...peerExecutions].map(([peerId, execution]) => ({
        peerId, counts: execution.counts, diagnostics: withProgressTotals(execution.diagnostics, execution.progressTotals),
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
      if (outcome === 'deferred') {
        diagnostics = deferred(diagnostics);
        // A refusal while waiting for the next admission does not start
        // a slice. Preserve that signal without inventing another fetch.
        const last = peerExecutions.get(lastPeerId ?? '');
        if (last && !last.diagnostics.deferredBackpressure) {
          last.counts.deferredBackpressure = (last.counts.deferredBackpressure ?? 0) + 1;
        }
      }
      // The combined answer is always the sum of the final per-peer counters.
      const counts: Counts = { attempts: 0 };
      for (const peer of peers) addAttempts(counts, peer.counts, peer.counts.attempts);
      return {
        outcome,
        // An ineligible continuation cannot erase evidence from slices that ran.
        ...interrupted,
        result: local && !slices ? skippedDurableSync(local.refusal)
          : { ...diagnostics, ...interrupted, complete: outcome === 'terminal',
              ...(counts.attempts !== 1 ? { recoveryAttempts: counts } : {}) },
        peerResults: peers.map(({ peerId, diagnostics, counts: perPeer }) => ({ peerId,
          result: { ...(outcome === 'deferred' && peerId === lastPeerId ? deferred(diagnostics) : diagnostics),
            ...(perPeer.attempts > 1 ? { recoveryAttempts: perPeer } : {}),
            ...interrupted, complete: outcome === 'terminal' && peerId === lastPeerId } })),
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
      for (const peerId of backedOff) this.observer?.peerSkipped(peerId);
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
      | { readonly kind: 'unchecked-assets'; readonly assets: number; readonly wait: boolean }
      | { readonly kind: DurableRecoveryContinuationOutcome };
    // No free local sync slot: the slice never started, so it says nothing about the peer.
    const deferred: RecoveryActionDecision = { next: 'deferred', accounting: 'unchanged' };
    const failedRequest = (peerId: string, error: unknown) => {
      deps.logWarn(`Durable recovery slice ${slices} for "${contextGraphId}" from ${peerId.slice(-8)} failed: ${error instanceof Error ? error.message : String(error)}`);
      return createFailedPeerDurableSyncResult();
    };

    const executeExactAction = async (action: Extract<DurableRecoveryAction, { kind: 'exact-batch' }>): Promise<RecoveryActionOutcome> => {
      const { result: { selection, diagnostics }, admission } = await runRecoveryRequest(
        (admission) => deps.executeExactSlice!(action.peerId, action.assets.map(asset => asset.ual), admission),
        (error) => exactRecoveryActionOutcome(failedRequest(action.peerId, error), false),
      );
      const ended = { admission, diagnostics };
      if (admission === 'local-admission-deferred') return { ...ended, ...deferred };
      const selectionComplete = selection === 'complete';
      fetchPolicy.recordExact(selectionComplete);
      if (selectionComplete) {
        attemptedWithoutProgress.clear();
      } else {
        deps.logWarn(`Durable recovery for "${contextGraphId}" did not store ${action.assets.length} missing asset(s) from ${action.peerId.slice(-8)} with an exact request; continuing with full-graph rounds`);
      }
      return { ...ended, next: 'continue', accounting: selectionComplete ? 'success' : 'failure' };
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
      const { result: round, admission } = await runRecoveryRequest(async (boundary) => {
        let metaContinuation = metaContinuations.get(action.peerId);
        if (!metaContinuation) {
          metaContinuation = this.createMetaContinuation();
          metaContinuations.set(action.peerId, metaContinuation);
        }
        const recovery: GraphOwnedRecoveryInput = {
          meta: metaContinuation,
          holdings: { ...fetchPolicy.holdings(deps.executeExactSlice !== undefined, this.downloadWait.confirmedGeneration(contextGraphId)),
            callerWaits: this.awaited.has(contextGraphId) },
          boundary: seed?.kind === 'candidate' ? seed.boundary : undefined,
          confirmation,
        };
        return deps.executeSlice(action.peerId, recovery, boundary);
      },
      // A round that threw may still have moved the checkpoint, so it is judged like any other.
      (error): DurableRecoveryRoundOutcome => (
        { result: failedRequest(action.peerId, error), decision: { strategy: 'not-started' } }));
      const { result } = round;
      const ended = { admission, diagnostics: recoveryActionDiagnostics(result) };
      if (admission === 'local-admission-deferred') return { ...ended, ...deferred };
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
      fetchPolicy.recordDecision(round.decision);
      const step: RoundStep = round.decision.strategy === 'exact-missing' && round.decision.unchecked && round.decision.batches.length === 0
        ? { kind: 'unchecked-assets', ...round.decision.unchecked }
        : round.decision.strategy === 'exact-missing' && deps.executeExactSlice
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
      if (step.kind !== 'terminal' && step.kind !== 'missing-assets' && step.kind !== 'unchecked-assets' && result.complete === true) {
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
          return { ...ended, next: 'continue', accounting: 'success' };
        }
        case 'unchecked-assets': {
          // A caller that came while this slice ran gets the full download with the next one.
          const wait = step.wait && !this.awaited.has(contextGraphId);
          // No peer is responsible for a slow store, and another peer would not make it faster.
          deps.logInfo(`Durable recovery for "${contextGraphId}" knows of no missing asset and has ${step.assets} left to check; ${
            wait ? 'a full download just found the graph stored, so the next recovery checks again' : 'checking on'}`);
          if (!wait) attemptedWithoutProgress.clear();
          return { ...ended, next: wait ? 'wait' : 'continue', accounting: 'unchanged' };
        }
        case 'terminal':
          this.downloadWait.recordCompleted(contextGraphId, { undecided: fetchPolicy.fetchedUndecided && round.decision.strategy !== 'held',
            insertedDataTriples: progressTotals.insertedDataTriples + (result.insertedDataTriples ?? 0), generation: owner.manifestDigest });
          deps.logInfo(
            `Durable recovery for "${contextGraphId}" reached its terminal verified boundary after ${slices} slice(s) via ${action.peerId.slice(-8)}`,
          );
          return {
            ...ended, next: 'terminal', accounting: 'terminal', boundary: (result.emptyResponses ?? 0) > 0 ? 'empty' : 'complete',
          };
        case 'partial-progress':
          fetchPolicy.recordRound(round.decision, checkpointAdvanced || manifestRebound);
          attemptedWithoutProgress.clear();
          incompatiblePeers.delete(action.peerId);
          deps.logInfo(
            `Durable recovery partial-progress for "${contextGraphId}" via ${action.peerId.slice(-8)}: safeOffset=${safeOffset}; scheduling one continuation after releasing admission`,
          );
          return { ...ended, next: 'continue', accounting: 'partial-progress' };
        default:
          if (resume.retryRejectedSlice(action.peerId)) {
            // Its round discarded the checkpoint: retry the peer once, from its own state, without the boundary.
            return { ...ended, next: 'continue', accounting: 'unchanged' };
          }
          attemptedWithoutProgress.add(action.peerId);
          if (step.kind === 'incompatible') incompatiblePeers.add(action.peerId);
          return { ...ended, next: 'next-peer', accounting: 'failure' };
      }
    };

    // Discovery may await connections and admission. Check before those effects,
    // then revalidate immediately before dispatch. Exact actions keep their own policy.
    const selectAction = async (): Promise<DurableRecoveryAction | Stop> => {
      const exact = fetchPolicy.nextExact();
      if (exact) return exact;
      const beforeDiscovery = await graphStop(contextGraphId, deps);
      if (beforeDiscovery) return beforeDiscovery;
      const ranked = await discoverRankedCandidates();
      const candidate = ranked.find(({ peerId }) => !attemptedWithoutProgress.has(peerId));
      if (!candidate) return { stop: ranked.length && ranked.every(({ peerId }) => incompatiblePeers.has(peerId))
        ? 'incompatible' : 'no-progress' };
      return await graphStop(contextGraphId, deps) ?? { kind: 'graph-round', peerId: candidate.peerId };
    };

    for (;;) {
      if (!deps.isRunning()) return finish({ stop: 'local', refusal: true });
      const action = await selectAction();
      if ('stop' in action) return finish(action.stop === 'local' ? action : action.stop);
      if (!deps.isRunning()) return finish({ stop: 'local', refusal: true });
      slices += 1;
      lastPeerId = action.peerId;
      this.turns.sliceStarting(contextGraphId);
      const outcome = await (action.kind === 'exact-batch' ? executeExactAction(action) : executeGraphAction(action));
      observe(observationOf(outcome));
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
      if (outcome.next === 'wait') return finish({ stop: 'local', refusal: true });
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
