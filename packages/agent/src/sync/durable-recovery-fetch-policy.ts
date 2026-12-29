// SPDX-License-Identifier: Apache-2.0
import type { DurableRecoveryRoundDecision } from './durable-recovery-round.js';
import type { MissingDurableAsset, DurableHoldingsOptions } from './requester/durable-data-holdings.js';

export type DurableRecoveryAction =
  | { readonly kind: 'graph-round'; readonly peerId: string }
  | { readonly kind: 'exact-batch'; readonly peerId: string; readonly assets: readonly MissingDurableAsset[] };

const versionOf = (asset: MissingDurableAsset) => `${asset.ual}\0${asset.assertionVersion}`;

/** Owns the ordered missing-asset work and the one-way fallback to full rounds. */
export class DurableRecoveryFetchPolicy {
  private pending: Extract<DurableRecoveryAction, { kind: 'exact-batch' }>[] = [];
  private readonly fetched = new Set<string>();
  private fullGraph = false;
  private unchecked: number | undefined;
  private undecided = false;

  /** A check without a result led to a full round of this recovery. */
  get fetchedUndecided(): boolean { return this.undecided; }

  holdings(exactAvailable: boolean, confirmedByDownload?: string): DurableHoldingsOptions {
    return { ownerFetchesMissingAssets: exactAvailable && !this.fullGraph, skipHoldingsPreflight: this.fullGraph,
      uncheckedBefore: this.unchecked, confirmedByDownload };
  }

  nextExact(): Extract<DurableRecoveryAction, { kind: 'exact-batch' }> | undefined {
    const action = this.pending.shift();
    if (action) for (const asset of action.assets) this.fetched.add(versionOf(asset));
    return action;
  }

  queueMissing(peerId: string, batches: readonly (readonly MissingDurableAsset[])[]): number {
    const repeated = batches.flat().filter(asset => this.fetched.has(versionOf(asset))).length;
    if (repeated > 0) this.useFullGraph();
    else this.pending = batches.map(assets => ({ kind: 'exact-batch', peerId, assets }));
    return repeated;
  }

  /** Every graph round, whatever became of it. */
  recordDecision(decision: DurableRecoveryRoundDecision): void {
    // The next check also has to read what is fetched now.
    if (decision.strategy === 'exact-missing') this.unchecked = decision.unchecked && decision.unchecked.assets + decision.batches.flat().length;
    if (decision.strategy === 'full' && decision.continuation !== 'full-graph') this.undecided = true;
  }

  recordRound(decision: DurableRecoveryRoundDecision, advanced: boolean): void {
    if (advanced && decision.strategy === 'full' && decision.continuation !== 'reconsider-holdings') this.useFullGraph();
  }

  recordExact(complete: boolean): void {
    if (!complete) this.useFullGraph();
  }

  useFullGraph(): void {
    this.fullGraph = true;
    this.pending = [];
  }
}
