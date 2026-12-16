// SPDX-License-Identifier: Apache-2.0

/**
 * The statements that keep a read graph equal to the union of its member
 * graphs, and the statements that check it.
 *
 * - The reference procedure, for a request that touches member graphs T of a
 *   read graph R: before the change, retract from R every triple of a graph
 *   in T that no member outside T holds ({@link readGraphRetraction}); after
 *   it, copy into R every triple of a graph in T that is still a member
 *   ({@link readGraphCopy}). The two stay separate operations of one request.
 * - The delta forms, which give the same result for one kind of write:
 *   {@link readGraphInsertQuads}, {@link readGraphDeltaDelete},
 *   {@link readGraphDeltaDeleteMatching} and
 *   {@link readGraphDeltaDeleteBySubjectPrefix}. A form that cannot carry a
 *   write, because of a blank node, throws {@link ReadGraphDeltaFormError};
 *   the write then takes the reference procedure.
 * - Backfill and repair batches and the drop (whole, or in batches), each
 *   fenced by the read graph's state and generation in its own `WHERE`, so a
 *   stale one changes nothing.
 * - Both directions of the check: every triple of a member graph is in R
 *   ({@link readGraphMissingTripleAsk}), and R holds no triple that no member
 *   holds, by counting ({@link readGraphSizeQuery} against the sum of
 *   {@link readGraphFirstHolderCountQuery} over the members) or by probing the
 *   subjects of a sample ({@link readGraphUnheldSubjectAsk}). Blazegraph
 *   holds the whole outer side of an anti-join in memory, so there the check
 *   counts joins, which it streams ({@link readGraphHeldTripleCount},
 *   {@link readGraphEarlierHeldCount}), and probes a sampled subject on a
 *   head of its triples ({@link readGraphUnheldSubjectHead}).
 *
 * A removed triple stays in R while another member still holds it. That is an
 * existence probe per triple: `GRAPH ?h { s p o }` with the membership test of
 * R on `?h` and the touched graphs excluded as constants. R itself is never a
 * member, so R never keeps its own triples alive. The touched graphs are read
 * one at a time, as constants, so no operation scans an unbound graph.
 *
 * Every function returns one SPARQL UPDATE operation without a trailing `;`,
 * or one query. Graph names are checked with `assertSafeIri`; the terms of a
 * write are rendered with the adapter's own renderer, so a delta form names
 * the same stored terms as the write it follows. A delta form restates terms
 * in SPARQL text, so it shares the engine's limits on literal syntax with the
 * write it follows, and a request it cannot carry fails before it commits.
 * The reference procedure copies on the server and restates no term.
 */

import {
  assertSafeIri,
  canonicalKnowledgeAssetAgentAddress,
  escapeSparqlLiteral,
  isReadGraphPartitionIri,
} from '@origintrail-official/dkg-core';
import { XSD_STRING_DATATYPE } from '@origintrail-official/dkg-rdf-utils';
import type { SparqlTermRenderer } from '../adapters/sparql-term-policy.js';
import type { Quad } from '../triple-store.js';
import type { GraphNameTest } from './membership.js';
import { readGraphStateFencePattern, type ReadGraphState } from './state.js';

/** A read graph and the membership test of its current members. */
export interface ReadGraphTarget {
  readonly readGraph: string;
  readonly membership: GraphNameTest;
}

/** The state and generation an operation was issued for. */
export interface ReadGraphFence {
  readonly state: ReadGraphState;
  readonly generation: number;
}

/** A delta form cannot carry this write; use the reference procedure. */
export class ReadGraphDeltaFormError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ReadGraphDeltaFormError';
  }
}

const HOLDER = '?readGraphHolder';
const BLAZEGRAPH_HINTS = 'http://www.bigdata.com/queryHints#';
const EVM_ADDRESS = /^0x[0-9a-f]{40}$/;

