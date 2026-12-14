// SPDX-License-Identifier: Apache-2.0
import { assertSafeIri, formatSparqlTerm, sparqlIri, sparqlString } from '@origintrail-official/dkg-core';
import { tryUpdateWithTouchedGraphs, type Quad, type TripleStore, type UpdateOptions } from './triple-store.js';

/** Replace a root's projection and optionally the subjects linked by a known predicate family. */
export interface SubjectProjection {
  readonly graph: string;
  readonly root: string;
  readonly keepPredicates: readonly string[];
  readonly related?: { readonly subjectPrefix: string; readonly anchors: readonly string[] };
}

// Bind the validated graph to exactly the generated MODIFY. Decorators spread
// update options, so the inner token retains its identity. Losing that token
// or changing the statement restores the normal opaque UPDATE checks.
const projection = Symbol('subjectProjection');
const targets = new WeakMap<object, { graph: string; statement: string }>();

export function subjectProjectionTarget(statement: string, options?: UpdateOptions): string | undefined {
  const token = (options as (UpdateOptions & { [projection]?: object }) | undefined)?.[projection];
  const prepared = token && targets.get(token);
  return prepared?.statement === statement ? prepared.graph : undefined;
}

/** Snapshot and validate before a caller performs its final activation check. */
export function prepareSubjectProjection(
  selection: SubjectProjection,
  snapshot: readonly Quad[],
): (store: TripleStore, source: string) => Promise<boolean> {
  const graph = assertSafeIri(selection.graph);
  const target = sparqlIri(graph);
  const root = sparqlIri(selection.root);
  const keep = selection.keepPredicates.map(sparqlIri);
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
          VALUES ?anchor { ${anchors.map(sparqlIri).join(' ')} }
          ?staleSubject ?anchor ?authorityValue .
          FILTER(STRSTARTS(STR(?staleSubject), ${sparqlString(subjectPrefix)}))
          ?staleSubject ?stalePredicate ?staleObject .
        }
      }
    } }`;
  }
  const freshRows = `VALUES (?freshSubject ?freshPredicate ?freshObject) { ${snapshot.map(quad => {
    if (quad.graph !== graph) throw new Error('Subject projection spans multiple graphs');
    const subject = formatSparqlTerm(quad.subject, { position: 'subject' });
    const predicate = formatSparqlTerm(quad.predicate, { position: 'predicate' });
    const object = formatSparqlTerm(quad.object, { position: 'object' });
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

  return async (store, source) => {
    const token = {};
    targets.set(token, { graph, statement });
    try {
      const options = { source, writtenGraphs: [graph], [projection]: token };
      return await tryUpdateWithTouchedGraphs(store, statement, [graph], options);
    } finally {
      targets.delete(token);
    }
  };
}
