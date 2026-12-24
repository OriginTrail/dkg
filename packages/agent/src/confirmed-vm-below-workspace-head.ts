// SPDX-License-Identifier: Apache-2.0

import {
  resolveKnowledgeAssetVersionCurrency,
  type ChainAdapter,
  type KnowledgeAssetVersionBlockFloor,
} from '@origintrail-official/dkg-chain';
import type { TripleStore } from '@origintrail-official/dkg-storage';
import {
  matchConfirmedGraphScopedVmMetadata,
  resolveConfirmedGraphScopedVm,
  type ConfirmedGraphScopedVmInvalidReason,
  type ConfirmedGraphScopedVmResolution,
  type ConfirmedGraphScopedVmResolutionInput,
} from './confirmed-graph-scoped-vm-resolver.js';

export type ConfirmedVmBelowWorkspaceHead =
  | { readonly status: 'settled'; readonly assertionVersion: string }
  | {
      readonly status: 'unsettled';
      readonly reason: ConfirmedGraphScopedVmInvalidReason
        | 'absent' | 'same-version-head' | 'context-graph' | 'access' | 'chain-version-unknown' | 'chain-version-differs';
    };

/**
 * Whether Verified Memory already holds exactly what the chain records for a KA
 * whose workspace head names something else: typically a newer version that is
 * sealed and staged but not published, or an older one left behind.
 *
 * The head describes the staged version, so its counts, private root and digest
 * say nothing about the confirmed copy below it. That copy is judged by its own
 * confirmed metadata instead, with the rules that already recognize it when no
 * head exists, and on three further points: the chain must be at the very
 * version the copy was confirmed at (an update may keep the root and change only
 * the access policy), the metadata must bind the copy to this context graph
 * (queries refuse it otherwise), and the access state stored with it must be
 * coherent. A head at the copy's own version does describe it, and keeps the
 * caller's stricter comparison of the two.
 *
 * The copy's metadata rules most cases out before the chain or any content is
 * read. The copy itself is verified last, so that a change made while the chain
 * was asked is seen. As for a copy with no head, nothing holds it in place after
 * that.
 *
 * Reads only. The staged version, its head, the copy, its metadata and its
 * materialized-version stamp all stay as they are, so a later publication of the
 * staged version promotes exactly as it would have.
 */
export async function resolveConfirmedVmBelowWorkspaceHead(
  store: TripleStore,
  chain: ChainAdapter | undefined,
  input: ConfirmedGraphScopedVmResolutionInput & {
    readonly headAssertionVersion: string;
    /** The publisher the caller read beside `merkleRoot`. */
    readonly publisherAddress: string;
    /** What the caller knows of the chain's height; absent when it knows nothing. */
    readonly blockFloor?: KnowledgeAssetVersionBlockFloor;
    readonly signal?: AbortSignal;
  },
): Promise<ConfirmedVmBelowWorkspaceHead> {
  const { headAssertionVersion, publisherAddress, blockFloor, signal, ...target } = input;
  const { kaId, merkleRoot } = target;
  const match = await matchConfirmedGraphScopedVmMetadata(store, target, merkleRoot);
  if (match.status !== 'matched') return unsettled(match);
  const assertionVersion = BigInt(match.envelope.assertionVersion);
  if (assertionVersion === BigInt(headAssertionVersion)) {
    return { status: 'unsettled', reason: 'same-version-head' };
  }
  const matchFlaw = metadataFlaw(match);
  if (matchFlaw) return { status: 'unsettled', reason: matchFlaw };

  const currency = await resolveKnowledgeAssetVersionCurrency(chain, {
    kaId, assertionVersion, merkleRoot, publisherAddress, blockFloor, signal,
  });
  if (currency === 'unknown') return { status: 'unsettled', reason: 'chain-version-unknown' };
  if (currency === 'not-current') return { status: 'unsettled', reason: 'chain-version-differs' };

  const copy = await resolveConfirmedGraphScopedVm(store, { ...target, assertionVersion });
  if (copy.status !== 'verified') return unsettled(copy);
  const copyFlaw = metadataFlaw(copy);
  if (copyFlaw) return { status: 'unsettled', reason: copyFlaw };
  return { status: 'settled', assertionVersion: copy.envelope.assertionVersion };
}

/** What rules a copy out here although the shared resolver recognizes it. */
function metadataFlaw(
  { contextBound, access }: Pick<Extract<ConfirmedGraphScopedVmResolution, { status: 'verified' }>, 'contextBound' | 'access'>,
): 'context-graph' | 'access' | undefined {
  if (!contextBound) return 'context-graph';
  return access.state === 'invalid' ? 'access' : undefined;
}

function unsettled(
  copy: Exclude<ConfirmedGraphScopedVmResolution, { status: 'verified' }>,
): ConfirmedVmBelowWorkspaceHead {
  return { status: 'unsettled', reason: copy.status === 'invalid' ? copy.reason : copy.status };
}