/** A membership test as a SPARQL expression on `variable`, with the same answer for every graph name. */
export function renderGraphNameTest(test: GraphNameTest, variable: string): string {
  if (!/^\?[A-Za-z_][A-Za-z0-9_]*$/.test(variable)) throw new Error(`Unsafe SPARQL variable: ${variable}`);
  const name = `STR(${variable})`;
  switch (test.kind) {
    case 'equals': return `(${name} = ${literal(test.iri)})`;
    case 'prefix': return `STRSTARTS(${name}, ${literal(test.prefix)})`;
    case 'contains': return `CONTAINS(${name}, ${literal(test.text)})`;
    case 'segment': return `CONTAINS(CONCAT(${name}, "/"), ${literal(`/${test.segment}/`)})`;
    case 'one-segment-after': {
      const rest = `STRAFTER(${name}, ${literal(test.prefix)})`;
      return `(STRSTARTS(${name}, ${literal(test.prefix)}) && STRLEN(${rest}) > 0 && !CONTAINS(${rest}, "/"))`;
    }
    case 'address-after': {
      const address = `STRBEFORE(STRAFTER(${name}, ${literal(test.prefix)}), "/")`;
      const matches = test.addresses.map((candidate) => {
        const canonical = canonicalKnowledgeAssetAgentAddress(candidate);
        // An EVM address matches in any letter case; any other address matches exactly.
        return EVM_ADDRESS.test(canonical)
          ? `(STRSTARTS(${address}, "0x") && LCASE(${address}) = ${literal(canonical)})`
          : `(${address} = ${literal(canonical)})`;
      });
      return `(STRSTARTS(${name}, ${literal(test.prefix)}) && STRLEN(${address}) > 0 && ${disjunction(matches)})`;
    }
    case 'not': return `(!${renderGraphNameTest(test.test, variable)})`;
    case 'all': return test.tests.length === 0 ? 'true' : `(${test.tests.map((inner) => renderGraphNameTest(inner, variable)).join(' && ')})`;
    case 'any': return disjunction(test.tests.map((inner) => renderGraphNameTest(inner, variable)));
  }
}

/**
 * Step 1 of the reference procedure for one touched graph: remove from R
 * every triple `graph` holds unless a member of R outside `touched` holds it.
 * Runs before the change, while `graph` still has its old contents. With
 * `subject`, only that subject's triples; with `fence`, only for that state
 * and generation of R.
 */
export function readGraphRetraction(
  target: ReadGraphTarget,
  graph: string,
  touched: readonly string[],
  options: { readonly subject?: string; readonly fence?: ReadGraphFence; readonly render?: SparqlTermRenderer } = {},
): string {
  const readGraph = checkedReadGraph(target.readGraph);
  const source = checkedGraph(graph);
  if (!touched.includes(graph)) throw new Error('A retracted graph must be one of the touched graphs');
  const s = options.subject === undefined ? '?s' : subjectTerm(options.subject, options.render);
  return `DELETE { GRAPH <${readGraph}> { ${s} ?p ?o } }\nWHERE {\n${fenceLines(readGraph, options.fence)}`
    + `  GRAPH <${source}> { ${s} ?p ?o }\n`
    + `  FILTER NOT EXISTS { GRAPH ${HOLDER} { ${s} ?p ?o } FILTER(${notIn(touched)} && ${renderGraphNameTest(target.membership, HOLDER)}) }\n}`;
}

/**
 * Step 3 of the reference procedure, and one graph of a backfill or a join
 * repair: copy every triple of `graph` into R, on the server, so a blank node
 * keeps its identity. With `subject`, only that subject's triples; with
 * `fence`, only for that state and generation of R.
 */
export function readGraphCopy(
  readGraph: string,
  graph: string,
  options: { readonly subject?: string; readonly fence?: ReadGraphFence; readonly render?: SparqlTermRenderer } = {},
): string {
  const target = checkedReadGraph(readGraph);
  const source = checkedGraph(graph);
  const s = options.subject === undefined ? '?s' : subjectTerm(options.subject, options.render);
  return `INSERT { GRAPH <${target}> { ${s} ?p ?o } }\nWHERE {\n${fenceLines(target, options.fence)}  GRAPH <${source}> { ${s} ?p ?o }\n}`;
}

/**
 * The reference procedure for one read graph: the retractions of every
 * touched member graph before the change, and the copies of the touched
 * graphs that are still members after it.
 */
export function readGraphReferenceProcedure(
  target: ReadGraphTarget,
  touched: readonly string[],
  stillMembers: readonly string[],
  options: { readonly subject?: string; readonly render?: SparqlTermRenderer } = {},
): { before: string[]; after: string[] } {
  const graphs = [...new Set(touched)];
  for (const graph of stillMembers) {
    if (!graphs.includes(graph)) throw new Error('A copied graph must be one of the touched graphs');
  }
  return {
    before: graphs.map((graph) => readGraphRetraction(target, graph, graphs, options)),
    after: [...new Set(stillMembers)].map((graph) => readGraphCopy(target.readGraph, graph, options)),
  };
}

