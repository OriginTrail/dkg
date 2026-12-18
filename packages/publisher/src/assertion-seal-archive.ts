// SPDX-License-Identifier: Apache-2.0
import {
  type AssertionSeal, parseAssertionSealQuads, assertSafeIri, ASSERTION_SEAL_PREDICATES, assertionSealArchiveSubjects, contextGraphAssertionUri, contextGraphPrivateUri, contextGraphSubGraphPrivateUri,
} from '@origintrail-official/dkg-core';
import { withBoundedGraphGuards, executeGuardedModify, renderAtomicSnapshotAsk, type AtomicWriteGuard, renderScopedAtomicModify, supportsAtomicSparqlModify, type Quad, type TripleStore } from '@origintrail-official/dkg-storage';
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
      return { graph, subject, quads };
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
  // One consistent read. A distinct template subject for each exact pair
  // preserves RDF terms (including torn rows) and scopes empty slots.
  const pairs = candidates.map(({ graph, subject }, i) =>
    `{ GRAPH <${assertSafeIri(graph)}> { <${assertSafeIri(subject)}> ?p ?o }
       BIND(<urn:dkg:seal-slot:${i}> AS ?slot) }`);
  const read = await store.query(`CONSTRUCT { ?slot ?p ?o } WHERE { ${pairs.join(' UNION ')} }`);
  if (read.type !== 'quads') throw new Error('Cannot verify assertion seal snapshot');
  for (const [i, { graph, subject }] of candidates.entries()) {
    const quads = read.quads.filter(q => q.subject === 'urn:dkg:seal-slot:' + i).map(q => ({ ...q, graph, subject }));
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
  displaced: () => Promise<{ copy: ArchiveCopy | undefined; guards: AtomicWriteGuard[] } | undefined>,
): Promise<{ copies: ArchiveCopy[]; guards: AtomicWriteGuard[] }> {
  const copy = archive.plan(loaded, layer);
  if (!copy) return { copies: [], guards: [] };
  const predecessor = layer === 'swm' ? await displaced() : undefined;
  return {
    copies: predecessor?.copy ? [predecessor.copy, copy] : [copy],
    guards: predecessor?.guards ?? [],
  };
}

function clearSlots(graph: string, subjects: string[]): ArchiveCopy[] {
  return subjects.map(subject => ({ graph, subject, quads: [] }));
}

export function sealDeleteScope({ graph, subject }: ArchiveCopy) {
  return { graph, subjects: [subject], predicates: sealPredicates };
}

async function commitSealChanges(store: TripleStore, changes: ArchiveCopy[], snapshot: SealSnapshot, source: AtomicWriteGuard[] = []) {
  const expected = snapshot.guards.map(guard => {
    const change = changes.find(row => row.graph === guard.graph && row.subject === guard.subject);
    return change ? { ...guard, bindings: bindings(change.quads) } : guard;
  });
  const plan = renderScopedAtomicModify(changes.map(sealDeleteScope),
    changes.filter(row => row.quads.length).map(row => row.quads), [...snapshot.guards, ...source]);
  // Source graphs are preconditions, not evidence of a completed archive.
  // If no seal changes, the source must still match to distinguish a no-op.
  const transitioned = expected.some((guard, i) => {
    const before = snapshot.guards[i]!.bindings;
    return guard.bindings.length !== before.length
      || guard.bindings.some(row => !before.some(b => b.p === row.p && b.o === row.o));
  });
  await commitGuardedModify(store, plan, renderAtomicSnapshotAsk(transitioned ? expected : [...expected, ...source]), 'Assertion lifecycle or seals changed during archival');
}

export async function writeSealArchive(
  store: TripleStore, copies: ArchiveCopy[], snapshot: SealSnapshot,
  remove: (pattern: { graph: string; subject: string; predicate: string }) => Promise<unknown>,
  active?: { graph: string; subjects: string[] },
  source: AtomicWriteGuard[] = [],
) {
  const changes = active ? [...copies, ...clearSlots(active.graph, active.subjects)] : copies;
  if (supportsAtomicSparqlModify(store)) {
    return withBoundedGraphGuards(store, source, guards => commitSealChanges(store, changes, snapshot, guards));
  }
  if (source.length) {
    // Sequential stores can only recheck immediately before the first write.
    const check = await store.query(renderAtomicSnapshotAsk([...snapshot.guards, ...source]));
    if (check.type !== 'boolean' || !check.value) throw new Error('Assertion lifecycle or seals changed during archival');
  }
  // Preserve the predecessor before its slot is reused. Active rows clear last.
  for (const { graph, subject, quads } of changes) {
    for (const predicate of sealPredicates) await remove({ graph, subject, predicate });
    if (quads.length) await store.insert(quads);
  }
}

export async function commitGuardedModify(
  store: TripleStore, plan: ReturnType<typeof renderScopedAtomicModify>, check: string, conflict: string,
) {
  if (!plan) throw new Error('Atomic seal update unavailable');
  const result = await executeGuardedModify(store, plan, check);
  if (result.kind === 'committed') return;
  if (result.kind === 'conflict') throw new Error(conflict);
  if (result.kind === 'unavailable') throw new Error('Atomic seal update unavailable');
  throw Object.assign(new Error(
    'Cannot confirm the guarded write. Read back the draft and seals before retrying.', { cause: result.cause },
  ), { code: 'ASSERTION_WRITE_UNCONFIRMED' });
}

export async function clearSealsAtomically(
  store: TripleStore, archive: AssertionSealArchive, meta: string, snapshot: SealSnapshot,
): Promise<boolean> {
  if (!supportsAtomicSparqlModify(store)) return false;
  await commitSealChanges(store, [
    ...clearSlots(meta, snapshot.activeSubjects), ...clearSlots(archive.graph, archive.subjects),
  ], snapshot);
  return true;
}
