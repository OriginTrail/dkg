// SPDX-License-Identifier: Apache-2.0

/**
 * What a receiver's legacy-apply gate answers for a live SWM write.
 *
 *  - `true`: the legacy path applies the write.
 *  - `false`: it never will on this node, because another authoritative rail
 *    (an exact catalog) owns the scope. The write is declined for good.
 *  - `null`: the node cannot tell yet, for instance while its own authority
 *    over the graph is still being settled. The write is declined for now,
 *    and its sender is told to offer it again.
 *
 * `null` is falsy on purpose: a gate check that tests truthiness declines it
 * for good, as it did before this answer existed. Never read the answer
 * through `??`, which would take `null` for "no gate" and apply the write.
 *
 * Only the check made before decryption declines for now. Decrypting reads
 * the write's Sender Key message, which a node takes only once, so a write
 * declined after that could not be read again when offered again.
 */
export type LegacyApplyDecision = boolean | null;

/** Why a legacy SWM write into this scope is declined; `pending` for a decline for now. */
export function legacyApplyDeclineReason(
  contextGraphId: string,
  subGraphName: string | null,
  pending: boolean,
): string {
  const scope = subGraphName === null ? 'root scope' : `subgraph "${subGraphName}"`;
  return pending
    ? `legacy SWM apply for ${scope} of context graph "${contextGraphId}" `
      + 'waits until this node settles its authority over the graph'
    : `legacy SWM apply is not authoritative for ${scope} of context graph "${contextGraphId}"`;
}
