// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';
import { assertSafeIri, parseReadGraphIri, readGraphStateGraphIri } from '@origintrail-official/dkg-core';
import { READ_GRAPH_STATE_PREDICATES } from './state.js';

/** All operations run in the same transaction as the caller's write. */
export function memberRevisionChange(readGraph: string, members: readonly string[], serialUpdates = true): { before: string[]; after: string[] } {
  if (!members.length) return { before: [], after: [] };
  const key = parseReadGraphIri(readGraph);
  if (!key) throw new Error(`Invalid read graph: ${readGraph}`);
  const state = `<${assertSafeIri(readGraphStateGraphIri(key.scope.contextGraphId))}>`;
  const subject = `<${assertSafeIri(readGraph)}>`;
  const revision = `<${READ_GRAPH_STATE_PREDICATES.memberRevision}>`;
  // Delete only witnesses visible in this transaction. Concurrent writers insert distinct
  // witnesses; a later writer that observes both compacts them into one fresh witness.
  const replace = (condition = '') => `DELETE { GRAPH ${state} { ${subject} ${revision} ?old } }
INSERT { GRAPH ${state} { ${subject} ${revision} "${randomUUID()}" } }
WHERE { GRAPH ${state} { ${subject} ${revision} ?old } ${condition} }`;
  // A concurrent deletion can invalidate an insert's belief that its member was nonempty.
  // Snapshot backends therefore fence every maintained write, without presence markers.
  if (!serialUpdates) return { before: [], after: [replace()] };
  const marker = `<urn:dkg:member-presence:${randomUUID()}>`;
  const values = `VALUES ?member { ${members.map(graph => `<${assertSafeIri(graph)}>`).join(' ')} }`;
  const present = 'GRAPH ?member { ?memberSubject ?memberPredicate ?memberObject }';
  const remembered = `GRAPH ${state} { ${subject} ${marker} ?member }`;
  return {
    before: [`INSERT { GRAPH ${state} { ${subject} ${marker} ?member } } WHERE { ${values} FILTER EXISTS { ${present} } }`],
    after: [replace(`${values}
      BIND(EXISTS { ${present} } AS ?presentAfter)
      BIND(EXISTS { ${remembered} } AS ?presentBefore)
      FILTER(?presentAfter != ?presentBefore)`),
      `DELETE WHERE { GRAPH ${state} { ${subject} ${marker} ?member } }`],
  };
}
