// SPDX-License-Identifier: Apache-2.0
import { assertSafeIri, assertQuadLiteralsMutf8Safe, formatSparqlTerm } from '@origintrail-official/dkg-core';
import type { Quad } from './triple-store.js';
import { ATOMIC_ASSET_GROUP_MAX_UPDATE_BYTES } from './atomic-asset-limits.js';

interface AtomicAssetUpdate {
  graphUri: string;
  graphQuads: readonly Quad[];
  metaGraphUri: string;
  metadataSubject: string;
  metadataQuads: readonly Quad[];
}

/** Internal rendering after the caller's payload validation; no adapter reporting. */
export function renderBoundedAtomicAssetUpdate(assets: readonly AtomicAssetUpdate[]) {
  const operations = assets.flatMap(a => [
    `CLEAR SILENT GRAPH <${a.graphUri}>`,
    `DELETE WHERE { GRAPH <${a.metaGraphUri}> { <${a.metadataSubject}> ?p ?o } }`,
  ]);
  const blocks = assets.flatMap(a => [
    ...(a.graphQuads.length ? [formatGraphBlock(a.graphUri, a.graphQuads)] : []),
    ...(a.metadataQuads.length ? [formatGraphBlock(a.metaGraphUri, a.metadataQuads)] : []),
  ]);
  if (blocks.length) operations.push(`INSERT DATA {\n${blocks.join('\n')}\n}`);
  const update = operations.join(';\n');
  if (Buffer.byteLength(update) > ATOMIC_ASSET_GROUP_MAX_UPDATE_BYTES) return null;
  return { update, graphs: [...new Set(assets.flatMap(a => [a.graphUri, a.metaGraphUri]))] };
}

/** graphUri is a validated bare IRI; every RDF term is still safely formatted. */
export function formatGraphBlock(graphUri: string, quads: readonly Quad[]): string {
  const triples = quads.map(quad => `    ${formatSparqlTerm(quad.subject, { position: 'subject' })} `
    + `${formatSparqlTerm(quad.predicate, { position: 'predicate' })} `
    + `${formatSparqlTerm(quad.object, { position: 'object' })} .`).join('\n');
  return `  GRAPH <${graphUri}> {\n${triples}\n  }`;
}

export interface AtomicDeleteScope {
  graph: string;
  /** Omission selects all. Empty selectors are rejected, never widened. */
  subjects?: readonly string[];
  predicates?: readonly string[];
}

/** One SPARQL MODIFY. Independent variables keep each deletion confined to
 * its own branch. The seed solution inserts even on the first write. */
export function renderScopedAtomicModify(
  deletes: readonly AtomicDeleteScope[],
  inserts: readonly (readonly Quad[])[],
  expected?: { graph: string; subject: string; bindings: readonly { p: string; o: string }[]; payload?: { graph: string; quads: readonly Quad[] } },
) {
  function values(name: string, terms: readonly string[] | undefined) {
    if (!terms) return '';
    if (!terms.length) throw new Error('Empty atomic delete selector');
    return `VALUES ${name} { ${terms.map(term => '<' + assertSafeIri(term) + '>').join(' ')} } `;
  }
  const scopes = deletes.map(({ graph, subjects, predicates }, index) => {
    const s = '?s' + index;
    const p = '?p' + index;
    const pattern = `GRAPH <${assertSafeIri(graph)}> { ${s} ${p} ?o${index} }`;
    return { pattern, where: values(s, subjects) + values(p, predicates) + pattern };
  });
  const writes = inserts.filter(group => group.length).map(quads => {
    const graph = quads[0]!.graph;
    if (!graph || quads.some(q => q.graph !== graph)) throw new Error('Expected one named graph per atomic insert group');
    return { graph, quads };
  });
  if (!scopes.length) throw new Error('Atomic replacement requires a delete scope');
  const blocks = writes.map(({ graph, quads }) => {
    assertQuadLiteralsMutf8Safe(quads, { label: 'atomic replacement' });
    return formatGraphBlock(assertSafeIri(graph), quads);
  });
  // Compare the exact subject inside the same MODIFY, including absence.
  // Match every expected fact and reject any extra predicate/object pair.
  let guard = '';
  if (expected) {
    const graph = assertSafeIri(expected.graph);
    const subject = assertSafeIri(expected.subject);
    const pairs = expected.bindings.map(({ p, o }) => [
      formatSparqlTerm(p, { position: 'predicate' }), formatSparqlTerm(o, { position: 'object' }),
    ] as const);
    if (pairs.length) {
      guard = `GRAPH <${graph}> { ${pairs.map(([p, o]) => `<${subject}> ${p} ${o} .`).join(' ')} }`;
    }
    const extras = pairs.length ? `MINUS { VALUES (?priorP ?priorO) { ${pairs.map(([p, o]) => `(${p} ${o})`).join(' ')} } }` : '';
    guard += ` FILTER NOT EXISTS { GRAPH <${graph}> { <${subject}> ?priorP ?priorO } ${extras} }`;
  }
  // Appends may change the payload without changing its lifecycle subject.
  // Compare the graph in the same store snapshot, even in provenance-lite mode.
  if (expected?.payload) {
    const { quads, graph } = expected.payload;
    const terms = quads.map(q => [
      formatSparqlTerm(q.subject, { position: 'subject' }),
      formatSparqlTerm(q.predicate, { position: 'predicate' }),
      formatSparqlTerm(q.object, { position: 'object' }),
    ].join(' '));
    const variables = '?priorSubject ?priorPredicate ?priorObject';
    if (terms.length) guard += ` GRAPH <${assertSafeIri(graph)}> { ${terms.join(' . ')} }`;
    const difference = terms.length ? `MINUS { VALUES (${variables}) { (${terms.join(') (')}) } }` : '';
    guard += ` FILTER NOT EXISTS { GRAPH <${assertSafeIri(graph)}> { ${variables} } ${difference} }`;
  }
  const insert = blocks.length ? ` INSERT { ${blocks.join(' ')} }` : '';
  const update = `DELETE { ${scopes.map(s => s.pattern).join(' ')} }${insert}
    WHERE { ${guard} { { BIND(1 AS ?seed) } UNION { ${scopes.map(s => s.where).join(' } UNION { ')} } } }`;
  if (Buffer.byteLength(update) > ATOMIC_ASSET_GROUP_MAX_UPDATE_BYTES) return null;
  // A DELETE mutates its destination even without an INSERT for that graph.
  const writtenGraphs = [...new Set([...deletes.map(d => d.graph), ...writes.map(w => w.graph)])];
  return { update, writtenGraphs };
}
