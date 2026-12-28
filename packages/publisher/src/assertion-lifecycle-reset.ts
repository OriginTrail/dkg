// SPDX-License-Identifier: Apache-2.0
import { deleteByPatternWithoutCount, tryReplaceSubjectAtomically, type Quad, type TripleStore } from '@origintrail-official/dkg-storage';
import { readAssertionLifecycleSubjects } from './assertion-lifecycle-subjects.js';
import type { AssertionLifecycleRecord } from './assertion-lifecycle-record.js';

const DKG = 'http://dkg.io/ontology/';
const OPTIONS = { source: 'publisher.assertionCreate.resetLifecycle' };
/**
 * Without a single store update: the state goes first, so a record that was only partly reset reads as an asset with
 * no draft, and the next create resets it again. The layer goes last, because a claimed share without one is refused.
 */
const FIRST = `${DKG}state`;
const LAST = `${DKG}memoryLayer`;
const turn = (predicate: string): number => predicate === FIRST ? 0 : predicate === LAST ? 2 : 1;

/**
 * Start an asset's lifecycle record anew for a draft. `kept` holds its number, its reserved name, its version and its
 * published pointer: they are in the store at every moment, so a node that stops here never takes a new number for an
 * asset that has one.
 */
export async function resetAssertionLifecycle(store: TripleStore, { graph, subject, previous, kept, created }: {
  graph: string; subject: string; previous: AssertionLifecycleRecord['bindings']; kept: readonly Quad[]; created: readonly Quad[];
}): Promise<void> {
  const events = await readAssertionLifecycleSubjects(store, graph, subject);
  for (const { s } of events.type === 'bindings' ? events.bindings : []) {
    if (s && s !== subject) await deleteByPatternWithoutCount(store, { graph, subject: s });
  }
  const record = [...kept, ...created.filter(quad => quad.subject === subject)];
  if (!await tryReplaceSubjectAtomically(store, graph, subject, record, OPTIONS)) {
    const stays = new Set(kept.map(quad => quad.predicate));
    const stale = [...new Set(previous.map(row => row.p))].filter(predicate => !stays.has(predicate));
    for (const predicate of stale.sort((a, b) => turn(a) - turn(b))) {
      await deleteByPatternWithoutCount(store, { graph, subject, predicate }, OPTIONS);
    }
    await store.insert(record);
  }
  const others = created.filter(quad => quad.subject !== subject);
  if (others.length > 0) await store.insert(others);
}
