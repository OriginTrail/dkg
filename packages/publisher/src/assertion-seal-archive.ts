// SPDX-License-Identifier: Apache-2.0
import {
  createGraphKnowledgeAssetScope, type AssertionSeal,
  ASSERTION_SEAL_PREDICATES, assertionSealArchiveSubjects, contextGraphAssertionUri, contextGraphPrivateUri, contextGraphSubGraphPrivateUri,
} from '@origintrail-official/dkg-core';
import { ethers } from 'ethers';
import { renderScopedAtomicModify, supportsAtomicSparqlModify, tryUpdateWithTouchedGraphs, type Quad, type TripleStore } from '@origintrail-official/dkg-storage';
import { readConfirmedAssertionVersion } from './materialization-assertion-version.js';
import { matchesReservation, readAssertionLifecycleRecord } from './assertion-lifecycle-record.js';
import { VM_CURRENT_ASSERTION_PRED } from './metadata.js';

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

/** If cleanup failed after publication, the only seal for the confirmed VM
 * version may be in the shared slot. The caller still checks the VM payload. */
export async function provesConfirmedVersion(
  store: TripleStore, contextGraphId: string, author: string, name: string, subGraphName: string | undefined, seal: AssertionSeal,
) {
  if (!seal.kaUal || !seal.assertionVersion) return false;
  const lifecycle = await readAssertionLifecycleRecord(store, contextGraphId, author, name, subGraphName, 'strict-reservation');
  if (!matchesReservation(lifecycle, createGraphKnowledgeAssetScope(seal.kaUal, seal.assertionVersion))) return false;
  const roots = lifecycle.bindings.filter(row => row.p === VM_CURRENT_ASSERTION_PRED);
  return roots.length === 1 && roots[0]!.o === JSON.stringify(ethers.hexlify(seal.merkleRoot).slice(2))
    && await readConfirmedAssertionVersion(store, contextGraphId, seal.kaUal) === String(seal.assertionVersion);
}

export async function writeSealArchive(
  store: TripleStore, copy: NonNullable<ReturnType<AssertionSealArchive['plan']>>,
  remove: (pattern: { graph: string; subject: string; predicate: string }) => Promise<unknown>,
) {
  const { graph, subjects, predicates } = copy.delete;
  if (supportsAtomicSparqlModify(store)) {
    const plan = renderScopedAtomicModify([copy.delete], [copy.insert.quads]);
    if (!plan || !await tryUpdateWithTouchedGraphs(store, plan.update, plan.writtenGraphs, { writtenGraphs: plan.writtenGraphs })) {
      throw new Error('Atomic seal archive update unavailable');
    }
    return;
  }
  for (const predicate of predicates) await remove({ graph, subject: subjects[0]!, predicate });
  await store.insert(copy.insert.quads);
}
