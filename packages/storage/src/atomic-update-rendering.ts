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

export type AtomicWriteGuard =
  | { kind: 'subject'; graph: string; subject: string; bindings: readonly { p: string; o: string }[];
      predicates?: readonly string[] }
  | { kind: 'graph'; graph: string; quads: readonly Quad[] }
  | { kind: 'staged-graph'; graph: string; stage: string; size: number }
  | { kind: 'exclusive-reference'; graph: string; subject: string; predicate: string; target: string; ownerPredicate: string }
  | { kind: 'empty-prefix'; prefix: string };

/** One SPARQL MODIFY. Independent variables keep each deletion confined to
 * its own branch. The seed solution inserts even on the first write. */
export function renderScopedAtomicModify(
  deletes: readonly AtomicDeleteScope[],
  inserts: readonly (readonly Quad[])[],
  guards: readonly AtomicWriteGuard[] = [],
) {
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
  const guard = renderConditions(guards);
  const insert = blocks.length ? ` INSERT { ${blocks.join(' ')} }` : '';
  const update = `DELETE { ${scopes.map(s => s.pattern).join(' ')} }${insert}
    WHERE { ${guard} { { BIND(1 AS ?seed) } UNION { ${scopes.map(s => s.where).join(' } UNION { ')} } } }`;
  if (Buffer.byteLength(update) > ATOMIC_ASSET_GROUP_MAX_UPDATE_BYTES) return null;
  // A DELETE mutates its destination even without an INSERT for that graph.
  const writtenGraphs = [...new Set([...deletes.map(d => d.graph), ...writes.map(w => w.graph)])];
  return { update, writtenGraphs };
}

function values(name: string, terms: readonly string[] | undefined) {
  if (!terms) return '';
  if (!terms.length) throw new Error('Empty atomic delete selector');
  return `VALUES ${name} { ${terms.map(term => '<' + assertSafeIri(term) + '>').join(' ')} } `;
}

// A blank label is local to its result set. Match an injective assignment
// of blank variables and require the same graph size, so neither a collapsed
// pair nor an extra triple can satisfy a delayed replacement.
function blankGraphGuard(graph: string, quads: readonly Quad[], index: number) {
  const nodes = new Map<string, string>();
  const constraints: string[] = [];
  let bytes = 0;
  function term(value: string, position: 'subject' | 'object') {
    if (!value.startsWith('_:')) return formatSparqlTerm(value, { position });
    const known = nodes.get(value);
    if (known) return known;
    const variable = `?blank${index}_${nodes.size}`;
    constraints.push(`isBlank(${variable})`);
    for (const other of nodes.values()) {
      const distinct = `!sameTerm(${variable}, ${other})`;
      bytes += distinct.length;
      if (bytes > ATOMIC_ASSET_GROUP_MAX_UPDATE_BYTES) throw new Error('Atomic graph guard too large');
      constraints.push(distinct);
    }
    nodes.set(value, variable);
    return variable;
  }
  const patterns = new Set(quads.map(q => [term(q.subject, 'subject'),
    formatSparqlTerm(q.predicate, { position: 'predicate' }), term(q.object, 'object')].join(' ')));
  const target = 'GRAPH <' + assertSafeIri(graph) + '>';
  return ` FILTER EXISTS { ${target} { ${[...patterns].join(' . ')} } FILTER(${constraints.join(' && ')}) }
    { SELECT (COUNT(*) AS ?size${index}) WHERE { GRAPH <${assertSafeIri(graph)}> { ?gs ?gp ?go } } }
    FILTER(?size${index} = ${patterns.size})`;
}

function renderConditions(guards: readonly AtomicWriteGuard[]) {
  function exact(graph: string, variables: string, terms: string[], subject = '', selector = '') {
    const target = 'GRAPH <' + assertSafeIri(graph) + '> ';
    const required = terms.length ? target + '{ ' + terms.map(row => subject + row).join(' . ') + ' }' : '';
    const difference = terms.length ? `MINUS { VALUES (${variables}) { (${terms.join(') (')}) } }` : '';
    return ` ${required} FILTER NOT EXISTS { ${selector}${target}{ ${subject}${variables} } ${difference} }`;
  }
  return guards.map((condition, index) => {
    if (condition.kind === 'staged-graph') {
      if (!Number.isSafeInteger(condition.size) || condition.size < 1) throw new Error('Invalid staging size');
      const row = `?stS${index} ?stP${index} ?stO${index}`;
      const stage = `GRAPH <${assertSafeIri(condition.stage)}> { ${row} }`;
      const live = `GRAPH <${assertSafeIri(condition.graph)}> { ${row} }`;
      // Fail closed on incomplete staging. A same-size change still fails
      // one of the two RDF term set comparisons inside this very MODIFY.
      return ` { SELECT (COUNT(*) AS ?stCount${index}) WHERE { ${stage} } }
        FILTER(?stCount${index} = ${condition.size})
        FILTER NOT EXISTS { ${stage} MINUS { ${live} } }
        FILTER NOT EXISTS { ${live} MINUS { ${stage} } }`;
    }
    if (condition.kind === 'exclusive-reference') {
      const owner = '?owner' + index;
      const { graph, subject, predicate, target } = condition;
      return ` FILTER NOT EXISTS { GRAPH <${assertSafeIri(graph)}> {
        ${owner} <${assertSafeIri(predicate)}> ${formatSparqlTerm(target, { position: 'object' })} ;
          <${assertSafeIri(condition.ownerPredicate)}> ?ownerValue${index} .
        FILTER(${owner} != <${assertSafeIri(subject)}>)
      } }`;
    }
    if (condition.kind === 'empty-prefix') {
      const prefix = JSON.stringify(assertSafeIri(condition.prefix));
      return ` FILTER NOT EXISTS { GRAPH ?child { ?cs ?cp ?co } FILTER(STRSTARTS(STR(?child), ${prefix})) }`;
    }
    const predicate = '?priorP' + index;
    const variables = predicate + ' ?priorO' + index;
    if (condition.kind === 'subject') {
      return exact(condition.graph, variables, condition.bindings.map(({ p, o }) => [
        formatSparqlTerm(p, { position: 'predicate' }), formatSparqlTerm(o, { position: 'object' }),
      ].join(' ')), '<' + assertSafeIri(condition.subject) + '> ', values(predicate, condition.predicates));
    }
    if (condition.quads.some(q => q.subject.startsWith('_:') || q.object.startsWith('_:'))) {
      return blankGraphGuard(condition.graph, condition.quads, index);
    }
    return exact(condition.graph, '?priorS' + index + ' ' + variables, condition.quads.map(q => [
      formatSparqlTerm(q.subject, { position: 'subject' }),
      formatSparqlTerm(q.predicate, { position: 'predicate' }),
      formatSparqlTerm(q.object, { position: 'object' }),
    ].join(' ')));
  }).join(' ');
}

/** Validate a conditional MODIFY's postcondition on stores without affected-row counts. */
export function renderAtomicSnapshotAsk(guards: readonly AtomicWriteGuard[]) {
  return `ASK { BIND(1 AS ?seed) ${renderConditions(guards)} }`;
}
