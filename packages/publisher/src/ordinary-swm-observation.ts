// SPDX-License-Identifier: Apache-2.0
import {
  canonicalGraphScopedAuthorSealFromAssertionSealV1, computeCanonicalGraphScopedAuthorSealDigestV1,
} from '@origintrail-official/dkg-core';
import { assertionLifecycleAuthorCandidates } from './assertion-lifecycle-record.js';
import type { TripleStore } from '@origintrail-official/dkg-storage';
import { readAssertionPromoteEvidence } from './assertion-promote-evidence.js';
import type { ShareCompletionEvidence } from './share-completion-evidence.js';

/** Local producer identity prepared under the lifecycle lock; not proof of a completed share. */
export type PreparedSwmObservation = Readonly<Omit<ShareCompletionEvidence, 'version' | 'entities'>>;

export interface SwmObservationIdentity {
  readonly contextGraphId: string;
  readonly subGraphName: string | null;
  readonly authorAddress: string;
  readonly assertionCoordinate: string;
  readonly sealDigest: string;
  readonly shareOperationId: string;
}

/** A write-ahead observation must never sign an uncommitted or replaced share.
 * The node-owned marker proves local provenance; lifecycle metadata alone does not.
 * Call only after the canonical inventory writer finds no committed workspace head.
 * A reopened draft must not exclude an older, still-current shared head.
 * Recovery only observes: an interrupted promotion keeps its existing replay owner.
 */
export async function readOrdinarySwmObservationIntent(
  store: TripleStore, identity: SwmObservationIdentity,
): Promise<'pending' | 'superseded'> {
  const addresses = assertionLifecycleAuthorCandidates(identity.authorAddress);
  const candidates = await Promise.all(addresses.map(async address => {
    const evidence = await readAssertionPromoteEvidence(store, identity.contextGraphId,
      identity.assertionCoordinate, address, identity.subGraphName ?? undefined);
    return { evidence, operation: evidence.readOperation() };
  }));
  const occupied = candidates.filter(({ evidence, operation }) => evidence.seal || operation.kind !== 'absent');
  if (occupied.length > 1) throw new Error('Ordinary observation has ambiguous lifecycle subjects');
  if (occupied.length === 0) return 'superseded';
  const { evidence, operation } = occupied[0]!;
  if (operation.kind !== 'complete' || operation.intent.operationId !== identity.shareOperationId) return 'superseded';
  if (!evidence.seal) return 'superseded';
  const seal = canonicalGraphScopedAuthorSealFromAssertionSealV1(evidence.seal);
  if (computeCanonicalGraphScopedAuthorSealDigestV1(seal) !== identity.sealDigest) return 'superseded';
  return 'pending';
}
