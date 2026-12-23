// SPDX-License-Identifier: Apache-2.0

import { assertSafeIri, contextGraphMetaUri } from '@origintrail-official/dkg-core';
import type { ChainAdapter } from '@origintrail-official/dkg-chain';
import type { TripleStore } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import {
  resolveConfirmedGraphScopedVm,
  type ConfirmedGraphScopedVmInvalidReason,
  type ConfirmedGraphScopedVmResolutionInput,
} from './confirmed-graph-scoped-vm-resolver.js';

const DKG_NS = 'http://dkg.io/ontology/';
/** An RDF string literal of one known policy, bare or explicitly typed. */
const ACCESS_POLICY_LITERAL =
  /^"(public|ownerOnly|allowList)"(?:\^\^<http:\/\/www\.w3\.org\/2001\/XMLSchema#string>)?$/;

export type ConfirmedVmBelowWorkspaceHead =
  | { readonly status: 'settled'; readonly assertionVersion: string }
  | {
      readonly status: 'unsettled';
      readonly reason: ConfirmedGraphScopedVmInvalidReason
        | 'absent' | 'same-version-head' | 'access' | 'chain-version-unknown' | 'chain-version-differs';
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
 * access policy), and the access state stored with the copy must be coherent.
 * A head at the copy's own version does describe it, and keeps the caller's
 * stricter comparison of the two.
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
    /** The chain head the caller started from; 0 when it knows none. */
    readonly chainHeadBlock: number;
    readonly signal?: AbortSignal;
  },
): Promise<ConfirmedVmBelowWorkspaceHead> {
  const { headAssertionVersion, chainHeadBlock, signal, ...target } = input;
  const copy = await resolveConfirmedGraphScopedVm(store, target);
  if (copy.status === 'absent') return { status: 'unsettled', reason: 'absent' };
  if (copy.status === 'invalid') return { status: 'unsettled', reason: copy.reason };
  const { assertionVersion } = copy.envelope;
  if (BigInt(assertionVersion) === BigInt(headAssertionVersion)) {
    return { status: 'unsettled', reason: 'same-version-head' };
  }
  if (!await hasCoherentAccessState(store, target)) return { status: 'unsettled', reason: 'access' };

  let current: boolean | undefined;
  try {
    current = await chainIsAtVersion(chain, target, BigInt(assertionVersion), chainHeadBlock, signal);
  } catch {
    // A version that cannot be read settles nothing.
  }
  signal?.throwIfAborted();
  if (current === undefined) return { status: 'unsettled', reason: 'chain-version-unknown' };
  return current ? { status: 'settled', assertionVersion } : { status: 'unsettled', reason: 'chain-version-differs' };
}

/**
 * Whether the chain records exactly this version with this root; `undefined`
 * when that cannot be told.
 *
 * The caller read the root on its own, and two reads can reach endpoints at
 * different heights. With content A, then B, then A again, an endpoint still at
 * version 1 would make the oldest copy look current. So the root and the count
 * come from one view at one block, and a view behind the head the caller
 * started from, less the confirmations such a view waits for, tells nothing.
 * An adapter that does not report its confirmations gets no such age check.
 *
 * An adapter without that view has only the count. It is read after the root,
 * and taken to come from an endpoint at least as recent.
 */
async function chainIsAtVersion(
  chain: ChainAdapter | undefined,
  target: { kaId: bigint; merkleRoot: Uint8Array },
  assertionVersion: bigint,
  chainHeadBlock: number,
  signal: AbortSignal | undefined,
): Promise<boolean | undefined> {
  if (!chain?.readKnowledgeAssetVersionSnapshot) {
    const rootCount = await chain?.getMerkleRootCount?.(target.kaId, { signal });
    return rootCount === undefined ? undefined : rootCount === assertionVersion;
  }
  const view = await chain.readKnowledgeAssetVersionSnapshot(target.kaId, { signal });
  if (!view) return undefined;
  const confirmations = chain.getFinalityConfirmations?.();
  if (confirmations !== undefined && view.blockNumber < chainHeadBlock - confirmations + 1) return undefined;
  return view.rootCount === assertionVersion
    && view.latestRoot.toLowerCase() === ethers.hexlify(target.merkleRoot);
}

/** At most one known policy, and allowed peers exactly when that policy lists them. */
async function hasCoherentAccessState(
  store: TripleStore,
  target: { contextGraphId: string; ual: string },
): Promise<boolean> {
  const result = await store.query(
    `SELECT ?predicate ?object WHERE {
      VALUES ?predicate { <${DKG_NS}accessPolicy> <${DKG_NS}allowedPeer> }
      GRAPH <${assertSafeIri(contextGraphMetaUri(target.contextGraphId))}> {
        <${assertSafeIri(target.ual)}> ?predicate ?object
      }
    }`,
    { source: 'agent.finalization.confirmedVmAccessState' },
  );
  if (result.type !== 'bindings') return false;
  const policies = result.bindings.filter((row) => row['predicate'] === `${DKG_NS}accessPolicy`);
  const listsPeers = result.bindings.length > policies.length;
  // Metadata from before per-KA policies has none; it cannot list peers either.
  if (policies.length === 0) return !listsPeers;
  const policy = ACCESS_POLICY_LITERAL.exec(policies[0]!['object'] ?? '')?.[1];
  return policies.length === 1 && policy !== undefined && (policy === 'allowList') === listsPeers;
}
