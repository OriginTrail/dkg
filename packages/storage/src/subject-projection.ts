// SPDX-License-Identifier: Apache-2.0
import {
  assertSafeIri, inspectWritableSparqlTerm, SparqlTermValidationError, sparqlString, type SparqlTermContext,
} from '@origintrail-official/dkg-core';
import type { Quad, TripleStore, QueryOptions } from './triple-store.js';
import { UnsupportedTripleStoreCapabilityError } from './unsupported-capability-error.js';

/** Replace a root's projection and optionally the subjects linked by a known predicate family. */
export interface SubjectProjection {
  readonly graph: string;
  readonly root: string;
  readonly keepPredicates: readonly string[];
  readonly related?: { readonly subjectPrefix: string; readonly anchors: readonly string[] };
}

// Match the adapters' write policy for every IRI, including literal datatypes.
// Preparation runs before the caller's final activation check and before I/O.
function writeTerm(value: string, context: SparqlTermContext): string {
  const { rendered, iriFailure } = inspectWritableSparqlTerm(value, context);
  if (iriFailure) {
    throw new SparqlTermValidationError(
      `Invalid ${iriFailure.kind} in subject projection ${iriFailure.position}`, iriFailure.termKind,
    );
  }
  return rendered;
}

function predicate(value: string): string {
  return writeTerm(value, { position: 'predicate' });
}

function renderProjection(selection: SubjectProjection, snapshot: readonly Quad[]) {
  const graph = assertSafeIri(selection.graph);
  const target = writeTerm(graph, { position: 'graph' });
  const root = writeTerm(selection.root, { position: 'subject' });
  const keep = selection.keepPredicates.map(predicate);
  const rootRows = `GRAPH ${target} {
    ${root} ?stalePredicate ?staleObject .
    ${keep.length ? `FILTER (?stalePredicate NOT IN (${keep.join(', ')}))` : ''}
  }
  BIND(${root} AS ?staleSubject)`;

  let staleRows = rootRows;
  if (selection.related) {
    const { subjectPrefix, anchors } = selection.related;
    if (!subjectPrefix || !anchors.length) throw new Error('Related subjects require a prefix and anchor predicates');
    // sparql-scan-allow: R4 -- subject discovery uses indexed predicate anchors in one graph.
    staleRows = `{ SELECT DISTINCT ?staleSubject ?stalePredicate ?staleObject WHERE {
      { ${rootRows} }
      UNION
      {
        GRAPH ${target} {
          VALUES ?anchor { ${anchors.map(predicate).join(' ')} }
          ?staleSubject ?anchor ?authorityValue .
          FILTER(STRSTARTS(STR(?staleSubject), ${sparqlString(subjectPrefix)}))
          ?staleSubject ?stalePredicate ?staleObject .
        }
      }
    } }`;
  }
  const freshRows = `VALUES (?freshSubject ?freshPredicate ?freshObject) { ${snapshot.map(quad => {
    if (quad.graph !== graph) throw new Error('Subject projection spans multiple graphs');
    const subject = writeTerm(quad.subject, { position: 'subject' });
    const predicate = writeTerm(quad.predicate, { position: 'predicate' });
    const object = writeTerm(quad.object, { position: 'object' });
    return `(${subject} ${predicate} ${object})`;
  }).join('\n')} }`;

  // Oxigraph can lose rows present in both templates. Exclude exact overlap
  // from DELETE while keeping replacement in one atomic MODIFY.
  const statement = `DELETE { GRAPH ${target} { ?staleSubject ?stalePredicate ?staleObject . } }
    INSERT { GRAPH ${target} { ?freshSubject ?freshPredicate ?freshObject . } }
    WHERE {
      {
        ${staleRows}
        FILTER NOT EXISTS {
          ${freshRows}
          FILTER(sameTerm(?freshSubject, ?staleSubject) && sameTerm(?freshPredicate, ?stalePredicate) && sameTerm(?freshObject, ?staleObject))
        }
      }
      UNION { ${freshRows} }
    }`;

  return Object.freeze({ graph, statement });
}

/**
 * An immutable, single-graph MODIFY. Only a validated selection and snapshot
 * can construct one. Neither raw SPARQL nor an update hint can supply its target.
 */
export class PreparedSubjectProjection {
  readonly #plan: ReturnType<typeof renderProjection>;

  constructor(selection: SubjectProjection, snapshot: readonly Quad[]) {
    this.#plan = renderProjection(selection, snapshot);
  }

  static read(projection: PreparedSubjectProjection) {
    return projection.#plan;
  }
}

/** Decorators receive the structured operation. An update backend receives one MODIFY. */
export async function dispatchSubjectProjection(
  store: TripleStore, projection: PreparedSubjectProjection, options?: QueryOptions,
): Promise<void> {
  if (store.replaceSubjectProjection) return store.replaceSubjectProjection(projection, options);
  if (!store.update) throw new UnsupportedTripleStoreCapabilityError('update', 'SubjectProjection');
  const { graph, statement } = PreparedSubjectProjection.read(projection);
  await store.update(statement, { ...options, touchedGraphs: [graph], writtenGraphs: [graph] });
}

export async function tryReplaceSubjectProjection(
  store: TripleStore, projection: PreparedSubjectProjection, options?: QueryOptions,
): Promise<boolean> {
  try {
    await dispatchSubjectProjection(store, projection, options);
    return true;
  } catch (error) {
    if (error instanceof UnsupportedTripleStoreCapabilityError && error.capability === 'update') return false;
    throw error;
  }
}
