// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';
import { ASSERTION_NAMED_GRAPH_PREFIX } from './assertion-scoped-graphs.js';
import { ethers } from 'ethers';
import { canonicalizeRdfObjectTerm } from '@origintrail-official/dkg-rdf-utils';
import {
  renderScopedAtomicModify, type AtomicDeleteScope, type AtomicWriteGuard, supportsAtomicSparqlModify,
  type Quad, type TripleStore,
} from '@origintrail-official/dkg-storage';
import { commitGuardedModify, sealDeleteScope, sealPredicates, type SealSnapshot, type planSealCopies } from './assertion-seal-archive.js';
import { SWM_SHARE_COMPLETE_PRED } from './shared-memory-author-seal.js';
import { draftVmBaseQuad, PUBLIC_DRAFT_STORED_RECEIPT, PUBLIC_DRAFT_RECEIPT as RECEIPT } from './assertion-lifecycle-record.js';
import { assertionLayerPointerQuad, SWM_CURRENT_ASSERTION_PRED } from './metadata.js';

const DKG = 'http://dkg.io/ontology/';


export function assertPublicDraftStore(store: TripleStore) {
  if (!supportsAtomicSparqlModify(store)) throw new Error('Store does not support atomic public draft replacement');
}

export function draftReceipt(rows: Quad[]) {
  const terms = rows.map(q => {
    // BCP 47 tags are case-insensitive and Oxigraph folds them on write.
    const term = canonicalizeRdfObjectTerm(q.object);
    const object = term.startsWith('"') ? term.replace(/"@[A-Za-z]+(?:-[A-Za-z0-9]+)*$/, suffix => suffix.toLowerCase()) : term;
    return JSON.stringify([q.subject, q.predicate, object]);
  });
  return JSON.stringify(ethers.id(JSON.stringify([...new Set(terms)].sort())));
}

export type SealTransition =
  | { kind: 'keep'; guards: AtomicWriteGuard[] }
  | { kind: 'retire-shared'; guards: AtomicWriteGuard[] }
  | { kind: 'shared'; guards: AtomicWriteGuard[]; root: string; copies: Awaited<ReturnType<typeof planSealCopies>>['copies'] }
  | { kind: 'vm'; guards: AtomicWriteGuard[]; root: string; copies: Awaited<ReturnType<typeof planSealCopies>>['copies']; guard: SealSnapshot['lifecycle'] };

type PreparedDraft = {
  reservation: { term: Quad; number: bigint; graph: string }; metaGraph: string; lifecycleSubject: string; preserved: Quad[]; lifecycleQuads: Quad[];
};

export function prepareReplacement(
  draft: PreparedDraft, { digest, storedDigest }: { digest: string; storedDigest: string }, transition: SealTransition, written: Quad[],
) {
  const { reservation: { term: reservation, graph }, metaGraph: meta, lifecycleSubject: subject, preserved, lifecycleQuads } = draft;
  const metadata = [...lifecycleQuads, ...written, { subject, graph: meta, predicate: RECEIPT, object: digest },
    { subject, graph: meta, predicate: PUBLIC_DRAFT_STORED_RECEIPT, object: storedDigest },
    { subject: graph, predicate: DKG + 'memoryLayer', object: '"WM"', graph: meta }];
  if (transition.kind === 'vm') metadata.push(draftVmBaseQuad(subject, meta, transition.root));
  if (transition.kind === 'shared') metadata.push(assertionLayerPointerQuad(subject, SWM_CURRENT_ASSERTION_PRED, transition.root, meta));
  const replaced = new Set(metadata.filter(row => row.subject === subject).map(row => row.predicate));
  // The archive and SWM pointer describe the previous version. A newly
  // staged version must complete its own share, even for identical RDF.
  replaced.add(SWM_SHARE_COMPLETE_PRED);
  if (transition.kind === 'retire-shared') replaced.add(SWM_CURRENT_ASSERTION_PRED);
  metadata.push(...preserved.filter(q => !replaced.has(q.predicate)));
  return { graph, meta, subject, metadata, reservation, confirmation: transition.kind === 'vm' ? transition.guard : undefined,
    sourceGuards: transition.guards,
    copies: 'copies' in transition ? transition.copies : [] };
}

/** Claim an existing payload before promoting it. A delayed replacement
 * must lose its lifecycle guard even when the accepted WM is unchanged. */
export async function claimPublicDraft(
  store: TripleStore, snapshot: SealSnapshot, graph: string, privateGraph: string,
  current: Quad[], transition: SealTransition,
): Promise<void> {
  assertPublicDraftStore(store);
  const { subject, graph: meta } = snapshot.lifecycle;
  const predicate = DKG + 'publicDraftCommit';
  const object = JSON.stringify(randomUUID());
  const plan = renderScopedAtomicModify(
    [{ graph: meta, subjects: [subject], predicates: [predicate] }],
    [[{ graph: meta, subject, predicate, object }]],
    [...snapshot.guards, ...transition.guards,
      ...(transition.kind === 'vm' ? [transition.guard] : []),
      { kind: 'graph', graph, quads: current },
      { kind: 'graph', graph: privateGraph, quads: [] },
      { kind: 'empty-prefix', prefix: graph + ASSERTION_NAMED_GRAPH_PREFIX }],
  );
  await commitGuardedModify(store, plan, `ASK { GRAPH <${meta}> { <${subject}> <${predicate}> ${object} } }`,
    'Public draft changed before promotion');
}

/** Commit the complete plan once. Only active seals and the lifecycle
 * subject are cleared, so retries preserve previously committed events. */
export async function commitPublicDraft(
  store: TripleStore, replacement: ReturnType<typeof prepareReplacement>, next: Quad[], snapshot: SealSnapshot,
  current: Quad[], privateGraph: string, unreservedGraph?: string,
): Promise<void> {
  assertPublicDraftStore(store);
  const { graph, meta, subject, metadata, copies, reservation } = replacement;
  const deletes: AtomicDeleteScope[] = [
    { graph }, { graph: meta, subjects: [subject] },
    { graph: meta, subjects: [graph], predicates: [DKG + 'memoryLayer'] },
    { graph: meta, subjects: snapshot.activeSubjects, predicates: sealPredicates },
  ];
  // Even an identical replacement gets a fresh generation. A successful
  // transport response alone cannot distinguish a conditional no-op.
  const marker = { subject, graph: meta, predicate: DKG + 'publicDraftCommit', object: JSON.stringify(randomUUID()) };
  if (unreservedGraph) {
    deletes.push({ graph: unreservedGraph },
      { graph: meta, subjects: [unreservedGraph], predicates: [DKG + 'memoryLayer'] });
  }
  const inserts = [next.map(q => ({ ...q, graph })), [...metadata, marker]];
  for (const copy of copies) {
    deletes.push(sealDeleteScope(copy));
    inserts.push(copy.quads);
  }
  // Guard even absent and partially cleared seals. A delayed update may
  // otherwise erase the only proof of an interrupted finalization.
  const plan = renderScopedAtomicModify(deletes, inserts, [
    // Promotion moves assertionGraph but retains the reservation.
    { kind: 'exclusive-reference', graph: meta, subject, predicate: reservation.predicate, target: reservation.object, ownerPredicate: DKG + 'kaId' },
    ...snapshot.guards,
    ...replacement.sourceGuards,
    ...(replacement.confirmation ? [replacement.confirmation] : []),
    // Even an empty reservation owns the KA's WM graph. Check the inverse
    // link inside the MODIFY, after the allocator lock may have expired.
    { kind: 'exclusive-reference', graph: meta, subject, predicate: DKG + 'assertionGraph', target: graph, ownerPredicate: DKG + 'kaId' },
    { kind: 'graph', graph, quads: unreservedGraph ? [] : current },
    ...(unreservedGraph ? [
      { kind: 'graph' as const, graph: unreservedGraph, quads: current },
      { kind: 'empty-prefix' as const, prefix: unreservedGraph + ASSERTION_NAMED_GRAPH_PREFIX },
    ] : []),
    { kind: 'graph', graph: privateGraph, quads: [] },
    { kind: 'empty-prefix', prefix: graph + ASSERTION_NAMED_GRAPH_PREFIX },
  ]);
  if (!plan) throw new Error('Public draft transaction too large');
  const check = `ASK { GRAPH <${meta}> { <${subject}> <${marker.predicate}> ${marker.object} } }`;
  await commitGuardedModify(store, plan, check, 'Public draft lifecycle changed during replacement');
}