/** The insert delta: the quads of an insert, restated for R, to add to the same insert call. */
export function readGraphInsertQuads(readGraph: string, quads: readonly Quad[]): Quad[] {
  const target = checkedReadGraph(readGraph);
  return quads.map((quad) => ({ subject: quad.subject, predicate: quad.predicate, object: quad.object, graph: target }));
}

/**
 * The delete delta, after the delete: each deleted triple leaves R unless a
 * member still holds it. `undefined` when there is nothing to delete. Throws
 * {@link ReadGraphDeltaFormError} for a blank node, which a restated triple
 * cannot name.
 */
export function readGraphDeltaDelete(
  target: ReadGraphTarget,
  quads: readonly Quad[],
  render: SparqlTermRenderer,
): string | undefined {
  const readGraph = checkedReadGraph(target.readGraph);
  const rows = new Set<string>();
  for (const quad of quads) {
    if (isBlankNode(quad.subject) || isBlankNode(quad.object)) {
      throw new ReadGraphDeltaFormError('A deleted triple with a blank node needs the reference procedure');
    }
    rows.add(`(${render.rdf(quad.subject, 'subject', 'reject')} ${render.iri(quad.predicate, 'predicate')} ${render.rdf(quad.object, 'object', 'reject')})`);
  }
  if (rows.size === 0) return undefined;
  return `DELETE { GRAPH <${readGraph}> { ?s ?p ?o } }\nWHERE {\n`
    + `  VALUES (?s ?p ?o) { ${[...rows].join(' ')} }\n`
    + `  FILTER NOT EXISTS { GRAPH ${HOLDER} { ?s ?p ?o } FILTER(${renderGraphNameTest(target.membership, HOLDER)}) }\n}`;
}

/**
 * The pattern-delete delta for a delete scoped to `graph`, before the delete:
 * the matching triples leave R unless a member other than `graph` holds them.
 * Renders the pattern as the adapters do, so it matches the same triples.
 */
export function readGraphDeltaDeleteMatching(
  target: ReadGraphTarget,
  graph: string,
  pattern: Readonly<Pick<Partial<Quad>, 'subject' | 'predicate' | 'object'>>,
  render: SparqlTermRenderer,
): string {
  const readGraph = checkedReadGraph(target.readGraph);
  const source = checkedGraph(graph);
  if ((pattern.subject && isBlankNode(pattern.subject)) || (pattern.object && isBlankNode(pattern.object))) {
    throw new ReadGraphDeltaFormError('A pattern with a blank node needs the reference procedure');
  }
  const s = pattern.subject ? render.iri(pattern.subject, 'subject') : '?s';
  const p = pattern.predicate ? render.iri(pattern.predicate, 'predicate') : '?p';
  const o = pattern.object ? render.rdf(pattern.object, 'object', 'reject') : '?o';
  const triple = `${s} ${p} ${o}`;
  return `DELETE { GRAPH <${readGraph}> { ${triple} } }\nWHERE {\n  GRAPH <${source}> { ${triple} }\n`
    + `  FILTER NOT EXISTS { GRAPH ${HOLDER} { ${triple} } FILTER(${notIn([graph])} && ${renderGraphNameTest(target.membership, HOLDER)}) }\n}`;
}

/**
 * The subject-prefix delta for `deleteBySubjectPrefix(graph, prefix)`, before
 * the delete, selecting subjects the way the adapters' statement does.
 */
export function readGraphDeltaDeleteBySubjectPrefix(
  target: ReadGraphTarget,
  graph: string,
  prefix: string,
  render: SparqlTermRenderer,
): string {
  const readGraph = checkedReadGraph(target.readGraph);
  const source = checkedGraph(graph);
  return `DELETE { GRAPH <${readGraph}> { ?s ?p ?o } }\nWHERE {\n`
    + `  GRAPH <${source}> { ?s ?p ?o . FILTER(STRSTARTS(STR(?s), ${render.prefix(prefix)})) }\n`
    + `  FILTER NOT EXISTS { GRAPH ${HOLDER} { ?s ?p ?o } FILTER(${notIn([graph])} && ${renderGraphNameTest(target.membership, HOLDER)}) }\n}`;
}

