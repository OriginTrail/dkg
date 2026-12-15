// SPDX-License-Identifier: Apache-2.0

/**
 * A registered context graph's authority from one finalized snapshot of the
 * slot it is registered as: active, and bound to the identity its caller reads
 * it by. The on-chain policy read (`getContextGraphOnChainPolicy`) and the
 * access read (`getContextGraphOnChainAccess`) both take their snapshot here,
 * each saying how it names the slot.
 */

import type { OperationContext } from '@origintrail-official/dkg-core';
import type { ContextGraphAuthorityProjectionServedEvidence } from '@origintrail-official/dkg-chain';
import { isBoundedOperationTimeoutError } from './bounded-operation.js';
import { localContextGraphIdMatchesCommittedNameHash } from './context-graph-binding-state.js';
import type { FinalizedContextGraphAuthoritySnapshotReadV1 } from './dkg-agent-cg-resolve.js';
import { parseRfc64AuthoritySnapshotV1 } from './rfc64/release-native-catalog-authority-v1.js';

/** Explicit dependencies of one finalized authority read; prototype-bound test hosts may lack them. */
export interface FinalizedContextGraphPolicyDependencies {
  /** Absent when the adapter (or a partial test host) has no finalized capability. */
  readonly readSnapshot:
    | ((
        numericId: bigint,
        options: { label: string },
      ) => Promise<FinalizedContextGraphAuthoritySnapshotReadV1>)
    | undefined;
  readonly isWireIdKeyedSubscription: (localId: string) => boolean;
  readonly warn: (ctx: OperationContext, message: string) => void;
}

/** One finalized authority read: the slot it reads, and the identity the snapshot must be bound to. */
export interface BoundFinalizedContextGraphAuthorityRead {
  /** The read this is for, named in its read label and its warnings. */
  readonly reader: 'getContextGraphOnChainPolicy' | 'getContextGraphOnChainAccess';
  /** The id the caller reads the graph by. */
  readonly contextGraphId: string;
  /** The slot the graph is registered as, as the caller spells it. */
  readonly onChainId: string;
  /** The same slot, as a number. */
  readonly numericId: bigint;
  /**
   * How the caller names the slot. A local id (`'name'`) must still be the
   * graph the slot committed: a persisted mapping survives a devnet reset and
   * can point at a reused slot. A caller that addressed the numeric slot
   * directly (`'slot'`) has no local identity to bind.
   */
  readonly namedBy: 'name' | 'slot';
}

/**
 * Whether a finalized snapshot may answer the MUTABLE publish-policy bit for a
 * caller that accepts a publish bit at most `maxAgeMs` old.
 *
 * `publishPolicy` changes on chain (`PublishPolicyUpdated`), so the projection
 * behind the snapshot must be demonstrably fresh: the reader reported how it
 * served it, did not serve it DESPITE a failed refresh (`stale-cache`, which
 * can be up to `min(max(3T, 15s), 5m)` old), and the data is no older than the
 * caller's bound. An unreported provenance proves nothing, and a negative age
 * (a wall clock that stepped backwards) proves no age at all. The access bit
 * is immutable on chain and never needs this check.
 */
export function finalizedPublishPolicyIsFreshV1(
  served: ContextGraphAuthorityProjectionServedEvidence | undefined,
  maxAgeMs: number,
): served is ContextGraphAuthorityProjectionServedEvidence {
  return served !== undefined
    && served.source !== 'stale-cache'
    && served.ageMs >= 0
    && served.ageMs <= maxAgeMs;
}

/**
 * Both policy bits and the owner of a registered graph from the finalized
 * authority index, bound to the caller's identity for that graph. `absent` and
 * `unsupported` are the only outcomes that permit the current-state RPC
 * fallback for both bits: an inactive or mis-bound snapshot is affirmative
 * evidence against the graph, and a timed-out read keeps its detached
 * resolution running so the next call is answered from the retained
 * projection.
 *
 * `policies` carries how the reader served the projection (`served`), when it
 * reported that: the access bit is immutable and answers at any provenance,
 * while a caller consumes the mutable publish bit, or the owner, only from a
 * fresh projection (see {@link finalizedPublishPolicyIsFreshV1}).
 *
 * A host without the finalized capability (an older adapter, or a
 * prototype-bound test host that never composed the resolver mixin) is
 * `unsupported`, exactly as an adapter without the index reader is.
 */
export async function readBoundFinalizedContextGraphAuthorityV1(
  dependencies: FinalizedContextGraphPolicyDependencies,
  request: BoundFinalizedContextGraphAuthorityRead,
  ctx: OperationContext,
): Promise<
  | {
      kind: 'policies';
      accessPolicy: 0 | 1;
      publishPolicy: 0 | 1;
      owner: string;
      nameHash: string;
      served?: ContextGraphAuthorityProjectionServedEvidence;
    }
  | { kind: 'absent' }
  | { kind: 'unsupported' }
  | { kind: 'unknown' }
  | { kind: 'unavailable' }
> {
  const { readSnapshot, warn } = dependencies;
  const { reader, contextGraphId, onChainId, numericId } = request;
  if (readSnapshot === undefined) return { kind: 'unsupported' };
  let read: FinalizedContextGraphAuthoritySnapshotReadV1;
  try {
    read = await readSnapshot(numericId, {
      label: `${reader} finalized(${onChainId})`,
    });
  } catch (err) {
    warn(
      ctx,
      `${reader}: finalized authority read for ${onChainId} `
      + `${isBoundedOperationTimeoutError(err) ? 'timed out' : 'failed'} — treating as UNKNOWN `
      + `(fail-closed; the finalized resolution continues in the background): `
      + `${err instanceof Error ? err.message : String(err)}`,
    );
    return { kind: 'unavailable' };
  }
  if (read.kind !== 'snapshot') return read;
  let snapshot: ReturnType<typeof parseRfc64AuthoritySnapshotV1>;
  try {
    snapshot = parseRfc64AuthoritySnapshotV1(read.snapshot, numericId);
  } catch (err) {
    warn(
      ctx,
      `${reader}: finalized authority snapshot for ${onChainId} is invalid — `
      + `treating as UNKNOWN (fail-closed): ${err instanceof Error ? err.message : String(err)}`,
    );
    return { kind: 'unknown' };
  }
  if (snapshot.active !== true) {
    warn(
      ctx,
      `${reader}: finalized authority snapshot for ${onChainId} is inactive — `
      + 'treating as UNKNOWN (fail-closed)',
    );
    return { kind: 'unknown' };
  }
  if (
    request.namedBy === 'name'
    && !localContextGraphIdMatchesCommittedNameHash(
      contextGraphId,
      snapshot.nameHash,
      (localId) => dependencies.isWireIdKeyedSubscription(localId),
    )
  ) {
    warn(
      ctx,
      `${reader}: finalized authority snapshot for ${onChainId} commits `
      + `name-hash ${snapshot.nameHash} that does not match Context Graph "${contextGraphId}" — `
      + 'local mapping is STALE; treating as UNKNOWN (fail-closed)',
    );
    return { kind: 'unknown' };
  }
  return {
    kind: 'policies',
    accessPolicy: snapshot.accessPolicy,
    publishPolicy: snapshot.publishPolicy,
    owner: snapshot.owner,
    nameHash: snapshot.nameHash,
    served: read.served,
  };
}
