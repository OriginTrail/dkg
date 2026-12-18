// SPDX-License-Identifier: Apache-2.0
import { ethers } from 'ethers';
import { canonicalizeRdfObjectTerm } from '@origintrail-official/dkg-rdf-utils';
import {
  renderScopedAtomicModify, type AtomicDeleteScope, supportsAtomicSparqlModify, tryUpdateWithTouchedGraphs,
  type Quad, type TripleStore,
} from '@origintrail-official/dkg-storage';
import { sealPredicates, type AssertionSealArchive } from './assertion-seal-archive.js';
import { PUBLIC_DRAFT_RECEIPT as RECEIPT } from './assertion-lifecycle-record.js';
import { assertionLayerPointerQuad, SWM_CURRENT_ASSERTION_PRED } from './metadata.js';

const DKG = 'http://dkg.io/ontology/';


export function draftDigest(rows: Quad[]) {
  const terms = rows.map(q => JSON.stringify([q.subject, q.predicate, canonicalizeRdfObjectTerm(q.object)]));
  return ethers.id(JSON.stringify([...new Set(terms)].sort()));
}

export interface SealTransition {
  copy?: ReturnType<AssertionSealArchive['plan']>;
  sharedRoot?: string;
}

/** One DELETE/INSERT transaction, including generated event identities and the
 * seal transition. Keep the confirmed VM archive separate from SWM retries.
 * No other writer's metadata or unrelated predicates are deleted. */
export async function commitPublicDraft(
  store: TripleStore,
  draft: { graphUri: string; metaGraph: string; lifecycleSubject: string; preserved: Quad[]; lifecycleQuads: Quad[] },
  next: Quad[], digest: string, activeSubjects: string[], transition: SealTransition, written: Quad[],
): Promise<void> {
  if (!supportsAtomicSparqlModify(store)) throw new Error('Store does not support atomic public draft replacement');
  const { graphUri: graph, metaGraph: meta, lifecycleSubject: subject, preserved, lifecycleQuads } = draft;
  const { copy, sharedRoot } = transition;
  const metadata = [...lifecycleQuads, ...written, { subject, graph: meta, predicate: RECEIPT, object: digest },
    { subject: graph, predicate: DKG + 'memoryLayer', object: '"WM"', graph: meta },
    ...preserved.filter(q => !lifecycleQuads.some(row => row.subject === subject && row.predicate === q.predicate))];
  const deletes: AtomicDeleteScope[] = [
    { graph }, { graph: meta, subjects: [subject] },
    { graph: meta, subjects: activeSubjects, predicates: sealPredicates },
  ];
  const inserts = [next.map(q => ({ ...q, graph })), metadata];
  if (sharedRoot !== undefined) {
    const previous = metadata.findIndex(q => q.subject === subject && q.predicate === SWM_CURRENT_ASSERTION_PRED);
    if (previous >= 0) metadata.splice(previous, 1);
    metadata.push(assertionLayerPointerQuad(subject, SWM_CURRENT_ASSERTION_PRED, sharedRoot, meta));
  }
  if (copy) {
    deletes.push(copy.delete);
    inserts.push(copy.insert.quads);
  }
  const plan = renderScopedAtomicModify(deletes, inserts);
  if (!plan) throw new Error('Public draft transaction too large');
  if (!await tryUpdateWithTouchedGraphs(store, plan.update, plan.writtenGraphs, { writtenGraphs: plan.writtenGraphs }))
    throw new Error('Store does not support atomic public draft replacement');
}
