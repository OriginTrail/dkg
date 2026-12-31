// SPDX-License-Identifier: Apache-2.0
import type { GraphScopedDurableManifestPlan, GraphScopedDescriptor } from '../durable-integrity.js';
import type { VerifiedDurableBoundary } from '../durable-recovery-boundary-seed.js';
import type { GraphOwnedRecoveryContext } from './graph-owned-recovery.js';
import type { DurableGraphSettlementGuard } from './durable-prefix-proof.js';
import type { DurableSyncContext } from './durable-sync.js';
import { HeldGenerationNotCurrentError, planDurableDataFromHoldings, type DurableDataStrategy, type FullRoundContinuation } from './durable-data-holdings.js';

type HoldingsPhaseContext = Pick<DurableSyncContext, 'ctx' | 'signal' | 'logWarn'>;

export type PreparedDurableDataStrategy = DurableDataStrategy<{
  readonly manifest: GraphScopedDurableManifestPlan;
  readonly descriptors: readonly GraphScopedDescriptor[];
}, {
  readonly continuation: FullRoundContinuation;
  readonly boundary?: VerifiedDurableBoundary;
}>;

/** Select a DATA plan using evidence borrowed from the graph settlement scope. */
export async function prepareDurableHoldingsPhase(input: {
  readonly context: HoldingsPhaseContext;
  readonly contextGraphId: string;
  readonly manifest: GraphScopedDurableManifestPlan | null;
  readonly recovery: GraphOwnedRecoveryContext;
  readonly settlement: Pick<DurableGraphSettlementGuard, 'proveHoldings' | 'assertCurrent'>;
}): Promise<PreparedDurableDataStrategy> {
  const { context, contextGraphId, manifest, recovery, settlement } = input;
  const { held, holdings } = recovery;
  context.signal?.throwIfAborted();
  if (!manifest || !held || holdings.skipHoldingsPreflight) return { kind: 'full', held: 0, continuation: 'full-graph' };
  /** The check says nothing about these assets. Neither do they become missing by that. */
  const undecided = (assets: number, wait: boolean): PreparedDurableDataStrategy => ({
    kind: 'fetch-missing', held: manifest.descriptors.length - assets, batches: [], rows: 0,
    unchecked: { assets, wait }, manifest, descriptors: [] });
  // A full download just found every asset of this very generation stored, and the check has no result at all.
  const nothingKnown = (continuation: FullRoundContinuation): PreparedDurableDataStrategy =>
    !holdings.callerWaits && holdings.confirmedByDownload === manifest.manifestDigest ? undecided(manifest.descriptors.length, true)
      : { kind: 'full', held: 0, continuation };
  let knownMissing = false;
  try {
    const proof = await settlement.proveHoldings(manifest, context.signal, holdings.callerWaits);
    if (!proof) return nothingKnown('holdings-undecided');
    const { unfinished } = proof;
    const plan = planDurableDataFromHoldings(manifest, proof.held, holdings.ownerFetchesMissingAssets === true,
      undefined, unfinished?.assets);
    knownMissing = plan.kind === 'fetch-missing';
    if (unfinished && plan.kind !== 'full') {
      // Only the round that finds every asset settles the graph and asks the chain about the held ones.
      settlement.assertCurrent();
      // Only reading every asset would find all lost rows. On such a store, one download brings them back sooner.
      // Whoever waits for the answer does not wait for a long check either.
      if (unfinished.lostContent || holdings.callerWaits) return { kind: 'full', held: 0, continuation: 'holdings-undecided' };
      if (plan.kind === 'fetch-missing') return { ...plan, manifest, descriptors: [] };
      const left = unfinished.assets.size;
      if (unfinished.contentReads > 0 && left < (holdings.uncheckedBefore ?? Number.POSITIVE_INFINITY)) return undecided(left, false);
      // All metadata names this generation, so the wait also holds when the peer's generation is a newer one.
      return holdings.confirmedByDownload === undefined
        ? { kind: 'full', held: manifest.descriptors.length - left, continuation: 'holdings-undecided' } : undecided(left, true);
    }
    // Full DATA rounds authenticate every fetched asset; only shortcuts need held-copy chain evidence.
    if (plan.kind !== 'full') await held.confirmCurrent({
      contextGraphId, descriptors: manifest.descriptors, signal: context.signal,
    }, proof.held, { reuseIntermediateConfirmations: plan.kind === 'fetch-missing' });
    settlement.assertCurrent();
    if (plan.kind === 'full') return { ...plan, continuation: 'full-graph' };
    await proof.reconcile?.(context.ctx);
    settlement.assertCurrent();
    const descriptors = manifest.descriptors.filter(copy => proof.held.has(copy.ual));
    return { ...plan, manifest, descriptors };
  } catch (error) {
    context.signal?.throwIfAborted();
    // Invalidated content or ownership must fail the round, even when another preflight operation also failed.
    settlement.assertCurrent();
    if (error instanceof HeldGenerationNotCurrentError || (error instanceof Error && error.name === 'AbortError')) throw error;
    // Assets known to be missing do not wait until the chain confirms the held ones.
    const strategy: PreparedDurableDataStrategy = knownMissing
      ? { kind: 'full', held: 0, continuation: 'reconsider-holdings' } : nothingKnown('reconsider-holdings');
    context.logWarn(context.ctx, `Could not establish held content for "${contextGraphId}"; ${strategy.kind === 'full' ? 'fetching the graph'
      : 'a full download just found it stored, so it is checked again later'}: ${String(error)}`);
    return strategy;
  }
}
