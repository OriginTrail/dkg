// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';
import { assertSafeIri, parseReadGraphIri, readGraphStateGraphIri } from '@origintrail-official/dkg-core';
import { READ_GRAPH_STATE_PREDICATES } from './state.js';

/** All operations run in the same transaction as the caller's write; no marker can escape it. */
export function memberRevisionChange(readGraph: string, members: readonly string[], serialUpdates = true): { before: string[]; after: string[] } {
  if (!members.length) return { before: [], after: [] };
  const key = parseReadGraphIri(readGraph);
  if (!key) throw new Error(`Invalid read graph: ${readGraph}`);
  const state = `<${assertSafeIri(readGraphStateGraphIri(key.scope.contextGraphId))}>`;
  const subject = `<${assertSafeIri(readGraph)}>`;
  const marker = `<urn:dkg:member-presence:${randomUUID()}>`;
  const revision = `<${READ_GRAPH_STATE_PREDICATES.memberRevision}>`;
  const witness = `<${READ_GRAPH_STATE_PREDICATES.memberRevisionWitnesses}>`;
  const nextWitness = `"${randomUUID()}"`;
  const values = `VALUES ?member { ${members.map(graph => `<${assertSafeIri(graph)}>`).join(' ')} }`;
  const present = 'GRAPH ?member { ?memberSubject ?memberPredicate ?memberObject }';
  const remembered = `GRAPH ${state} { ${subject} ${marker} ?member }`;
  const changed = `${values}
    BIND(EXISTS { ${present} } AS ?presentAfter)
    BIND(EXISTS { ${remembered} } AS ?presentBefore)
    FILTER(?presentAfter != ?presentBefore)`;
  return {
    before: [`INSERT { GRAPH ${state} { ${subject} ${marker} ?member } } WHERE { ${values} FILTER EXISTS { ${present} } }`],
    after: [
      // Multiple changed members produce the same next counter triple, hence one advance per write.
      `DELETE { GRAPH ${state} { ${subject} ${revision} ?revision } }
INSERT { GRAPH ${state} { ${subject} ${revision} ?nextRevision } }
WHERE { GRAPH ${state} { ${subject} ${revision} ?revision }
  { SELECT (MAX(?storedRevision) AS ?maxRevision) WHERE { GRAPH ${state} { ${subject} ${revision} ?storedRevision } } }
  ${changed} BIND(?maxRevision + 1 AS ?nextRevision) }`,
      // A snapshot-isolated writer can lose a counter increment. Unique witnesses survive
      // concurrent commits; the next writer replaces every witness it actually observed.
      // Such backends fence all writes: an overlapping delete can invalidate an insertion's
      // assumption that its graph was already nonempty.
      `DELETE { GRAPH ${state} { ${subject} ${witness} ?oldWitness } }
INSERT { GRAPH ${state} { ${subject} ${witness} ${nextWitness} } }
WHERE { GRAPH ${state} { ${subject} ${revision} ?currentRevision }
  OPTIONAL { GRAPH ${state} { ${subject} ${witness} ?oldWitness } }
  ${serialUpdates ? changed : ''} }`,
      `DELETE WHERE { GRAPH ${state} { ${subject} ${marker} ?member } }`,
    ],
  };
}
