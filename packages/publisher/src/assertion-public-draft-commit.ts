// SPDX-License-Identifier: Apache-2.0
import { ethers } from 'ethers';
import { canonicalizeRdfObjectTerm } from '@origintrail-official/dkg-rdf-utils';
import {
  renderScopedAtomicModify, type AtomicDeleteScope, supportsAtomicSparqlModify, tryUpdateWithTouchedGraphs,
  type Quad, type TripleStore,
} from '@origintrail-official/dkg-storage';
import { sealPredicates, type AssertionSealArchive } from './assertion-seal-archive.js';
import { SWM_SHARE_COMPLETE_PRED } from './shared-memory-author-seal.js';
import { PUBLIC_DRAFT_RECEIPT as RECEIPT } from './assertion-lifecycle-record.js';
import { assertionLayerPointerQuad, SWM_CURRENT_ASSERTION_PRED } from './metadata.js';

const DKG = 'http://dkg.io/ontology/';


export function draftDigest(rows: Quad[]) {
  const terms = rows.map(q => JSON.stringify([q.subject, q.predicate, canonicalizeRdfObjectTerm(q.object)]));
  return ethers.id(JSON.stringify([...new Set(terms)].sort()));
}

export interface SealTransition {
  copy?: ReturnType<AssertionSealArchive['plan']>;
  /** Missing keeps the pointer. Null retires it and its completion marker. */
  sharedRoot?: string | null;
}

type PreparedDraft = {
  graphUri: string; metaGraph: string; lifecycleSubject: string; preserved: Quad[]; lifecycleQuads: Quad[];
};

export function prepareReplacement(
  draft: PreparedDraft, digest: string, { copy, sharedRoot }: SealTransition, written: Quad[],
) {
  const { graphUri: graph, metaGraph: meta, lifecycleSubject: subject, preserved, lifecycleQuads } = draft;
  const metadata = [...lifecycleQuads, ...written, { subject, graph: meta, predicate: RECEIPT, object: digest },
    { subject: graph, predicate: DKG + 'memoryLayer', object: '"WM"', graph: meta }];
  if (sharedRoot) metadata.push(assertionLayerPointerQuad(subject, SWM_CURRENT_ASSERTION_PRED, sharedRoot, meta));
  const replaced = new Set(metadata.filter(row => row.subject === subject).map(row => row.predicate));
  if (sharedRoot === null) {
    replaced.add(SWM_CURRENT_ASSERTION_PRED);
    replaced.add(SWM_SHARE_COMPLETE_PRED);
  }
  metadata.push(...preserved.filter(q => !replaced.has(q.predicate)));
  return { graph, meta, subject, metadata, copy };
}

/** Commit the complete plan once. Only active seals and the lifecycle
 * subject are cleared, so retries preserve previously committed events. */
export async function commitPublicDraft(
  store: TripleStore, replacement: ReturnType<typeof prepareReplacement>, next: Quad[], activeSubjects: string[],
): Promise<void> {
  if (!supportsAtomicSparqlModify(store)) throw new Error('Store does not support atomic public draft replacement');
  const { graph, meta, subject, metadata, copy } = replacement;
  const deletes: AtomicDeleteScope[] = [
    { graph }, { graph: meta, subjects: [subject] },
    { graph: meta, subjects: [graph], predicates: [DKG + 'memoryLayer'] },
    { graph: meta, subjects: activeSubjects, predicates: sealPredicates },
  ];
  const inserts = [next.map(q => ({ ...q, graph })), metadata];
  if (copy) {
    deletes.push(copy.delete);
    inserts.push(copy.insert.quads);
  }
  const plan = renderScopedAtomicModify(deletes, inserts);
  if (!plan) throw new Error('Public draft transaction too large');
  if (!await tryUpdateWithTouchedGraphs(store, plan.update, plan.writtenGraphs, { writtenGraphs: plan.writtenGraphs }))
    throw new Error('Store does not support atomic public draft replacement');
}
