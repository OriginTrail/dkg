// SPDX-License-Identifier: Apache-2.0
import type { OperationContext } from '@origintrail-official/dkg-core';
import type { GraphScopedDescriptor } from '../durable-integrity.js';
import type { GraphScopedChainEvidence } from './graph-scoped-chain-views.js';
import type { HeldGraphScopedAssetsRequest } from './stored-graph-assets.js';

export type HeldAssetMembership = Pick<ReadonlySet<string>, 'has'> & {
  /** How many of the settled assets another context graph syncs. They are no copies held here. */
  readonly elsewhere?: number;
};

/** Acquired content ownership remains live until the requester settles or abandons its graph. */
export interface HeldAssetsProof {
  readonly held: HeldAssetMembership;
  /**
   * Assets the proof ran out of time for, with the number of assets it read itself.
   * They are neither held nor missing: the next proof goes on with them. With `lostContent`,
   * rows were gone under intact metadata, which may be true of these assets too.
   */
  readonly unfinished?: Readonly<{ assets: ReadonlySet<string>; contentReads: number; lostContent: boolean }>;
  /** Retain a subset of already-proven assets without repeating their content reads. */
  retain(uals: ReadonlySet<string>): void;
  /** Reconcile eligible confirmed copies while this content proof remains live. */
  reconcile?(ctx: OperationContext): Promise<void>;
  assertCurrent(): void;
  close(): void;
}

export type ProveHeldAssets = (
  request: HeldGraphScopedAssetsRequest,
  /** `limited`: stop in time and name what is left, `brief`: soon. Without it, the proof covers every asset or fails. */
  options?: { readonly limited?: boolean; readonly brief?: boolean },
) => Promise<HeldAssetsProof | undefined>;

/** Physical content and operation ownership are supplied once to a graph scope. */
export interface HeldAssetContentSource {
  readonly prove: ProveHeldAssets;
  assertOwnership(): void;
}

/** An authenticated mismatch is a value; unavailable evidence and cancellation reject. */
export type AuthenticateHeldAsset = (
  copy: GraphScopedDescriptor,
  requiredBinding: string | undefined,
  deadline: number,
  signal?: AbortSignal,
) => Promise<GraphScopedChainEvidence>;
