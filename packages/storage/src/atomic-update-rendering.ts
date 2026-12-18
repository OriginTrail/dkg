// SPDX-License-Identifier: Apache-2.0
import { createHash } from 'node:crypto';
import { parseRdfLiteralTerm, XSD_STRING_DATATYPE } from '@origintrail-official/dkg-rdf-utils';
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

/** Reopening a confirmed version can guard four independently bounded
 * partitions. Compare long literals by their UTF-8 digest, language and
 * datatype in the same request. A missing binding cannot prove a match. */
function largeGraphGuard(graph: string, quads: readonly Quad[], terms: string[], index: number) {
  const ordinary = new Set<string>();
  const digests = new Set<string>();
  for (const [i, quad] of quads.entries()) {
    // A partition can be large because of many individually short terms.
    // Prefer the smaller encoding per row, including non-ASCII literals.
    const literal = quad.object.startsWith('"') && parseRdfLiteralTerm(quad.object, { combineSurrogatePairs: true });
    if (!literal) {
      ordinary.add(terms[i]!);
      continue;
    }
    const datatype = literal.kind === 'language' ? 'http://www.w3.org/1999/02/22-rdf-syntax-ns#langString'
      : literal.kind === 'typed' ? literal.datatype : XSD_STRING_DATATYPE;
    const lang = literal.kind === 'language' ? literal.language.toLowerCase() : '';
    const digest = createHash('sha256').update(literal.value).digest('hex');
    const subject = formatSparqlTerm(quad.subject, { position: 'subject' });
    const predicate = formatSparqlTerm(quad.predicate, { position: 'predicate' });
    const compact = `(${subject} ${predicate} "${digest}" <${assertSafeIri(datatype)}> ${JSON.stringify(lang)})`;
    if (Buffer.byteLength(compact) < Buffer.byteLength(terms[i]!)) digests.add(compact);
    else ordinary.add(terms[i]!);
  }
  const iri = assertSafeIri(graph);
  const size = `?size${index}`;
  const count = ` { SELECT (COUNT(*) AS ${size}) WHERE { GRAPH <${iri}> { ?s ?p ?o } } }
    FILTER(${size} = ${ordinary.size + digests.size})`;
  // Equal cardinality and membership of every expected term exclude
  // substitutions and additions, including a change of literal type.
  const required = ordinary.size ? ` GRAPH <${iri}> { ${[...ordinary].join(' . ')} }` : '';
  if (!digests.size) return count + required;
  return count + required + ` FILTER NOT EXISTS {
    VALUES (?gs ?gp ?digest ?datatype ?language) { ${[...digests].join(' ')} }
    FILTER NOT EXISTS {
      GRAPH <${iri}> { ?gs ?gp ?go }
      FILTER(isLiteral(?go) && sameTerm(DATATYPE(?go), ?datatype) && LCASE(LANG(?go)) = ?language
        && SHA256(STR(?go)) = ?digest)
    }
  }`;
}

function renderConditions(guards: readonly AtomicWriteGuard[]) {
  function exact(graph: string, variables: string, terms: string[], subject = '', selector = '') {
    const target = 'GRAPH <' + assertSafeIri(graph) + '> ';
    const required = terms.length ? target + '{ ' + terms.map(row => subject + row).join(' . ') + ' }' : '';
    const difference = terms.length ? `MINUS { VALUES (${variables}) { (${terms.join(') (')}) } }` : '';
    return ` ${required} FILTER NOT EXISTS { ${selector}${target}{ ${subject}${variables} } ${difference} }`;
  }
  return guards.map((condition, index) => {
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
    const triple = '?priorS' + index + ' ' + variables;
    const terms = condition.quads.map(q => [
      formatSparqlTerm(q.subject, { position: 'subject' }),
      formatSparqlTerm(q.predicate, { position: 'predicate' }),
      formatSparqlTerm(q.object, { position: 'object' }),
    ].join(' '));
    if (terms.reduce((n, row) => n + row.length, 0) > 128 * 1024) {
      return largeGraphGuard(condition.graph, condition.quads, terms, index);
    }
    return exact(condition.graph, triple, terms);
  }).join(' ');
}

/** Validate a conditional MODIFY's postcondition on stores without affected-row counts. */
export function renderAtomicSnapshotAsk(guards: readonly AtomicWriteGuard[]) {
  return `ASK { BIND(1 AS ?seed) ${renderConditions(guards)} }`;
}
