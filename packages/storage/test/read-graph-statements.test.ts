import { describe, expect, it } from 'vitest';
import { MemoryLayer, readGraphIri, readScope } from '@origintrail-official/dkg-core';
import { ADAPTER_SPARQL_TERM_POLICY } from '../src/adapters/sparql-term-policy.js';
import type { GraphNameTest } from '../src/read-graph/membership.js';
import {
  ReadGraphDeltaFormError,
  readGraphBackfillBatch,
  readGraphCopy,
  readGraphCopyKeyed,
  readGraphDeltaDelete,
  readGraphDeltaDeleteMatching,
  readGraphEarlierHeldCount,
  readGraphFencedDrop,
  readGraphFirstHolderCountQuery,
  readGraphHeldTripleCount,
  readGraphReferenceProcedure,
  readGraphRetraction,
  readGraphUnheldSubjectAsk,
  readGraphUnheldSubjectHead,
  renderGraphNameTest,
  type ReadGraphTarget,
} from '../src/read-graph/statements.js';
import { readGraphStatementsConformance } from './helpers/read-graph-statements-conformance.js';

const R = readGraphIri({ scope: readScope('x'), layer: MemoryLayer.VerifiableMemory });
const G = 'did:dkg:context-graph:x/_verifiable_memory/0xaa/1';
const target: ReadGraphTarget = { readGraph: R, membership: { kind: 'prefix', prefix: 'did:dkg:context-graph:x/_verifiable_memory/' } };
const render = ADAPTER_SPARQL_TERM_POLICY.renderer({ adapter: 'oxigraph', operation: 'delete' }, () => {});

readGraphStatementsConformance('oxigraph');

