// SPDX-License-Identifier: Apache-2.0
/**
 * Two rules that keep the search for assets that no peer has short.
 *
 * After a start, nearly every missing asset of a graph gets its first "I don't have it" in one walk over the
 * graph, and rests an hour later. Some get no answer, and are left over. With many peers, and one that comes and
 * goes every few minutes, the passes used to ask for the same three of them again and again, for many hours.
 */

/** What a round over the peers of a graph remembers for one asset. */
interface AskedPeers {
  readonly attemptedPeerIds: Set<string>;
  readonly cleanAbsentPeerIds: Set<string>;
  lastAttemptedPeerId?: string;
}

/**
 * Some peers left. The others are not asked for the asset again in the same round. But their answers no longer
 * prove that nobody has it: one that left may have been the only holder, so a smaller roster never completes
 * that proof. The round can only end as an incomplete one, whose pause ends when a peer joins or comes back.
 */
export function forgetDepartedPeers(record: AskedPeers, rosterPeerIds: ReadonlySet<string>): void {
  for (const peerId of record.attemptedPeerIds) if (!rosterPeerIds.has(peerId)) record.attemptedPeerIds.delete(peerId);
  if (record.lastAttemptedPeerId !== undefined && !rosterPeerIds.has(record.lastAttemptedPeerId)) record.lastAttemptedPeerId = undefined;
  record.cleanAbsentPeerIds.clear();
}

/**
 * The first assets of a pass that it asked nobody for: `any` of them, and `next`, where the scan goes on.
 *
 * The assets that are asked for in turns come last in a pass, so they are left out whenever others need its peers.
 * The scan does not go back for them then: the next pass would meet the same assets, and the rest of the graph
 * would wait. A turn that was left out is planned again.
 */
export function unaskedOrdinals(
  targets: ReadonlyArray<{ readonly ordinal: number }>,
  eligible: ReadonlyArray<{ readonly target: { readonly ordinal: number }; readonly record?: { readonly inTurns?: true } }>,
  attempted: ReadonlySet<number>,
): { readonly any: number | undefined; readonly next: number | undefined } {
  const first = (entries: typeof eligible) => {
    const unasked = new Set(entries.map(({ target }) => target.ordinal).filter((ordinal) => !attempted.has(ordinal)));
    return targets.find(({ ordinal }) => unasked.has(ordinal))?.ordinal;
  };
  const others = eligible.filter(({ record }) => !record?.inTurns);
  const any = first(eligible);
  return { any, next: others.length > 0 ? first(others) : any };
}
