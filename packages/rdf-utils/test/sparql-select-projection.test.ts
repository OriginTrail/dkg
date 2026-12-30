import { describe, expect, it } from 'vitest';
import {
  prepareSparql, prepareSparqlQuery, readBindAssignment, readFilterExpressionEnd,
  readSparqlAssignment, resolveSelectProjection, solutionProjectionPlan,
} from '../src/sparql.js';

function plan(source: string) {
  const prepared = prepareSparql(source);
  if (prepared.status !== 'valid') throw new Error('invalid test fixture');
  const scope = prepareSparqlQuery(prepared);
  return { scope, ...solutionProjectionPlan(scope) };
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
      { SELECT REDUCED * WHERE { ?s <urn:value> ?v } OFFSET 1 VALUES ?via { <urn:shared> } }
    } ORDER BY ?label`);
    expect(modified).toBe(true);
    expect(roots).toHaveLength(1);
    expect(selects.map(({ distinct, wildcard, sliced }) => [distinct, wildcard, sliced]))
      .toEqual([[false, true, false], [true, false, true], [false, true, true]]);
    const root = resolveSelectProjection(scope, roots[0]!);
    expect(root.children.map(c => c.outputs.map(out => out.logicalName)))
      .toEqual([['s', 'label'], ['s', 'v', 'via']]);
    expect(root.outputs.map(out => out.logicalName)).toEqual(['s', 'label', 'v', 'via']);
    expect(root.entry.values).toBeUndefined();
    expect(scope.prepared.tokens[root.children[1]!.entry.values!]?.logicalValue).toBe('VALUES');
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