/**
 * One backfill batch, or the copies of a repair for graphs that joined: one
 * fenced operation that copies every listed member graph, read through a
 * `VALUES` list of the graphs. One operation per batch keeps the cost per
 * graph low on engines that pay per operation.
 */
export function readGraphBackfillBatch(readGraph: string, fence: ReadGraphFence, graphs: readonly string[]): string {
  const target = checkedReadGraph(readGraph);
  const sources = [...new Set(graphs)].map((graph) => `<${checkedGraph(graph)}>`);
  if (sources.length === 0) throw new Error('A backfill batch needs at least one graph');
  // sparql-scan-allow: R2 -- ?g is bound by a finite VALUES list of member graph IRIs
  return `INSERT { GRAPH <${target}> { ?s ?p ?o } }
WHERE {
${fenceLines(target, fence)}  VALUES ?g { ${sources.join(' ')} }
  GRAPH ?g { ?s ?p ?o }
}`;
}

/** Where a page of a member graph starts, in the store's order of the graph, and how many triples it takes. */
export interface ReadGraphPage {
  readonly offset: number;
  readonly limit: number;
}

/**
 * The triples of some member graphs counted up to `bound`, as `?n`: whether
 * one backfill batch of them stays within a budget, without reading further.
 */
export function readGraphMemberTriplesWithin(graphs: readonly string[], bound: number): string {
  const sources = [...new Set(graphs)].map((graph) => `<${checkedGraph(graph)}>`);
  if (sources.length === 0) throw new Error('A triple count needs at least one graph');
  if (!Number.isSafeInteger(bound) || bound < 1) throw new Error(`Invalid triple count bound: ${bound}`);
  // sparql-scan-allow: R2 -- ?g is bound by a finite VALUES list of member graph IRIs, and LIMIT bounds the read
  return `SELECT (COUNT(*) AS ?n) WHERE {\n  { SELECT ?s WHERE { VALUES ?g { ${sources.join(' ')} } GRAPH ?g { ?s ?p ?o } } LIMIT ${bound} }\n}`;
}

/** The number of triples in one member graph, as `?n`. */
export function readGraphMemberSizeQuery(graph: string): string {
  return `SELECT (COUNT(*) AS ?n) WHERE { GRAPH <${checkedGraph(graph)}> { ?s ?p ?o } }`;
}

/**
 * Every triple of one member graph, as `?s ?p ?o`, in no stated order: the one
 * read of a graph that a build streams and copies in windows on a store that
 * keeps no position in a graph (`memberPages: 'stream'` in the adapter's
 * read-graph capabilities).
 */
export function readGraphMemberStreamQuery(graph: string): string {
  return `SELECT ?s ?p ?o WHERE { GRAPH <${checkedGraph(graph)}> { ?s ?p ?o } }`;
}

/**
 * Of one member graph, its size as `?size` and how many of its triples the
 * read graph holds as `?held`, in one read: a copy of the graph in windows is
 * complete when they are equal. It counts a join, which a store streams; an
 * anti-join that found the triples missing would hold the whole graph.
 */
export function readGraphMemberHeldQuery(readGraph: string, graph: string): string {
  const source = checkedGraph(graph);
  const target = checkedReadGraph(readGraph);
  return `SELECT ?size ?held WHERE {\n  { SELECT (COUNT(*) AS ?size) WHERE { GRAPH <${source}> { ?s ?p ?o } } }\n`
    + `  { SELECT (COUNT(*) AS ?held) WHERE { GRAPH <${source}> { ?s ?p ?o } GRAPH <${target}> { ?s ?p ?o } } }\n}`;
}

/**
 * Triples of one member graph named by keys, for a copy in windows
 * ({@link readGraphCopyKeyed}). A key that names a subject, or a subject and a
 * predicate, names every triple of it; the others name single triples, or the
 * triples that a blank node keeps from being named one by one. Terms are in
 * the form a store reads them: bare IRIs, and a literal's parts.
 */
export interface ReadGraphCopyKeys {
  /** Every triple of each subject. */
  readonly subjects?: readonly string[];
  /** Every triple of each subject and predicate. */
  readonly pairs?: readonly (readonly [subject: string, predicate: string])[];
  /** Each triple, which has an IRI object. */
  readonly triples?: readonly (readonly [subject: string, predicate: string, object: string])[];
  /**
   * Each triple, which has a literal object: its lexical form, and its language tag or else its datatype, the other
   * part `''`. A plain literal has neither, and names the literal with or without `xsd:string`: an engine on RDF 1.0
   * (Blazegraph 2.1.5) holds them as two terms, which it reads back alike.
   */
  readonly literals?: readonly (readonly [subject: string, predicate: string, lexical: string, language: string, datatype: string])[];
  /** The triples of a subject and predicate whose object is a blank node. */
  readonly blankObjects?: readonly (readonly [subject: string, predicate: string])[];
  /** The triples of a predicate whose subject is a blank node. */
  readonly blankSubjects?: readonly string[];
}

