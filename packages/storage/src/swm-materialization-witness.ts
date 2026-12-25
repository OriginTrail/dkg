/**
 * A node-local memo recording that THIS node verified a graph-scoped SWM
 * assertion graph against a specific content digest (issue #2079).
 *
 * Like `LOCAL_TRUSTED_KA_CONTROLS_GRAPH`, this graph deliberately lives outside
 * every context-graph prefix, so durable sync neither serves nor ingests it as
 * peer metadata.
 *
 * ## What this is, and what it is NOT
 *
 * It is a **memo of a measurement this node already took** — written only from
 * the branch that has just computed the digest over its own store content and
 * found it matching. It is never an independent claim that something is
 * materialized.
 *
 * That distinction is the whole design. A witness derived from anything a PEER
 * sent is unsound: the bulk `storeInsert(processed.verifiedMeta)` writes head
 * rows for every descriptor in verified metadata with no dependency on whether
 * that KA's graph was materialized, so using a head row as the witness grows
 * MORE likely to wrongly report "already done" the more catch-up rounds a node
 * runs. That design was proposed for #2079 and killed in review; this module
 * exists to be the sound alternative, not a variation on it.
 *
 * ## The witness is NOT sufficient on its own — callers must keep a count gate
 *
 * A witness records that the content WAS correct, not that it still IS. What
 * happens to the content splits into two classes, and the distinction is the
 * whole safety argument — do NOT collapse them into one list of "paths that
 * change the graph".
 *
 * **REMOVALS — covered by the caller's count gate, no invalidation needed.**
 * These leave an empty or absent graph, so `COUNT` returns 0 ≠ expected and the
 * witness is never consulted:
 *
 *   - the shared-memory TTL sweep (`cleanupExpiredSharedMemory`), on a timer;
 *   - the chain-reset wipe, whose scoped delete filters on the context-graph,
 *     publisher and changelog prefixes and the two graphs of sent transactions
 *     only — so the witness SURVIVES a wipe that deletes every context-graph triple.
 *
 * **REPLACES — NOT covered by the count gate. Every one MUST invalidate.**
 * A replace can leave the quad count unchanged while the content differs, which
 * is exactly the case `COUNT` cannot see. Known sites, all on the byte-identical
 * assertion-graph URI:
 *
 *   1. the sync materializer's own `replaceGraph`;
 *   2. live gossip apply (`workspace-handler`);
 *   3. the graph-scoped VM update path (`dkg-agent-publish`);
 *   4. storage-ack persistence (`storage-ack-handler`);
 *   5-6. the private SWM recovery lane (`swm-recovery`, two calls) — lane-disjoint
 *     in automatic operation but reachable via the `recover-shared-memory` route;
 *   7. WM→SWM promotion (`dkg-publisher`);
 *   8. RFC-64 public-catalog activation
 *     (`public-catalog-native-receiver-v1.activateExactPublicProjection`), which
 *     uses `tryReplaceGraphAndSubjectAtomically` — see the grep note below.
 *
 * Two nearby RFC-64 sites are deliberately NOT obligations: rollback restore
 * puts back the exact preimage, so a standing witness becomes valid again; and
 * deactivation replaces with `[]`, leaving an empty graph the count gate covers.
 *
 * This list is a snapshot, not a closed set. **Any new whole-graph replace of a
 * SWM assertion graph is a new obligation here** — treat adding one without an
 * invalidate as a defect.
 *
 * When you sweep for missed sites, grep the SHAPE, not one function name. The
 * primitives in tree today are:
 *
 *   - `tryReplaceGraphAtomically`
 *   - `tryReplaceGraphAndSubjectAtomically`   ← added the 8th site below
 *   - `store.replaceGraph` directly (the recovery lane)
 *
 * An earlier revision of this comment named only the first. Four review rounds
 * then greppped the token it named and kept reporting the set complete, while
 * `public-catalog-native-receiver-v1`'s activation — which uses the second —
 * sat unlisted and uninvalidated. **The tripwire caused the miss it existed to
 * prevent.** If you add a fourth primitive, add it here in the same commit.
 *
 * **Callers must treat a witness hit as valid only after a count gate has
 * already matched.** Do not "optimize" that count away: without it the removal
 * paths above become permanent silent divergence certified as parity.
 *
 * The digest is part of the READ for the same reason the replace list exists: a
 * standing v1 row cannot satisfy an ASK bound to v2's digest, which bounds the
 * damage when an invalidate is missed or its best-effort call fails.
 *
 * ## Known costs — accepted deliberately, recorded so they don't read as bugs
 *
 * An accepted trade nobody wrote down is indistinguishable from an oversight six
 * months later, so:
 *
 *   - **No GC.** Rows are orphaned whenever content is destroyed by a path that
 *     cannot invalidate — the TTL sweep, VM publish, and the chain-reset wipe
 *     (whose scoped delete spares this graph). Bounded at two quads per
 *     KA ever materialized, harmless because every read binds the digest, and
 *     reclaimed on the next replace of that graph. A sweep keyed on
 *     "assertion graph no longer exists" would close it.
 *   - **A changelog marker per write.** This graph is in no reserved set
 *     (`ChangelogStore`'s is `{CHANGELOG_GRAPH}` plus `options.reservedGraphs`,
 *     which has no callers), so every cold-path write appends a marker and
 *     advances `seq`. Local only — the delta lane filters on `isCandidateGraph`,
 *     so it never reaches a peer.
 *   - **A read is now also a write.** On a MISS the check performs an atomic
 *     subject replace inside the KA write lock, where before it only read. Cold
 *     or churning stores therefore pay slightly more than they used to; the
 *     memo only pays back on warm ones. `DKG_SWM_MATERIALIZATION_WITNESS=0`
 *     disables both the read and the write for a fleet that finds it net
 *     negative.
 */
