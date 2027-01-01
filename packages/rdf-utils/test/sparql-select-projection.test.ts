import { describe, expect, it } from 'vitest';
import {
  prepareSparql, prepareSparqlQuery, readBindAssignment, readFilterExpressionEnd,
  orderExpressions, readSparqlAssignment, resolveSelectProjection,
} from '../src/sparql.js';

function plan(source: string) {
  const prepared = prepareSparql(source);
  if (prepared.status !== 'valid') throw new Error('invalid test fixture');
  const scope = prepareSparqlQuery(prepared);
  return { scope, ...scope.solutionPlan };
}

describe('SELECT projection and paging scope', () => {
  it('separates caller projection from sibling SELECTs even with a prologue or a CONSTRUCT template', () => {
    const body = '{ SELECT ?s WHERE { ?s ?p ?o } LIMIT 1 } { SELECT ?s WHERE { ?s ?q ?v } }';
    const read = plan(`PREFIX a: <urn:a:> SELECT ?s WHERE { ${body} }`);
    expect(read.outer).toBe(read.selects[0]);
    expect(read.nested).toEqual(read.selects.slice(1));
    expect(read.nested).toHaveLength(2);
    const construct = plan(`CONSTRUCT { ?s <urn:p> ?s } WHERE { ${body} }`);
    expect(construct.outer).toBeUndefined();
    expect(construct.nested).toEqual(construct.selects);
    expect(construct.nested).toHaveLength(2);
  });

  it('assigns slicing to the correct siblings and exports only visible variables', () => {
    const { scope, roots, selects, modified } = plan(`SELECT * WHERE {
      { SELECT DISTINCT ?s (STR(?hidden) AS ?label) WHERE { ?s ?p ?hidden } ORDER BY ?s LIMIT 1 }
      { SELECT REDUCED # projected
        * WHERE { ?s <urn:value> ?v } OFFSET 1 # trailing
        VALUES ?via { <urn:shared> } }
    } ORDER BY ?label`);
    expect(modified).toBe(true);
    expect(roots).toHaveLength(1);
    expect(selects.map(({ distinct, wildcard, sliceTokenIndex }) => [distinct, wildcard, sliceTokenIndex !== undefined]))
      .toEqual([[false, true, false], [true, false, true], [false, true, true]]);
    const root = resolveSelectProjection(scope, roots[0]!);
    expect(root.children.map(c => c.outputs.map(out => out.logicalName)))
      .toEqual([['s', 'label'], ['s', 'v', 'via']]);
    expect(root.outputs.map(out => out.logicalName)).toEqual(['s', 'label', 'v', 'via']);
    expect(root.entry.valuesTokenIndex).toBeUndefined();
    expect(scope.prepared.tokens[root.children[1]!.entry.valuesTokenIndex!]?.logicalValue).toBe('VALUES');
  });

  it('keeps order expressions, direction and dependencies scoped to their SELECT', () => {
    const { scope, nested, outer } = plan(`SELECT ?s WHERE {
      { SELECT ?s WHERE { ?s ?p ?o }
        ORDER BY ?s DESC(STRLEN(STR(?o))) ASC(CONCAT(STR(?p), STR(?o))) STR(?p)
        LIMIT 10 VALUES ?after { 42 } }
    } ORDER BY ?s`);
    const terms = [...orderExpressions(scope, nested[0]!)].map(({ expression, variables }) => [
      expression && scope.source.slice(expression.from, expression.to), expression?.descending, variables,
    ]);
    expect(terms).toEqual([
      ['?s', false, ['s']],
      ['STRLEN(STR(?o))', true, ['o']],
      ['CONCAT(STR(?p), STR(?o))', false, ['p', 'o']],
      ['STR(?p)', false, ['p']],
    ]);
    expect([...orderExpressions(scope, outer!)].map(term => term.variables)).toEqual([['s']]);
  });

  it('recognizes constant and bare graph tests as ordering terms', () => {
    const { scope, outer } = plan(`SELECT ?s WHERE { ?s ?p ?o }
      ORDER BY DESC(EXISTS { <urn:a> <urn:p> 1 }) NOT EXISTS { ?s <urn:q> 2 } ?s LIMIT 2`);
    expect([...orderExpressions(scope, outer!)].map(({ expression, variables }) => [
      expression && scope.source.slice(expression.from, expression.to), expression?.descending, variables,
    ])).toEqual([
      ['EXISTS { <urn:a> <urn:p> 1 }', true, []],
      ['NOT EXISTS { ?s <urn:q> 2 }', false, ['s']],
      ['?s', false, ['s']],
    ]);
  });

  it('does not treat a trailing data block or unordered page as a sort key', () => {
    const { scope, nested } = plan(`SELECT * WHERE {
      { SELECT ?s WHERE { ?s ?p ?o } LIMIT 1 }
      { SELECT ?s WHERE { ?s ?p ?o } ORDER BY ?p VALUES ?after { 42 } }
    }`);
    expect([...orderExpressions(scope, nested[0]!)]).toEqual([]);
    expect([...orderExpressions(scope, nested[1]!)].map(term => term.variables)).toEqual([['p']]);
  });

  it('omits variables read only inside constraints or expressions', () => {
    const { scope, roots, modified } = plan(`SELECT * WHERE {
      ?s <urn:p> ?o
      BIND(CONCAT(STR(?o), STR(?input)) AS ?name)
      FILTER (BOUND(?checked) || ?o = "LIMIT 1")
      FILTER regex(STR(?o), "OFFSET")
      FILTER NOT EXISTS { ?s ?absent ?value }
      MINUS { ?s ?excluded ?rhs }
    }`);
    expect(modified).toBe(false);
    expect(resolveSelectProjection(scope, roots[0]!).outputs.map(out => out.logicalName))
      .toEqual(['s', 'o', 'name']);
  });

  it('distinguishes IRI bindings from computed aliases and unrelated parentheses', () => {
    const { scope } = plan('SELECT * WHERE { BIND(<urn:graph> AS $g) BIND(STR(?x) AS ?text) FILTER(BOUND(?x)) }');
    const tokens = scope.prepared.tokens;
    const binds = tokens.flatMap((t, i) => t.logicalValue === 'BIND' ? [i] : []);
    expect(readBindAssignment(scope, binds[0]!)).toMatchObject({ name: 'g', kind: 'constant' });
    expect(readBindAssignment(scope, binds[1]!)).toMatchObject({ name: 'text', kind: 'expression' });
    const filter = tokens.findIndex(t => t.logicalValue === 'FILTER');
    expect(readSparqlAssignment(scope, filter)).toBeUndefined();
    expect(readSparqlAssignment(scope, filter + 1)).toBeUndefined();
    expect(readFilterExpressionEnd(scope, filter)).toBe(tokens.length - 2);
    expect(readFilterExpressionEnd(scope, binds[0]!)).toBe(-1);
  });
});