/**
 * Copy the triples of a member graph that `keys` name into R, fenced: one
 * window of a member graph too large for one operation. The keys come from a
 * read of the window in the same lock hold, and every triple they name is one
 * the graph holds.
 */
export function readGraphCopyKeyed(readGraph: string, fence: ReadGraphFence, graph: string, keys: ReadGraphCopyKeys): string {
  const target = checkedReadGraph(readGraph);
  return `INSERT { GRAPH <${target}> { ?s ?p ?o } }\nWHERE {\n${fenceLines(target, fence)}${keyedTriples(graph, keys)}\n}`;
}

/** The number of triples that `keys` name in a member graph, counted up to `bound`, as `?n`. */
export function readGraphKeyedTriplesWithin(graph: string, keys: ReadGraphCopyKeys, bound: number): string {
  if (!Number.isSafeInteger(bound) || bound < 1) throw new Error(`Invalid count bound: ${bound}`);
  return `SELECT (COUNT(*) AS ?n) WHERE {\n  { SELECT ?s WHERE {\n${keyedTriples(graph, keys)}\n  } LIMIT ${bound} }\n}`;
}

/**
 * Of the triples that `keys` name in a member graph, the number the read graph
 * holds as well, counted up to `bound`, as `?n`: a copy that read the graph
 * again leaves out the keys whose triples it copied already.
 */
export function readGraphKeyedTriplesHeld(readGraph: string, graph: string, keys: ReadGraphCopyKeys, bound: number): string {
  if (!Number.isSafeInteger(bound) || bound < 1) throw new Error(`Invalid count bound: ${bound}`);
  return `SELECT (COUNT(*) AS ?n) WHERE {\n  { SELECT ?s WHERE {\n${keyedTriples(graph, keys, readGraph)}\n  } LIMIT ${bound} }\n}`;
}

/**
 * One group per kind of key: `VALUES` rows joined with the graph, so each key is a lookup in the store's indexes. A
 * literal is made a term from its parts as the query runs, which finds the stored literal again however the store
 * reads it back: a store that keeps a number or a date as a value reads it in its own form, and Blazegraph refuses a
 * query that writes out a literal its datatype does not accept, though it stores and reads one. A plain literal is
 * looked for as itself and typed `xsd:string`, the second left out where the two are one term.
 */
function keyedTriples(graph: string, keys: ReadGraphCopyKeys, heldIn?: string): string {
  // With `heldIn`, each triple is looked up in the read graph as well, by all three of its terms.
  const source = `GRAPH <${checkedGraph(graph)}> { ?s ?p ?o }${heldIn === undefined ? '' : ` GRAPH <${checkedReadGraph(heldIn)}> { ?s ?p ?o }`}`;
  const iri = (term: string) => `<${assertSafeIri(term)}>`;
  const row = (terms: readonly string[]) => `(${terms.join(' ')})`;
  const groups: string[] = [];
  const add = (variables: string, rows: readonly string[], filter?: string) => {
    if (rows.length > 0) groups.push(`{ VALUES ${variables} { ${rows.join(' ')} } ${source}${filter === undefined ? '' : ` FILTER(${filter})`} }`);
  };
  add('?s', (keys.subjects ?? []).map(iri));
  add('(?s ?p)', (keys.pairs ?? []).map(([s, p]) => row([iri(s), iri(p)])));
  add('(?s ?p ?o)', (keys.triples ?? []).map(([s, p, o]) => row([iri(s), iri(p), iri(o)])));
  const literals = (keys.literals ?? []).flatMap(([s, p, lexical, language, datatype]) => {
    const head = [iri(s), iri(p), literal(lexical)];
    if (language !== '') return [row([...head, literal(checkedLanguage(language)), 'UNDEF'])];
    if (datatype !== '' && datatype !== XSD_STRING_DATATYPE) return [row([...head, 'UNDEF', iri(datatype)])];
    return [row([...head, 'UNDEF', 'UNDEF']), row([...head, 'UNDEF', iri(XSD_STRING_DATATYPE)])];
  });
  if (literals.length > 0) {
    // No BOUND of a VALUES variable: Blazegraph makes the variables of a single row constants in an update, and refuses
    // BOUND of a constant.
    groups.push(`{ { VALUES (?s ?p ?lexical ?language ?datatype) { ${literals.join(' ')} }\n    `
      + 'BIND(COALESCE(STRLANG(?lexical, ?language), STRDT(?lexical, ?datatype), ?lexical) AS ?o)\n    '
      + `FILTER(BOUND(?o) && (COALESCE(!sameTerm(?datatype, <${XSD_STRING_DATATYPE}>), true) || !sameTerm(?o, ?lexical))) } ${source} }`);
  }
  add('(?s ?p)', (keys.blankObjects ?? []).map(([s, p]) => row([iri(s), iri(p)])), 'isBlank(?o)');
  add('?p', (keys.blankSubjects ?? []).map(iri), 'isBlank(?s)');
  if (groups.length === 0) throw new Error('A keyed copy names no triple');
  return `  ${groups.join('\n  UNION ')}`;
}

