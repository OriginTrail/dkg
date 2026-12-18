// SPDX-License-Identifier: Apache-2.0
import {
  ASSERTION_SEAL_PREDICATES, assertionSealArchiveSubjects, contextGraphAssertionUri, contextGraphPrivateUri, contextGraphSubGraphPrivateUri,
} from '@origintrail-official/dkg-core';
import { renderScopedAtomicModify, supportsAtomicSparqlModify, tryUpdateWithTouchedGraphs, type Quad, type TripleStore } from '@origintrail-official/dkg-storage';
export const sealPredicates = Object.freeze(Object.values(ASSERTION_SEAL_PREDICATES));
const fields = new Set<string>(sealPredicates);

/** The original slot can hold VM or pre-upgrade SWM. All new SWM
 * writes use a dedicated SWM slot so they never overwrite VM proof. */
export function assertionSealArchive(contextGraphId: string, name: string, agentAddress: string, subGraphName?: string) {
  const graph = subGraphName
    ? contextGraphSubGraphPrivateUri(contextGraphId, subGraphName) : contextGraphPrivateUri(contextGraphId);
  const { original, shared } = assertionSealArchiveSubjects(
    contextGraphAssertionUri(contextGraphId, agentAddress, name, subGraphName),
  );
  function role(subject: string) {
    return subject === shared ? 'shared' : subject === original ? 'original' : 'active';
  }
  return {
    graph, role,
    subjects: [original, shared],
    candidates(layer: 'swm' | 'vm') {
      return (layer === 'swm' ? [shared, original] : [original, shared]).map(subject => ({ subject, graph }));
    },
    plan(loaded: { subject: string; quads: Quad[] }, target: 'vm' | 'swm') {
      const subject = target === 'swm' ? shared : original;
      if (loaded.subject === subject) return undefined;
      const quads = loaded.quads.filter(q => fields.has(q.predicate)).map(q => ({ ...q, graph, subject }));
      return { delete: { graph, subjects: [subject], predicates: sealPredicates }, insert: { graph, quads } };
    },
  };
}
export type AssertionSealArchive = ReturnType<typeof assertionSealArchive>;

type ArchiveCopy = NonNullable<ReturnType<AssertionSealArchive['plan']>>;

/** Preserve the predecessor first, including when a store must perform the
 * writes sequentially. An existing destination needs no rewrite or proof. */
export async function planSealCopies(
  archive: AssertionSealArchive, loaded: { subject: string; quads: Quad[] }, layer: 'vm' | 'swm',
  displaced: () => Promise<ArchiveCopy | undefined>,
): Promise<ArchiveCopy[]> {
  const copy = archive.plan(loaded, layer);
  if (!copy) return [];
  const predecessor = layer === 'swm' && await displaced();
  return predecessor ? [predecessor, copy] : [copy];
}

export async function writeSealArchive(
  store: TripleStore, copies: ArchiveCopy[],
  remove: (pattern: { graph: string; subject: string; predicate: string }) => Promise<unknown>,
  active?: { graph: string; subjects: string[] },
) {
  if (supportsAtomicSparqlModify(store)) {
    const deletes = copies.map(copy => copy.delete);
    if (active) deletes.push({ ...active, predicates: sealPredicates });
    const plan = renderScopedAtomicModify(deletes, copies.map(copy => copy.insert.quads));
    if (!plan || !await tryUpdateWithTouchedGraphs(store, plan.update, plan.writtenGraphs, { writtenGraphs: plan.writtenGraphs })) {
      throw new Error('Atomic seal archive update unavailable');
    }
    return;
  }
  // On fallback stores the predecessor copy must finish before overwriting
  // its slot, and the active rows must survive until every copy succeeds.
  for (const copy of copies) {
    const { graph, subjects, predicates } = copy.delete;
    for (const predicate of predicates) await remove({ graph, subject: subjects[0]!, predicate });
    await store.insert(copy.insert.quads);
  }
  if (active) {
    for (const subject of active.subjects) {
      for (const predicate of sealPredicates) await remove({ graph: active.graph, subject, predicate });
    }
  }
}

export async function clearSealsAtomically(
  store: TripleStore, archive: AssertionSealArchive, meta: string, active: string[],
): Promise<boolean> {
  if (!supportsAtomicSparqlModify(store)) return false;
  const plan = renderScopedAtomicModify([
    { graph: meta, subjects: active, predicates: sealPredicates },
    { graph: archive.graph, subjects: archive.subjects, predicates: sealPredicates },
  ], []);
  if (!plan || !await tryUpdateWithTouchedGraphs(store, plan.update, plan.writtenGraphs, { writtenGraphs: plan.writtenGraphs }))
    throw new Error('Atomic seal clear unavailable');
  return true;
}