import { assertSafeIri, sparqlString } from '@origintrail-official/dkg-core';
import type { QueryOptions, Quad, TripleStore } from './triple-store.js';
import {
  deleteByPatternWithoutCount,
  tryReplaceSubjectAtomically,
} from './triple-store.js';

export const SWM_MATERIALIZATION_WITNESS_GRAPH = 'urn:dkg:local:swm-materialization-witness';

const WITNESS_DIGEST_PREDICATE = 'urn:dkg:local:swm-materialization-witness:digest';

/**
 * One subject per assertion graph — NOT per (graph, digest) pair.
 *
 * Keying the subject on the graph alone is what makes a new digest EVICT the
 * old claim in the same atomic replace. Folding the digest into the subject IRI
 * would leave the previous version's row standing, so a later return to that
 * digest — or any equal-count replace — would find a standing lie.
 *
 * PRECONDITION: `assertionGraph` carries no `#`. Every caller passes a
 * `knowledgeAssetLayerGraphUri`, which does not, but `assertSafeIri` does NOT
 * reject `#` — so a fragment-bearing graph would yield a double-fragment IRI
 * here. That would be a distinct, self-consistent subject rather than a
 * collision (both write and read derive it the same way), but it is outside
 * what this keying scheme intends.
 */
export function swmMaterializationWitnessSubject(assertionGraph: string): string {
  return `${assertionGraph}#dkg-swm-materialized`;
}

/**
 * Has this node verified `assertionGraph` at exactly `digest`?
 *
 * A bound-subject ASK: O(1) regardless of graph size. Both the subject and the
 * digest are bound, so a witness for a DIFFERENT digest reads as a miss rather
 * than a hit — which is what makes an equal-count version change safe.
 */
export async function readSwmMaterializationWitness(
  store: TripleStore,
  assertionGraph: string,
  digest: string,
  options: QueryOptions = {},
): Promise<boolean> {
  const subject = swmMaterializationWitnessSubject(assertionGraph);
  // Contained: this is a pure OPTIMISATION, so a transient store error must
  // degrade to "not memoized" and let the caller do the real read-back. Letting
  // it throw would make a check that used to succeed fail, which is a strictly
  // worse outcome than recomputing.
  const result = await store
    .query(
      `ASK { GRAPH <${assertSafeIri(SWM_MATERIALIZATION_WITNESS_GRAPH)}> { `
      + `<${assertSafeIri(subject)}> <${assertSafeIri(WITNESS_DIGEST_PREDICATE)}> ${sparqlString(digest)} } }`,
      options,
    )
    .catch(() => null);
  return result?.type === 'boolean' && result.value === true;
}

/**
 * Record that this node verified `assertionGraph` at `digest`, evicting any
 * prior claim for that graph.
 *
 * Returns `false` when the store cannot do an atomic single-subject replace —
 * in which case NOTHING is written. That is deliberate and is the one place
 * this module departs from the usual `tryReplaceSubjectAtomically` idiom, which
 * falls back to delete-then-insert: a missing witness is always safe (it costs
 * one recomputation), whereas a non-atomic fallback could leave two digest rows
 * for one graph after an interrupted write — and a stale digest row IS a
 * standing lie. Never add a fallback here.
 */
export async function writeSwmMaterializationWitness(
  store: TripleStore,
  assertionGraph: string,
  digest: string,
  options: QueryOptions = {},
): Promise<boolean> {
  const subject = swmMaterializationWitnessSubject(assertionGraph);
  // Exactly ONE row. An earlier revision also stored a `verified-at-ms`
  // timestamp; nothing read it, and every witness write appends a changelog
  // marker and advances `seq`, so a second row doubled that churn for no
  // consumer. Add a row here only when something reads it.
  const quads: Quad[] = [
    {
      subject,
      predicate: WITNESS_DIGEST_PREDICATE,
      object: sparqlString(digest),
      graph: SWM_MATERIALIZATION_WITNESS_GRAPH,
    },
  ];
  return tryReplaceSubjectAtomically(
    store,
    SWM_MATERIALIZATION_WITNESS_GRAPH,
    subject,
    quads,
    options,
  );
}

/**
 * Drop the witness for `assertionGraph`.
 *
 * Call this from every path that replaces or removes the graph's content WITHIN
 * a lock this module can see. The three unlockable paths named in the module
 * doc are covered by the caller's count gate instead — they cannot be covered
 * here, and pretending otherwise would be worse than leaving them to the count.
 */
export async function invalidateSwmMaterializationWitness(
  // Narrower than `TripleStore` on purpose: invalidation needs exactly one
  // capability, and every replace path that must call it is an obligation
  // regardless of how rich its store handle is. The private recovery lane holds
  // a `SwmRecoveryStore`, which is not a full `TripleStore` — requiring one here
  // would have made that site uncallable and quietly left it out of the set.
  store: {
    deleteByPattern(
      pattern: { graph: string; subject: string },
      options?: QueryOptions,
    ): Promise<unknown>;
    deleteByPatternWithoutCount?(
      pattern: { graph: string; subject: string },
      options?: QueryOptions,
    ): Promise<void>;
  },
  assertionGraph: string,
  options: QueryOptions = {},
): Promise<void> {
  await deleteByPatternWithoutCount(store, {
    graph: SWM_MATERIALIZATION_WITNESS_GRAPH,
    subject: swmMaterializationWitnessSubject(assertionGraph),
  }, options);
}