/** A language tag in SPARQL's and N-Quads' form, which allows longer parts than BCP 47: a store may hold one. */
function checkedLanguage(tag: string): string {
  if (!/^[A-Za-z]+(?:-[A-Za-z0-9]+)*$/.test(tag)) throw new Error(`Invalid language tag: ${tag.slice(0, 40)}`);
  return tag;
}

/**
 * The triples at a run of positions in the store's order of a member graph,
 * as `?s ?p ?o`, by `OFFSET`: a build copies the graph in windows that reads
 * like this one name ({@link readGraphCopyKeyed}), on an engine that reads an
 * unchanged graph in one order on every request (`memberPages: 'offset'`).
 * Blazegraph does not: its `OFFSET` reads take other triples from one request
 * to the next, and its positional read (`bd:slice`) keeps where a graph starts
 * in a cache that a write to an earlier graph makes stale. A build streams a
 * graph there instead ({@link readGraphMemberStreamQuery}).
 */
export function readGraphMemberPageQuery(graph: string, page: ReadGraphPage): string {
  // sparql-scan-allow: R3 -- reads a window of a build, or the triple before it, on an engine whose OFFSET pages keep their triples
  return `SELECT ?s ?p ?o WHERE { GRAPH <${checkedGraph(graph)}> { ?s ?p ?o } }${pageModifiers(page)}`;
}

function checkedPage(page: ReadGraphPage): void {
  if (!Number.isSafeInteger(page.offset) || page.offset < 0) throw new Error(`Invalid page offset: ${page.offset}`);
  if (!Number.isSafeInteger(page.limit) || page.limit < 1) throw new Error(`Invalid page size: ${page.limit}`);
}

function pageModifiers(page: ReadGraphPage): string {
  checkedPage(page);
  return `${page.offset > 0 ? ` OFFSET ${page.offset}` : ''} LIMIT ${page.limit}`;
}

/**
 * The retractions of a repair for intact graphs that left the read graph:
 * fenced, checked against the membership after the change, which no longer
 * holds the leaving graphs.
 */
export function readGraphRepairLeave(target: ReadGraphTarget, fence: ReadGraphFence, leaving: readonly string[]): string[] {
  const graphs = [...new Set(leaving)];
  return graphs.map((graph) => readGraphRetraction(target, graph, graphs, { fence }));
}

/**
 * Empty R, fenced: the first step of a rebuild and of a removal. With `limit`,
 * one batch that removes at most that many triples; send batches until
 * {@link readGraphHoldsTripleAsk} answers `false`, so a large read graph never
 * holds the store's writer for long.
 */
export function readGraphFencedDrop(readGraph: string, fence: ReadGraphFence, options: { readonly limit?: number } = {}): string {
  const target = checkedReadGraph(readGraph);
  if (options.limit === undefined) {
    return `DELETE { GRAPH <${target}> { ?s ?p ?o } }\nWHERE {\n${fenceLines(target, fence)}  GRAPH <${target}> { ?s ?p ?o }\n}`;
  }
  if (!Number.isSafeInteger(options.limit) || options.limit < 1) throw new Error(`Invalid drop batch size: ${options.limit}`);
  return `DELETE { GRAPH <${target}> { ?s ?p ?o } }\nWHERE {\n${fenceLines(target, fence)}`
    + `  { SELECT ?s ?p ?o WHERE { GRAPH <${target}> { ?s ?p ?o } } LIMIT ${options.limit} }\n}`;
}

