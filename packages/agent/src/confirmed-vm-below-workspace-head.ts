// SPDX-License-Identifier: Apache-2.0

import {
  resolveKnowledgeAssetVersionCurrency,
  type ChainAdapter,
  type KnowledgeAssetVersionBlockFloor,
} from '@origintrail-official/dkg-chain';
import { readServableGraphKnowledgeAssetMetadataEnvelope } from '@origintrail-official/dkg-publisher';
import type { TripleStore } from '@origintrail-official/dkg-storage';
import {
  matchConfirmedGraphScopedVm,
  verifyMatchedConfirmedGraphScopedVm,
  type ConfirmedGraphScopedVmInvalidReason,
  type ConfirmedGraphScopedVmResolutionInput,
} from './confirmed-graph-scoped-vm-resolver.js';

export type ConfirmedVmBelowWorkspaceHead =
  | { readonly status: 'settled'; readonly assertionVersion: string }
  | {
      readonly status: 'unsettled';
      readonly reason: ConfirmedGraphScopedVmInvalidReason
        | 'absent' | 'same-version-head' | 'chain-version-unknown' | 'chain-version-differs';
    };

/**
 * Whether Verified Memory already holds exactly what the chain records for a KA
 * whose workspace head names something else: typically a newer version that is
 * sealed and staged but not published, or an older one left behind.
 *
 * The head describes the staged version, so its counts, private root and digest
 * say nothing about the confirmed copy below it. That copy is judged by its own
 * confirmed metadata instead, with the rules that already recognize it when no
 * head exists, and on two further points: the chain must be at the very version
 * the copy was confirmed at (an update may keep the root and change only the
 * access policy), and queries, private access, catalog and sync must all accept
 * the metadata, because the walk does not come back to a settled KA. A head at
 * the copy's own version does describe it, and keeps the caller's stricter
 * comparison of the two.
 *
 * The copy's metadata rules most cases out before the chain or any content is
 * read. It is matched again after the chain has answered, and the content is
 * verified last, so that a change made in between is seen. As for a copy with no
 * head, nothing holds it in place after that.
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
  const matchCopy = (assertionVersion = target.assertionVersion) => matchConfirmedGraphScopedVm(
    store, { ...target, assertionVersion }, merkleRoot, readServableGraphKnowledgeAssetMetadataEnvelope,
  );
  const named = await matchCopy();
  if (named.status !== 'matched') return unsettled(named);
  const assertionVersion = BigInt(named.envelope.assertionVersion);
  if (assertionVersion === BigInt(headAssertionVersion)) {
    return { status: 'unsettled', reason: 'same-version-head' };
  }

  const currency = await resolveKnowledgeAssetVersionCurrency(chain, {
    kaId, assertionVersion, merkleRoot, publisherAddress, blockFloor, signal,
  });
  if (currency === 'unknown') return { status: 'unsettled', reason: 'chain-version-unknown' };
  if (currency === 'not-current') return { status: 'unsettled', reason: 'chain-version-differs' };

  const current = await matchCopy(assertionVersion);
  const copy = current.status === 'matched' ? await verifyMatchedConfirmedGraphScopedVm(store, current) : current;
  if (copy.status !== 'verified') return unsettled(copy);
  return { status: 'settled', assertionVersion: copy.envelope.assertionVersion };
}

function unsettled(
  copy: { status: 'absent' } | { status: 'invalid'; reason: ConfirmedGraphScopedVmInvalidReason },
): ConfirmedVmBelowWorkspaceHead {
  return { status: 'unsettled', reason: copy.status === 'invalid' ? copy.reason : copy.status };
}
