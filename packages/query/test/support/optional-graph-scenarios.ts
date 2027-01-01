// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { BlazegraphStore, OxigraphStore } from '@origintrail-official/dkg-storage';
import { rewriteGraphSet, type PreparedGraphScope } from '../../src/sparql-graph-scope.js';

export function optionalGraphScenarios(
  scope: (source: string) => PreparedGraphScope,
  ready: (result: ReturnType<typeof rewriteGraphSet>) => string,
) {
  const open = () => {
    const endpoint = process.env.BLAZEGRAPH_TEST_URL;
    if (!endpoint && process.env.DKG_REQUIRE_BLAZEGRAPH === '1') throw new Error('BLAZEGRAPH_TEST_URL required');
    return endpoint ? new BlazegraphStore(endpoint) : new OxigraphStore();
  };

  it.each(['', 'OPTIONAL'])('renames branch-local blank nodes in a repeated path with alternatives %s', optional => {
    const pattern = '{ _:start (<urn:p>/<urn:q>)+ ?y } UNION { ?s <urn:other> ?y }';
    const source = scope(`SELECT ?y WHERE { ${optional ? `OPTIONAL { ${pattern} }` : pattern} }`);
    const text = ready(rewriteGraphSet(source, ['urn:a', 'urn:b'], 'values-union', 'blazegraph'));
    expect(new Set(text.match(/_:\w+/g)).size).toBe(2);
    expect(text).toContain('GRAPH <urn:a>');
    expect(text).toContain('GRAPH <urn:b>');
  });

  it('keeps a repeated compound path inside a single optional graph', async () => {
    const store = open();
    const g = 'urn:path:' + crypto.randomUUID();
    const graphs = [g, g + ':2'];
    const large = [...graphs, ...Array.from({ length: 129 }, (_, i) => g + ':empty:' + i)];
    const step = { subject: 'urn:b', predicate: 'urn:q', object: 'urn:c' };
    const query = scope('SELECT ?y WHERE { VALUES ?x { <urn:a> } OPTIONAL { ?x (<urn:p>/<urn:q>)+ ?y } }');
    const run = async (admitted = graphs) => {
      const result = await store.query(ready(rewriteGraphSet(query, admitted, 'values-union', 'blazegraph')));
      if (result.type !== 'bindings') throw new Error('expected rows');
      return result.bindings;
    };
    try {
      await store.insert([{ graph: g, subject: 'urn:a', predicate: 'urn:p', object: 'urn:b' }, { graph: g + ':2', ...step }]);
      expect(await run()).toStrictEqual([{}]);
      expect(await run(large)).toStrictEqual([{}]);
      await store.insert([{ graph: g, ...step }]);
      expect(await run()).toStrictEqual([{ y: 'urn:c' }]);
      expect(await run(large)).toStrictEqual([{ y: 'urn:c' }]);
    } finally { for (const graph of graphs) await store.dropGraph(graph); await store.close(); }
  });

  describe('graph-local OPTIONAL evaluation', () => {
    async function withGraphs(check: (prefix: string, run: (source: string) => Promise<unknown>) => Promise<void>) {
      const store = open();
      const prefix = 'urn:test:' + crypto.randomUUID();
      const graphs = [prefix + '1', prefix + '2'];
      try {
        await store.insert([1, 2].flatMap(n => [
          { graph: prefix + n, subject: prefix + n, predicate: 'urn:p', object: '"v"' },
          { graph: prefix + '1', subject: prefix + n, predicate: 'urn:q', object: '"ok"' },
        ]));
        await check(prefix, source => store.query(ready(rewriteGraphSet(scope(source), graphs, 'values-union', 'blazegraph'))));
      } finally { for (const graph of graphs) await store.dropGraph(graph); await store.close(); }
    }

    it.each(['', '.'])('retains a triple boundary after an extracted filter "%s"', dot =>
      withGraphs(async (prefix, run) => {
        const result = await run(`SELECT ?s WHERE { OPTIONAL { ?s <urn:p> ?v FILTER(?v = "v") ${dot} ?s <urn:q> ?w } }`);
        expect(result).toMatchObject({ bindings: [{ s: prefix + '1' }] });
      }));

    it('evaluates a shared sibling key locally only when its triple must bind it', () =>
      withGraphs(async (prefix, run) => {
        const rows = await run(`SELECT ?s ?v WHERE { OPTIONAL { ?s <urn:p> ?x }
          OPTIONAL { ?s <urn:q> ?v FILTER(isIRI(?s)) } } ORDER BY ?s`);
        expect(rows).toMatchObject({ bindings: [{ s: prefix + '1', v: '"ok"' }, { s: prefix + '2', v: '"ok"' }] });
        expect(() => run(`SELECT ?s WHERE { OPTIONAL { ?s <urn:p> ?x }
          OPTIONAL { ?a <urn:q> ?v OPTIONAL { ?s <urn:missing> ?o } FILTER(isIRI(?s)) } }`)).toThrow(/fully bound VALUES/);
      }));

    it('keeps nested filters independent of outer keys and nested matches on the same graph', () =>
      withGraphs(async (prefix, run) => {
        const result = await run(`SELECT ?s ?w WHERE { VALUES ?k { 1 }
          OPTIONAL { ?s <urn:p> ?v OPTIONAL { ?s <urn:q> ?w FILTER(!BOUND(?k)) } FILTER(?k = 1) }
        } ORDER BY ?s`);
        expect((result as { bindings: unknown[] }).bindings).toEqual([{ s: prefix + '1', w: '"ok"' }, { s: prefix + '2' }]);
      }));
  });

  it('evaluates VALUES and an outer optional once over only the admitted dataset', async () => {
    const store = open();
    const prefix = 'urn:test:' + crypto.randomUUID();
    const allowed = [prefix + '1', prefix + '2', prefix + 'empty'];
    try {
      await store.insert([1, 2, 3].map(n => ({ subject: prefix + n, predicate: 'urn:p', object: '"v"', graph: prefix + n })));
      const across = scope(`SELECT ?s ?y WHERE { VALUES ?s { <${prefix}1> <${prefix}2> } OPTIONAL { ?s <urn:p> ?v . ?s <urn:other> ?y } }`);
      await store.insert([1, 2].map(n => ({ subject: prefix + n, predicate: 'urn:other', object: '"ok"', graph: prefix + '1' })));
      const rows = await store.query(ready(rewriteGraphSet(across, allowed, 'values-union', 'blazegraph')));
      if (rows.type !== 'bindings') throw new Error('expected rows');
      expect(rows.bindings.sort((a, b) => a.s!.localeCompare(b.s!))).toEqual([{ s: prefix + '1', y: '"ok"' }, { s: prefix + '2' }]);
      const run = (body: string) => store.query(ready(rewriteGraphSet(scope(body), allowed, 'values-union', 'blazegraph')));
      const filter = await run(`SELECT ?key ?s WHERE { VALUES ?key { <${prefix}1> <${prefix}1> <${prefix}3> }
        OPTIONAL { ?s <urn:p> ?v FILTER(?key = ?s) } } ORDER BY ?key`);
      expect(filter).toMatchObject({ bindings: [{ key: prefix + '1', s: prefix + '1' }, { key: prefix + '1', s: prefix + '1' }, { key: prefix + '3' }] });
      if (filter.type !== 'bindings') throw new Error('expected bindings');
      expect(filter.bindings[2]!.s).toBeUndefined();
      const nested = () => run(`SELECT ?key ?s WHERE { VALUES ?key { <urn:a> }
        OPTIONAL { ?s <urn:p> ?v OPTIONAL { ?s <urn:key> ?key } FILTER(?key = <urn:a>) } } ORDER BY ?s`);
      expect(await nested()).toMatchObject({ bindings: [{ s: prefix + '1' }, { s: prefix + '2' }] });
      await store.insert([{ graph: prefix + '2', subject: prefix + '2', predicate: 'urn:key', object: 'urn:b' }]);
      expect(await nested()).toMatchObject({ bindings: [{ s: prefix + '1' }] });
      const common = { subject: prefix + 'shared', predicate: 'urn:common', object: '"v"' };
      await store.insert([1, 2].map(n => ({ ...common, graph: prefix + n })));
      const siblings = await run(`SELECT ?first ?second WHERE { VALUES ?key { 1 }
        OPTIONAL { <${prefix}1> <urn:p> ?first } OPTIONAL { <${prefix}2> <urn:p> ?second } }`);
      expect(siblings).toMatchObject({ bindings: [{ first: '"v"', second: '"v"' }] });
      for (const policy of ['deduplicated-values-union', 'distinct-values-union', 'values-union'] as const) {
        const all = scope(`SELECT * WHERE { VALUES ?k { <urn:key> } OPTIONAL { <${prefix}shared> <urn:common> "v" } }`);
        const wildcard = await store.query(ready(rewriteGraphSet(all, allowed, policy, 'blazegraph')));
        if (wildcard.type !== 'bindings') throw new Error('expected rows');
        expect(wildcard.bindings).toEqual(Array(policy === 'values-union' ? 2 : 1).fill({ k: 'urn:key' }));
        for (const n of [0, 1, 2]) {
          const fixed = scope(`SELECT (COUNT(*) AS ?n) WHERE { OPTIONAL { <${prefix}shared> <urn:common> "v" } }`);
          const graphs = [...allowed.slice(0, n), allowed[2]!];
          const result = await store.query(ready(rewriteGraphSet(fixed, graphs, policy, 'blazegraph')));
          if (result.type !== 'bindings') throw new Error('expected count');
          expect(result.bindings[0]?.n).toMatch(policy === 'values-union' && n === 2 ? /^"?2(?:$|")/ : /^"?1(?:$|")/);
        }
        for (const body of ['VALUES ?x { 1 2 }', '{ ?s <urn:common> ?v } UNION { ?s <urn:common> ?v }']) {
          const query = scope(`SELECT (COUNT(*) AS ?n) WHERE { OPTIONAL { ${body} } }`);
          const output = await store.query(ready(rewriteGraphSet(query, allowed, policy, 'blazegraph')));
          if (output.type !== 'bindings') throw new Error('expected count');
          expect(output.bindings[0]?.n).toMatch(policy === 'values-union' && body.includes('UNION') ? /^"?4(?:$|")/ : /^"?2(?:$|")/);
        }
        const count = scope('SELECT (COUNT(*) AS ?n) WHERE { VALUES ?key { 1 1 } OPTIONAL { ?s <urn:common> ?v } }');
        const result = await store.query(ready(rewriteGraphSet(count, allowed, policy, 'blazegraph')));
        if (result.type !== 'bindings') throw new Error('expected count');
        expect(result.bindings[0]?.n).toMatch(policy === 'values-union' ? /^"?4(?:$|")/ : /^"?2(?:$|")/);
      }
      const empty = await run(`SELECT (COUNT(*) AS ?n) WHERE { OPTIONAL { ?s <${prefix}absent> ?o } }`);
      if (empty.type !== 'bindings') throw new Error('expected bindings');
      expect(empty.bindings[0]?.n).toMatch(/^"?1(?:$|")/);
      expect(() => run('SELECT ?n WHERE { OPTIONAL { { SELECT (COUNT(*) AS ?n) WHERE { ?s <urn:p> ?o } } } }'))
        .toThrow(/SELECT inside this OPTIONAL/);
      for (const pattern of ['VALUES ?s { <urn:a> <urn:b> }', 'OPTIONAL { ?s <urn:p> ?o }']) {
        const source = scope(`SELECT ?s WHERE { ${pattern} }`);
        const text = ready(rewriteGraphSet(source, allowed, 'values-union', 'blazegraph'));
        if (pattern.startsWith('VALUES')) expect(text).not.toContain('GRAPH ?__dkg');
        else expect(text).toMatch(/OPTIONAL.*GRAPH \?__dkgOptionalGraph/);
        const result = await store.query(text);
        if (result.type !== 'bindings') throw new Error('expected rows');
        expect(result.bindings.map(row => row.s).sort()).toEqual(pattern.startsWith('VALUES')
          ? ['urn:a', 'urn:b'] : allowed.slice(0, 2));
      }
    } finally {
      for (const n of [1, 2, 3]) await store.dropGraph(prefix + n);
      await store.close();
    }
  });
}