/** Check direction 2 for one member graph: `true` when `graph` holds a triple that R lacks. */
export function readGraphMissingTripleAsk(readGraph: string, graph: string): string {
  const target = checkedReadGraph(readGraph);
  return `ASK {\n  GRAPH <${checkedGraph(graph)}> { ?s ?p ?o }\n  FILTER NOT EXISTS { GRAPH <${target}> { ?s ?p ?o } }\n}`;
}

/** `true` while R holds a triple: the end test of a drop in batches, which no engine answers by counting. */
export function readGraphHoldsTripleAsk(readGraph: string): string {
  return `ASK { GRAPH <${checkedReadGraph(readGraph)}> { ?s ?p ?o } }`;
}

/** The number of triples in R, as `?n`. */
export function readGraphSizeQuery(readGraph: string): string {
  return `SELECT (COUNT(*) AS ?n) WHERE { GRAPH <${checkedReadGraph(readGraph)}> { ?s ?p ?o } }`;
}

/**
 * Check direction 1 by counting, for one member graph: the number of its
 * triples that no member earlier in code-point order holds, as `?n`. Summed
 * over every member, it is the number of distinct member triples; R is right
 * when that sum equals {@link readGraphSizeQuery} and direction 2 holds.
 */
export function readGraphFirstHolderCountQuery(target: ReadGraphTarget, graph: string): string {
  const source = checkedGraph(graph);
  return `SELECT (COUNT(*) AS ?n) WHERE {\n  GRAPH <${source}> { ?s ?p ?o }\n  FILTER NOT EXISTS { ${earlierHolder(target, source)} }\n}`;
}

/** Check direction 1 for one subject of a sample: `true` when R holds a triple of it that no member holds. */
export function readGraphUnheldSubjectAsk(target: ReadGraphTarget, subject: string, render?: SparqlTermRenderer): string {
  const readGraph = checkedReadGraph(target.readGraph);
  const s = subjectTerm(subject, render);
  return `ASK {\n  GRAPH <${readGraph}> { ${s} ?p ?o }\n  FILTER NOT EXISTS { ${memberHolder(target, s)} }\n}`;
}

/**
 * Check direction 2 for one member graph, by counting a join: the graph's size
 * as `?size`, and as `?n` how many of its triples R holds. R lacks a triple of
 * the graph when `?n` is less than `?size`. Blazegraph streams the join and its
 * count, where it would hold the whole graph in memory for the anti-join of
 * {@link readGraphMissingTripleAsk}.
 */
export function readGraphHeldTripleCount(readGraph: string, graph: string): string {
  const target = checkedReadGraph(readGraph);
  const source = checkedGraph(graph);
  return `SELECT ?size ?n WHERE {\n  ${sizeOf(source, '?s')}\n  { SELECT (COUNT(*) AS ?n) WHERE { GRAPH <${source}> { ?s ?p ?o } GRAPH <${target}> { ?s ?p ?o } } }\n}`;
}

/**
 * Check direction 1 by counting, for one member graph, with a join: the
 * graph's size as `?size`, and as `?n` how many distinct triples of it a member
 * earlier in code-point order holds. `?size` less `?n` is the count of
 * {@link readGraphFirstHolderCountQuery}. Blazegraph streams the join and
 * holds only the distinct triples it finds, the graph's overlap with earlier
 * members, where the anti-join holds the whole graph. On Blazegraph a query
 * hint keeps them in native memory (its analytic mode): a million took about
 * 90 MB there, where a 256 MB JVM heap ran out. A query that runs out of
 * native memory fails alone; one that runs out of heap can stop the server.
 */
export function readGraphEarlierHeldCount(target: ReadGraphTarget, graph: string, engine: ReadGraphCheckEngine = 'standard'): string {
  const source = checkedGraph(graph);
  const analytic = engine === 'blazegraph' ? `  <${BLAZEGRAPH_HINTS}Query> <${BLAZEGRAPH_HINTS}analytic> "true" .\n` : '';
  return `SELECT ?size ?n WHERE {\n${analytic}  ${sizeOf(source, '?s')}\n  { SELECT (COUNT(*) AS ?n) WHERE { { SELECT DISTINCT ?s ?p ?o WHERE {\n`
    + `    GRAPH <${source}> { ?s ?p ?o }\n    ${earlierHolder(target, source)}\n  } } } }\n}`;
}

