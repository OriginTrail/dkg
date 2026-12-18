// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';
import { ASSERTION_NAMED_GRAPH_PREFIX } from './assertion-scoped-graphs.js';
import { ethers } from 'ethers';
import { canonicalizeRdfObjectTerm } from '@origintrail-official/dkg-rdf-utils';
import {
  renderScopedAtomicModify, type AtomicDeleteScope, supportsAtomicSparqlModify, tryUpdateWithTouchedGraphs,
  type Quad, type TripleStore,
} from '@origintrail-official/dkg-storage';
import { sealPredicates, type planSealCopies } from './assertion-seal-archive.js';
import { SWM_SHARE_COMPLETE_PRED } from './shared-memory-author-seal.js';
import { DRAFT_VM_BASE, PUBLIC_DRAFT_RECEIPT as RECEIPT, type AssertionLifecycleRecord } from './assertion-lifecycle-record.js';
import { assertionLayerPointerQuad, SWM_CURRENT_ASSERTION_PRED } from './metadata.js';

const DKG = 'http://dkg.io/ontology/';


export function draftReceipt(rows: Quad[]) {
  const terms = rows.map(q => JSON.stringify([q.subject, q.predicate, canonicalizeRdfObjectTerm(q.object)]));
  return JSON.stringify(ethers.id(JSON.stringify([...new Set(terms)].sort())));
}

export type SealTransition =
  | { kind: 'keep' | 'retire-shared' }
  | { kind: 'vm' | 'shared'; root: string; copies: Awaited<ReturnType<typeof planSealCopies>> };

export function draftVmBaseQuad(subject: string, graph: string, root: string): Quad {
  return { subject, graph, predicate: DRAFT_VM_BASE, object: JSON.stringify(ethers.hexlify(root).slice(2)) };
}

type PreparedDraft = {
  graphUri: string; metaGraph: string; lifecycleSubject: string; preserved: Quad[]; lifecycleQuads: Quad[];
};

export function prepareReplacement(
  draft: PreparedDraft, digest: string, transition: SealTransition, written: Quad[],
) {
  const { graphUri: graph, metaGraph: meta, lifecycleSubject: subject, preserved, lifecycleQuads } = draft;
  const metadata = [...lifecycleQuads, ...written, { subject, graph: meta, predicate: RECEIPT, object: digest },
    { subject: graph, predicate: DKG + 'memoryLayer', object: '"WM"', graph: meta }];
  if (transition.kind === 'vm') metadata.push(draftVmBaseQuad(subject, meta, transition.root));
  if (transition.kind === 'shared') metadata.push(assertionLayerPointerQuad(subject, SWM_CURRENT_ASSERTION_PRED, transition.root, meta));
  const replaced = new Set(metadata.filter(row => row.subject === subject).map(row => row.predicate));
  if (transition.kind === 'retire-shared') {
    replaced.add(SWM_CURRENT_ASSERTION_PRED);
    replaced.add(SWM_SHARE_COMPLETE_PRED);
  }
  metadata.push(...preserved.filter(q => !replaced.has(q.predicate)));
  return { graph, meta, subject, metadata, copies: 'copies' in transition ? transition.copies : [] };
}

/** Commit the complete plan once. Only active seals and the lifecycle
 * subject are cleared, so retries preserve previously committed events. */
export async function commitPublicDraft(
  store: TripleStore, replacement: ReturnType<typeof prepareReplacement>, next: Quad[], seals: ReadonlyMap<string, Quad[]>,
  expected: AssertionLifecycleRecord, current: Quad[], privateGraph: string,
): Promise<void> {
  if (!supportsAtomicSparqlModify(store)) throw new Error('Store does not support atomic public draft replacement');
  const { graph, meta, subject, metadata, copies } = replacement;
  const deletes: AtomicDeleteScope[] = [
    { graph }, { graph: meta, subjects: [subject] },
    { graph: meta, subjects: [graph], predicates: [DKG + 'memoryLayer'] },
    { graph: meta, subjects: [...seals.keys()], predicates: sealPredicates },
  ];
  // Even an identical replacement gets a fresh generation. A successful
  // transport response alone cannot distinguish a conditional no-op.
  const marker = { subject, graph: meta, predicate: DKG + 'publicDraftCommit', object: JSON.stringify(randomUUID()) };
  const inserts = [next.map(q => ({ ...q, graph })), [...metadata, marker]];
  for (const copy of copies) {
    deletes.push(copy.delete);
    inserts.push(copy.insert.quads);
  }
  // Guard even absent and partially cleared seals. A delayed update may
  // otherwise erase the only proof of an interrupted finalization.
  const plan = renderScopedAtomicModify(deletes, inserts, [
    { kind: 'subject', graph: meta, subject, bindings: expected.bindings },
    { kind: 'graph', graph, quads: current },
    { kind: 'graph', graph: privateGraph, quads: [] },
    { kind: 'empty-prefix', prefix: graph + ASSERTION_NAMED_GRAPH_PREFIX },
    ...Array.from(seals, ([active, rows]) => ({
      kind: 'subject' as const, graph: meta, subject: active, predicates: sealPredicates,
      bindings: rows.filter(q => sealPredicates.some(p => p === q.predicate)).map(q => ({ p: q.predicate, o: q.object })),
    })),
  ]);
  if (!plan) throw new Error('Public draft transaction too large');
  if (!await tryUpdateWithTouchedGraphs(store, plan.update, plan.writtenGraphs, { writtenGraphs: plan.writtenGraphs }))
    throw new Error('Store does not support atomic public draft replacement');
  const check = await store.query(`ASK { GRAPH <${meta}> { <${subject}> <${marker.predicate}> ${marker.object} } }`);
  if (check.type !== 'boolean' || !check.value) throw new Error('Public draft lifecycle changed during replacement');
}