describe('read-graph statements, rendering', () => {
  it('renders each kind of name test, and the empty ones as constants', () => {
    const tests: Array<[GraphNameTest, string]> = [
      [{ kind: 'equals', iri: 'urn:"a"' }, '(STR(?g) = "urn:\\"a\\"")'],
      [{ kind: 'segment', segment: '_meta' }, 'CONTAINS(CONCAT(STR(?g), "/"), "/_meta/")'],
      [{ kind: 'all', tests: [] }, 'true'],
      [{ kind: 'any', tests: [] }, 'false'],
      [{ kind: 'address-after', prefix: 'urn:a/', addresses: [] }, '(STRSTARTS(STR(?g), "urn:a/") && STRLEN(STRBEFORE(STRAFTER(STR(?g), "urn:a/"), "/")) > 0 && false)'],
    ];
    for (const [test, expected] of tests) expect(renderGraphNameTest(test, '?g')).toBe(expected);
    expect(() => renderGraphNameTest({ kind: 'all', tests: [] }, 'g')).toThrow(/Unsafe SPARQL variable/);
  });

  it('excludes every touched graph from the existence check and reads each touched graph alone', () => {
    const other = 'did:dkg:context-graph:x/_verifiable_memory/0xaa/2';
    const procedure = readGraphReferenceProcedure(target, [G, other, G], [other]);
    expect(procedure.before).toHaveLength(2);
    for (const statement of procedure.before) expect(statement).toContain(`?readGraphHolder NOT IN (<${G}>, <${other}>)`);
    expect(procedure.after).toEqual([readGraphCopy(R, other)]);
    expect(() => readGraphReferenceProcedure(target, [G], [other])).toThrow(/one of the touched graphs/);
    expect(() => readGraphRetraction(target, other, [G])).toThrow(/one of the touched graphs/);
  });

  it('refuses what a restated form cannot carry, and names that are not read graphs', () => {
    expect(() => readGraphDeltaDelete(target, [{ subject: '_:b0', predicate: 'urn:p', object: '"x"', graph: G }], render))
      .toThrow(ReadGraphDeltaFormError);
    expect(() => readGraphDeltaDelete(target, [{ subject: 'urn:s', predicate: 'urn:p', object: '_:b1', graph: G }], render))
      .toThrow(ReadGraphDeltaFormError);
    expect(readGraphDeltaDelete(target, [], render)).toBeUndefined();
    expect(() => readGraphDeltaDeleteMatching(target, G, { object: '_:b2' }, render)).toThrow(ReadGraphDeltaFormError);
    expect(() => readGraphCopy(R, G, { subject: '_:b3' })).toThrow(ReadGraphDeltaFormError);
    expect(() => readGraphCopy(G, G)).toThrow(/Not a read graph/);
    expect(() => readGraphCopy(R, 'urn:a b')).toThrow(/Unsafe or empty IRI/);
    expect(readGraphUnheldSubjectAsk(target, 'urn:s')).toContain(`GRAPH <${R}> { <urn:s> ?p ?o }`);
    const fence = { state: 'rebuilding' as const, generation: 3 };
    expect(() => readGraphBackfillBatch(R, fence, [])).toThrow(/at least one graph/);
    expect(readGraphBackfillBatch(R, fence, [G, G])).toContain(`VALUES ?g { <${G}> }`);
    for (const limit of [0, 1.5, -1]) expect(() => readGraphFencedDrop(R, fence, { limit }), String(limit)).toThrow(/Invalid drop batch size/);
  });

  it('names a literal by its parts, a plain one also typed xsd:string, and takes any tag SPARQL can write', () => {
    const fence = { state: 'building' as const, generation: 3 };
    const copy = (literal: readonly [string, string, string]) => readGraphCopyKeyed(R, fence, G, { literals: [['urn:s', 'urn:p', ...literal]] });
    expect(copy(['x', '', ''])).toContain('(<urn:s> <urn:p> "x" UNDEF UNDEF) (<urn:s> <urn:p> "x" UNDEF <http://www.w3.org/2001/XMLSchema#string>)');
    expect(copy(['7', '', 'urn:dt'])).toContain('(<urn:s> <urn:p> "7" UNDEF <urn:dt>) }');
    expect(copy(['x', 'en-x-longerthan8', ''])).toContain('(<urn:s> <urn:p> "x" "en-x-longerthan8" UNDEF) }');
    for (const tag of ['en"', 'en-', '-en', 'en_us']) expect(() => copy(['x', tag, '']), tag).toThrow(/Invalid language tag/);
    expect(() => copy(['x', '', 'urn:a b'])).toThrow(/Unsafe or empty IRI/);
  });

  it('renders the check\'s counts as joins beside the size, and a subject\'s probe as its anti-join over a bounded head', () => {
    const RUN_FIRST = '<http://www.bigdata.com/queryHints#Prior> <http://www.bigdata.com/queryHints#runFirst> true .';
    const earlierTest = `GRAPH ?readGraphHolder { ?s ?p ?o } FILTER(STR(?readGraphHolder) < "${G}" && ${renderGraphNameTest(target.membership, '?readGraphHolder')})`;
    // The anti-joins over whole graphs, which other engines run, as before.
    expect(readGraphFirstHolderCountQuery(target, G)).toBe(`SELECT (COUNT(*) AS ?n) WHERE {\n  GRAPH <${G}> { ?s ?p ?o }\n  FILTER NOT EXISTS { ${earlierTest} }\n}`);
    expect(readGraphUnheldSubjectAsk(target, 'urn:s')).toBe(`ASK {\n  GRAPH <${R}> { <urn:s> ?p ?o }\n`
      + `  FILTER NOT EXISTS { GRAPH ?readGraphHolder { <urn:s> ?p ?o } FILTER(${renderGraphNameTest(target.membership, '?readGraphHolder')}) }\n}`);
    // The counts: a join beside the member graph's size; for the earlier members' triples, its distinct triples, with the member test of the anti-join.
    const size = `{ SELECT (COUNT(*) AS ?size) WHERE { GRAPH <${G}> { ?s ?p ?o } } }`;
    const held = readGraphHeldTripleCount(R, G);
    const earlier = readGraphEarlierHeldCount(target, G);
    expect(held).toBe(`SELECT ?size ?n WHERE {\n  ${size}\n  { SELECT (COUNT(*) AS ?n) WHERE { GRAPH <${G}> { ?s ?p ?o } GRAPH <${R}> { ?s ?p ?o } } }\n}`);
    expect(earlier).toBe(`SELECT ?size ?n WHERE {\n  ${size}\n  { SELECT (COUNT(*) AS ?n) WHERE { { SELECT DISTINCT ?s ?p ?o WHERE {\n`
      + `    GRAPH <${G}> { ?s ?p ?o }\n    ${earlierTest}\n  } } } }\n}`);
    for (const query of [held, earlier]) expect(query).not.toMatch(/EXISTS|MINUS|OPTIONAL|LIMIT|OFFSET|SERVICE|queryHints/);
    // On Blazegraph the analytic query hint holds the DISTINCT in native memory, and only there.
    expect(readGraphEarlierHeldCount(target, G, 'blazegraph'))
      .toBe(earlier.replace('SELECT ?size ?n WHERE {\n', 'SELECT ?size ?n WHERE {\n  <http://www.bigdata.com/queryHints#Query> <http://www.bigdata.com/queryHints#analytic> "true" .\n'));
    // A subject's probe: R's size of it, and the anti-join over at most `limit` of its triples beside it, in an OPTIONAL that keeps the row when it counts nothing.
    const head = readGraphUnheldSubjectHead(target, 'urn:s', { engine: 'standard', limit: 7 });
    expect(head).toBe(`SELECT ?size (COUNT(?p) AS ?n) WHERE {\n  { SELECT (COUNT(*) AS ?size) WHERE { GRAPH <${R}> { <urn:s> ?p ?o } } }\n  OPTIONAL {\n`
      + `    { SELECT ?p ?o WHERE { GRAPH <${R}> { <urn:s> ?p ?o } } LIMIT 7 }\n    ${readGraphUnheldSubjectAsk(target, 'urn:s').split('\n')[2]!.trim()}\n  }\n} GROUP BY ?size`);
    expect(head.match(/EXISTS/g)).toEqual(['EXISTS']);
    // Blazegraph reads the head first, by a query hint, and only there: elsewhere the hint is a pattern that matches nothing.
    expect(readGraphUnheldSubjectHead(target, 'urn:s', { engine: 'blazegraph', limit: 7 })).toBe(head.replace(' LIMIT 7 }', ` LIMIT 7 } ${RUN_FIRST}`));
    expect(head).not.toContain('queryHints');
    expect(readGraphUnheldSubjectHead(target, 'urn:s', { engine: 'blazegraph', limit: 1 }, render)).toContain('{ <urn:s> ?p ?o }');
    expect(() => readGraphUnheldSubjectHead(target, '_:b4', { engine: 'standard', limit: 7 })).toThrow(ReadGraphDeltaFormError);
    for (const limit of [0, 1.5, -1, Number.NaN]) {
      expect(() => readGraphUnheldSubjectHead(target, 'urn:s', { engine: 'standard', limit }), String(limit)).toThrow(/Invalid check head size/);
    }
    expect(() => readGraphHeldTripleCount(G, G)).toThrow(/Not a read graph/);
    expect(() => readGraphEarlierHeldCount(target, 'urn:a b')).toThrow(/Unsafe or empty IRI/);
  });
});