/**
 * The forms of a check's counting queries for an engine: Blazegraph gets query
 * hints, which on other engines would be triple patterns that match nothing.
 */
export type ReadGraphCheckEngine = 'blazegraph' | 'standard';

/**
 * The head of R's triples of a subject that a check probes: up to `limit` of
 * them, in any order. On Blazegraph a query hint reads the head before
 * anything it is tested against, which Blazegraph would otherwise read whole
 * first.
 */
export interface ReadGraphCheckHead {
  readonly engine: ReadGraphCheckEngine;
  readonly limit: number;
}

/**
 * Check direction 1 for the head of R's triples of one sampled subject: how
 * many triples of the subject R holds, as `?size`, and as `?n` how many triples
 * of the head no member holds. The anti-join holds only the head: a subject
 * with more triples than that is probed on the head alone.
 */
export function readGraphUnheldSubjectHead(target: ReadGraphTarget, subject: string, head: ReadGraphCheckHead, render?: SparqlTermRenderer): string {
  const readGraph = checkedReadGraph(target.readGraph);
  const s = subjectTerm(subject, render);
  const limit = head.limit;
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error(`Invalid check head size: ${limit}`);
  const read = `{ SELECT ?p ?o WHERE { GRAPH <${readGraph}> { ${s} ?p ?o } } LIMIT ${limit} }`;
  // The anti-join sits beside the head, not in a nested `EXISTS`, where Blazegraph would not join its variables to the
  // head's. The `OPTIONAL` keeps the row when nothing is counted.
  return `SELECT ?size (COUNT(?p) AS ?n) WHERE {\n  ${sizeOf(readGraph, s)}\n  OPTIONAL {\n`
    + `    ${head.engine === 'blazegraph' ? `${read} <${BLAZEGRAPH_HINTS}Prior> <${BLAZEGRAPH_HINTS}runFirst> true .` : read}\n`
    + `    FILTER NOT EXISTS { ${memberHolder(target, s)} }\n  }\n} GROUP BY ?size`;
}

/** A member graph before `source` in code-point order holds `?s ?p ?o`. */
function earlierHolder(target: ReadGraphTarget, source: string): string {
  return `GRAPH ${HOLDER} { ?s ?p ?o } FILTER(STR(${HOLDER}) < ${literal(source)} && ${renderGraphNameTest(target.membership, HOLDER)})`;
}

/** A member graph holds `s ?p ?o`. */
function memberHolder(target: ReadGraphTarget, s: string): string {
  return `GRAPH ${HOLDER} { ${s} ?p ?o } FILTER(${renderGraphNameTest(target.membership, HOLDER)})`;
}

/** The size of `graph`, or of its triples with subject `s`, as `?size`. */
function sizeOf(graph: string, s: string): string {
  return `{ SELECT (COUNT(*) AS ?size) WHERE { GRAPH <${graph}> { ${s} ?p ?o } } }`;
}

function fenceLines(readGraph: string, fence: ReadGraphFence | undefined): string {
  return fence === undefined ? '' : `${readGraphStateFencePattern(readGraph, fence.state, fence.generation)}\n`;
}

function notIn(graphs: readonly string[]): string {
  return `${HOLDER} NOT IN (${graphs.map((graph) => `<${checkedGraph(graph)}>`).join(', ')})`;
}

function disjunction(terms: readonly string[]): string {
  return terms.length === 0 ? 'false' : `(${terms.join(' || ')})`;
}

function literal(value: string): string {
  return `"${escapeSparqlLiteral(value)}"`;
}

function subjectTerm(subject: string, render: SparqlTermRenderer | undefined): string {
  if (isBlankNode(subject)) throw new ReadGraphDeltaFormError('A subject form cannot name a blank node');
  return render ? render.iri(subject, 'subject') : `<${assertSafeIri(subject)}>`;
}

function isBlankNode(term: string): boolean {
  return term.startsWith('_:');
}

function checkedGraph(graph: string): string {
  return assertSafeIri(graph);
}

function checkedReadGraph(readGraph: string): string {
  if (!isReadGraphPartitionIri(readGraph)) throw new Error(`Not a read graph: ${readGraph}`);
  return assertSafeIri(readGraph);
}
