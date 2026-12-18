// SPDX-License-Identifier: Apache-2.0
import {
  type AssertionSeal, parseAssertionSealQuads, assertSafeIri, ASSERTION_SEAL_PREDICATES, assertionSealArchiveSubjects, contextGraphAssertionUri, contextGraphPrivateUri, contextGraphSubGraphPrivateUri,
} from '@origintrail-official/dkg-core';
import { findTripleStoreCapability, renderAtomicSnapshotAsk, type AtomicWriteGuard, renderScopedAtomicModify, supportsAtomicSparqlModify, tryUpdateWithTouchedGraphs, type Quad, type TripleStore } from '@origintrail-official/dkg-storage';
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

type SubjectGuard = Extract<AtomicWriteGuard, { kind: 'subject' }>;
export interface SealSnapshot {
  seals: Array<{ seal: AssertionSeal; subject: string; quads: Quad[] }>;
  activeSubjects: string[];
  lifecycle: SubjectGuard;
  activeFields: { p: string; o: string }[];
  guards: SubjectGuard[];
}

function bindings(rows: Quad[]) {
  return rows.filter(q => fields.has(q.predicate)).map(q => ({ p: q.predicate, o: q.object }));
}

/** Keep raw, even torn or absent, fields alongside the usable candidates. */
export async function readSealSnapshot(
  store: TripleStore, archive: AssertionSealArchive, activeSubjects: string[], layer: 'vm' | 'swm', lifecycle: SubjectGuard,
): Promise<SealSnapshot> {
  const result: SealSnapshot = { activeSubjects, seals: [], lifecycle, activeFields: [], guards: [lifecycle] };
  const candidates = [
    ...new Set(activeSubjects),
  ].map(subject => ({ subject, graph: lifecycle.graph })).concat(archive.candidates(layer));
  for (const { graph, subject } of candidates) {
    const read = await store.query(`CONSTRUCT { <${assertSafeIri(subject)}> ?p ?o } WHERE {
      GRAPH <${assertSafeIri(graph)}> { <${subject}> ?p ?o }
    }`);
    if (read.type !== 'quads') throw new Error('Cannot verify assertion seal snapshot');
    const quads = read.quads;
    const terms = bindings(quads);
    if (graph === lifecycle.graph) result.activeFields.push(...terms);
    result.guards.push({ kind: 'subject', graph, subject, predicates: sealPredicates, bindings: terms });
    try {
      const seal = parseAssertionSealQuads(quads, subject);
      if (seal) result.seals.push({ seal, subject, quads });
    } catch { /* A torn clear must still be guarded, never used as a source. */ }
  }
  return result;
}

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
  store: TripleStore, copies: ArchiveCopy[], snapshot: SealSnapshot,
  remove: (pattern: { graph: string; subject: string; predicate: string }) => Promise<unknown>,
  active?: { graph: string; subjects: string[] },
) {
  if (supportsAtomicSparqlModify(store)) {
    const deletes = copies.map(copy => copy.delete);
    if (active) deletes.push({ ...active, predicates: sealPredicates });
    const expected = snapshot.guards.map(guard => {
      const copy = copies.find(({ insert }) => insert.graph === guard.graph && insert.quads[0]?.subject === guard.subject);
      if (copy) return { ...guard, bindings: bindings(copy.insert.quads) };
      if (guard.graph === active?.graph && active.subjects.includes(guard.subject)) return { ...guard, bindings: [] };
      return guard;
    });
    const plan = renderScopedAtomicModify(deletes, copies.map(copy => copy.insert.quads), snapshot.guards);
    await commitGuardedModify(store, plan, renderAtomicSnapshotAsk(expected), 'Assertion lifecycle or seals changed during archival');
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

export async function commitGuardedModify(
  store: TripleStore, plan: ReturnType<typeof renderScopedAtomicModify>, check: string, conflict: string,
) {
  if (!plan || !await tryUpdateWithTouchedGraphs(store, plan.update, plan.writtenGraphs, { writtenGraphs: plan.writtenGraphs }))
    throw new Error('Atomic seal update unavailable');
  const owner = findTripleStoreCapability(store, (value): value is TripleStore =>
    (value as TripleStore)?.atomicSparqlModify === true);
  const unconfirmed = (cause?: unknown) => Object.assign(new Error(
    'Cannot confirm the guarded write. Read back the draft and seals before retrying.', { cause },
  ), { code: 'ASSERTION_WRITE_UNCONFIRMED' });
  // A replica can trail an acknowledged update. Only repeat the read of
  // this exact commit, never the guarded mutation or the signed payload.
  for (const delay of [0, 100, 300, 700, 1000]) {
    if (delay) await new Promise(resolve => setTimeout(resolve, delay));
    const result = await store.query(check).catch(cause => { throw unconfirmed(cause); });
    if (result.type !== 'boolean') throw unconfirmed();
    if (result.value) return;
    if (owner?.atomicSparqlReadback) throw new Error(conflict);
  }
  throw unconfirmed();
}

export async function clearSealsAtomically(
  store: TripleStore, archive: AssertionSealArchive, meta: string, snapshot: SealSnapshot,
): Promise<boolean> {
  if (!supportsAtomicSparqlModify(store)) return false;
  const plan = renderScopedAtomicModify([
    { graph: meta, subjects: snapshot.activeSubjects, predicates: sealPredicates },
    { graph: archive.graph, subjects: archive.subjects, predicates: sealPredicates },
  ], [], snapshot.guards);
  const expected = snapshot.guards.map(guard => guard.predicates ? { ...guard, bindings: [] } : guard);
  await commitGuardedModify(store, plan, renderAtomicSnapshotAsk(expected), 'Assertion lifecycle or seals changed during archival');
  return true;
}
