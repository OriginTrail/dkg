// SPDX-License-Identifier: Apache-2.0
import { readGraphIri, readGraphStateGraphIri, type ReadGraphKey } from '@origintrail-official/dkg-core';
import fc from 'fast-check';
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { propertyOptions } from '../../../scripts/testing/property-options.js';
import { createSparqlTermPolicy } from '../src/adapters/sparql-term-policy.js';
import { BlazegraphStore, OxigraphStore, OxigraphWorkerStore, type TripleStore } from '../src/index.js';
import { spliceReadGraphPlan } from '../src/read-graph/adapter-contract.js';
import { memberRevisionChange } from '../src/read-graph/member-revision.js';
import { matchesGraphNameTest, namesGraph, readGraphMembership, workingMemoryIdentityRule } from '../src/read-graph/membership.js';
import { READ_GRAPH_STATE_PREDICATES, readGraphStateRowQuery, parseReadGraphStateRows, readGraphStateCompareAndSet } from '../src/read-graph/state.js';
import type { ReadGraphTarget } from '../src/read-graph/statements.js';
import { readGraphWriteChange, type ReadGraphWrite } from '../src/read-graph/write-plan.js';
import { AGENT, layerFixture, layeredStore, q, readyRow, expectLayerUnions } from './helpers/read-graph-layer-conformance.js';

const endpoint = process.env.BLAZEGRAPH_TEST_URL;
if (process.env.DKG_REQUIRE_BLAZEGRAPH === '1' && !endpoint) throw new Error('Blazegraph endpoint required');
it.each(['embedded', 'worker', ...(endpoint ? ['blazegraph'] : [])])('changes all affected revision stamps only at presence boundaries on %s', async backend => {
  const adapter = backend === 'blazegraph' ? new BlazegraphStore(endpoint!) : backend === 'worker' ? new OxigraphWorkerStore() : new OxigraphStore();
  const fixture = layerFixture(`member-revision-${randomUUID()}`);
  const { layer, store } = await layeredStore(adapter, { backend: 'oxigraph' }, fixture, true);
  const graph = `${fixture.root}/code/_verifiable_memory/${AGENT}/99`;
  const other = `${fixture.root}/code/_verifiable_memory/${AGENT}/100`;
  const affected = [fixture.readGraphs.wholeVm, fixture.readGraphs.codeVm];
  const revision = async (readGraph: string) => {
    const result = await adapter.query(readGraphStateRowQuery(readGraph));
    expect(result.type).toBe('bindings');
    return parseReadGraphStateRows(result.type === 'bindings' ? result.bindings : []).rows[0]!;
  };
  const previous = new Map(affected.map(graph => [graph, ['initial'] as readonly string[]]));
  const check = async (changed: boolean) => {
    for (const readGraph of affected) {
      const current = (await revision(readGraph)).memberRevision;
      if (changed) expect(current).not.toEqual(previous.get(readGraph));
      else expect(current).toEqual(previous.get(readGraph));
      expect(current).toHaveLength(1);
      previous.set(readGraph, current);
    }
    expect((await revision(fixture.readGraphs.wholeSwm)).memberRevision).toEqual(['initial']);
    const markers = await adapter.query('ASK { GRAPH ?g { ?s ?p ?o } FILTER(STRSTARTS(STR(?p), "urn:dkg:member-presence:")) }');
    expect(markers).toEqual({ type: 'boolean', value: false });
    await expectLayerUnions(adapter, layer, fixture, `revision changed: ${changed}`);
  };
  try {
    await check(false);
    const first = q('urn:first', '"café ☃ 😀"', graph), second = q('urn:second', '"second"', graph);
    await store.insert([first]); await check(true);
    expect(await adapter.query(`ASK { GRAPH <${graph}> { <${first.subject}> <${first.predicate}> ${first.object} } }`))
      .toEqual({ type: 'boolean', value: true });
    await store.insert([first, second]); await check(false);
    await store.delete([first]); await check(false);
    await store.replaceGraph!(graph, [first]); await check(false);
    await store.dropGraph(graph); await check(true);
    await store.dropGraph(graph); await check(false);
    // One native insert keeps one blank-node identity across its member and read graph copies.
    await store.insert([q('_:shared', '"blank"', graph), q('_:shared', '"blank"', other)]); await check(true);
    const blank = await adapter.query(`SELECT DISTINCT ?s WHERE { GRAPH <${graph}> { ?s ?p ?o } GRAPH <${other}> { ?s ?p ?o } GRAPH <${affected[0]}> { ?s ?p ?o } }`);
    expect(blank.type === 'bindings' && blank.bindings).toHaveLength(1);
    await store.update!(`DROP SILENT GRAPH <${graph}>; DROP SILENT GRAPH <${other}>`, { writtenGraphs: [graph, other] }); await check(true);
    // The lifecycle mirror carries no stamp. Lifecycle CAS must preserve the actual stored stamp.
    const beforeCas = await Promise.all(affected.map(revision));
    for (const readGraph of affected) await adapter.update!(readGraphStateCompareAndSet(readyRow(readGraph), { ...readyRow(readGraph), state: 'dirty', generation: 2 }));
    for (const [i, readGraph] of affected.entries()) expect(await revision(readGraph)).toEqual({ ...beforeCas[i], state: 'dirty', generation: 2 });
  } finally {
    if (endpoint && backend === 'blazegraph') {
      const graphs = [...Object.values(fixture.readGraphs), readGraphStateGraphIri(fixture.contextGraphId), ...(await adapter.listGraphs()).filter(g => g.startsWith(fixture.root))];
      await adapter.update!(graphs.map(g => `DROP SILENT GRAPH <${g}>`).join('; '));
    }
    await adapter.close();
  }
}, 60_000);

/**
 * The read graphs of one context graph, with the membership the store gives them, and members of its whole VM read graph:
 * every kind of graph that assets share, and graphs of one asset each. Two child context graphs have the names of a
 * sub-graph's root and of a per-chain-id graph.
 */
function revisionFixture() {
  const fixture = layerFixture(`member-check-${randomUUID()}`);
  const { root, contextGraphId } = fixture;
  const registry = { contextGraphId, subGraphNames: ['code', 'kid'], childContextGraphRoots: [`${root}/kid`, `${root}/context/8`] };
  const identity = workingMemoryIdentityRule({ defaultAgentAddress: AGENT });
  const target = (key: ReadGraphKey): ReadGraphTarget => ({ readGraph: readGraphIri(key), membership: readGraphMembership(key, registry, identity) });
  const [checked, wholeSwm, reference, agentWm] = fixture.keys.map(target) as [ReadGraphTarget, ReadGraphTarget, ReadGraphTarget, ReadGraphTarget];
  const shared = [root, `${root}/code`, `${root}/context/7`, `${root}/_verifiable_memory/7`] as const;
  const assets = Array.from({ length: 8 }, (_, i) => `${root}/_verifiable_memory/${AGENT}/${i}`);
  return { root, state: readGraphStateGraphIri(contextGraphId), shared, assets, members: [...shared, ...assets], checked, reference, wholeSwm, agentWm };
}
/** The number of members in a {@link revisionFixture}. */
const POOL = 12;
type RevisionFixture = ReturnType<typeof revisionFixture>;

/** What the presence check must decide: the form with an `EXISTS` over each member, which reads the member whole on Blazegraph. */
function referenceRevisionChange({ readGraph }: ReadGraphTarget, state: string, members: readonly string[]): { before: string[]; after: string[] } {
  const row = (predicate: string, object: string) => `GRAPH <${state}> { <${readGraph}> <${predicate}> ${object} }`;
  const revision = READ_GRAPH_STATE_PREDICATES.memberRevision;
  const remembered = row(`urn:dkg:member-presence:${randomUUID()}`, '?member');
  const values = `VALUES ?member { ${members.map((graph) => `<${graph}>`).join(' ')} }`;
  const present = 'GRAPH ?member { ?memberSubject ?memberPredicate ?memberObject }';
  return {
    before: [`INSERT { ${remembered} } WHERE { ${values} FILTER EXISTS { ${present} } }`],
    after: [`DELETE { ${row(revision, '?old')} } INSERT { ${row(revision, `"${randomUUID()}"`)} } WHERE { ${row(revision, '?old')} ${values}
      BIND(EXISTS { ${present} } AS ?presentAfter) BIND(EXISTS { ${remembered} } AS ?presentBefore) FILTER(?presentAfter != ?presentBefore) }`,
    `DELETE WHERE { ${remembered} }`],
  };
}

/** One request with a write and the revision operations of both read graphs. Returns whether each revision changed, and whether a member's presence did. */
async function writeWithRevisions(store: TripleStore, { state, members, checked, reference }: RevisionFixture, touched: readonly string[], operations: readonly string[]) {
  const look = async () => {
    const rows = await store.query(`SELECT ?s ?p ?o WHERE { GRAPH <${state}> { ?s ?p ?o } }`);
    if (rows.type !== 'bindings') throw new Error('expected bindings');
    // Each member is asked for by name: on Blazegraph, a list of names that holds an unknown one can match nothing.
    const held = await Promise.all(members.map(async (graph) => {
      const answer = await store.query(`ASK { GRAPH <${graph}> { ?s ?p ?o } }`);
      return answer.type === 'boolean' && answer.value;
    }));
    // One stamp for each read graph, and no marker left.
    expect(rows.bindings.map((row) => row.p)).toEqual(Array(2).fill(READ_GRAPH_STATE_PREDICATES.memberRevision));
    const revision = (target: ReadGraphTarget) => rows.bindings.find((row) => row.s === target.readGraph)!.o;
    return { checked: revision(checked), reference: revision(reference), held: held.join() };
  };
  const [ours, theirs] = [memberRevisionChange(checked, touched), referenceRevisionChange(reference, state, touched)];
  const before = await look();
  await store.update!(spliceReadGraphPlan({ readGraphs: [], before: [...ours.before, ...theirs.before], after: [...ours.after, ...theirs.after] }, operations));
  const after = await look();
  return { checked: before.checked !== after.checked, reference: before.reference !== after.reference, presence: before.held !== after.held };
}

describe.each(['oxigraph', ...(endpoint ? ['blazegraph'] : [])])('member presence check on %s', (backend) => {
  const withStore = async (run: (store: TripleStore, fixture: RevisionFixture) => Promise<void>) => {
    const store = backend === 'blazegraph' ? new BlazegraphStore(endpoint!) : new OxigraphStore();
    const fixture = revisionFixture();
    try {
      await store.update!(`INSERT DATA { GRAPH <${fixture.state}> { ${[fixture.checked, fixture.reference]
        .map(({ readGraph }) => `<${readGraph}> <${READ_GRAPH_STATE_PREDICATES.memberRevision}> "initial" .`).join(' ')} } }`);
      await run(store, fixture);
    } finally {
      await store.update!([fixture.state, ...fixture.members].map((graph) => `DROP SILENT GRAPH <${graph}>`).join(' ;\n'));
      await store.close();
    }
  };
  const triple = (graph: string, value: string) => `GRAPH <${graph}> { <urn:s:${value}> <urn:p> "${value}" }`;
  const insert = (graph: string, value = 'a') => `INSERT DATA { ${triple(graph, value)} }`;
  const remove = (graph: string, value = 'a') => `DELETE DATA { ${triple(graph, value)} }`;
  let labels = 0;
  const insertBlank = (graph: string) => `INSERT DATA { GRAPH <${graph}> { _:b${labels += 1} <urn:p> "blank" } }`;
  const drop = (graph: string) => `DROP SILENT GRAPH <${graph}>`;

  it('changes the revision when a member becomes empty or stops being empty, and at no other write', () => withStore(async (store, fixture) => {
    const [root, , chain] = fixture.shared;
    const [first, second] = fixture.assets as [string, string];
    const all = fixture.members;
    const others = (graph: string) => all.filter((other) => other !== graph);
    const steps: readonly (readonly [name: string, touched: readonly string[], operations: readonly string[], changes: boolean])[] = [
      ['fills an empty member', [first], [insert(first)], true],
      ['adds to a member', [first], [insert(first, 'b')], false],
      ['removes one of two triples', [first], [remove(first)], false],
      ['removes the last triple', [first], [remove(first, 'b')], true],
      ['removes from an empty member', [first], [remove(first)], false],
      ['drops an empty member', [first], [drop(first)], false],
      ['fills and empties a member', [first], [insert(first), drop(first)], false],
      ['fills a member with a blank node', [first], [insertBlank(first)], true],
      ['empties and fills a member', [first], [drop(first), insert(first)], false],
      ['empties one member and fills another', [first, second], [drop(first), insert(second)], true],
      ['fills one of two members, the other not empty', [first, second], [insert(first), insert(second, 'b')], true],
      ['empties two members', [first, second], [drop(first), drop(second)], true],
      ['fills many members', all, all.map((graph) => insert(graph)), true],
      ['adds to many members', all, all.map((graph) => insert(graph, 'b')), false],
      ['empties a root graph among many members', all, [drop(root), ...others(root).map((graph) => insert(graph, 'c'))], true],
      ['fills it again', all, [insert(root), ...others(root).map((graph) => insert(graph, 'd'))], true],
      ['empties a per-chain-id graph among many members', all, [drop(chain), ...others(chain).map((graph) => insert(graph, 'e'))], true],
      ['fills it again', all, [insert(chain), ...others(chain).map((graph) => insert(graph, 'f'))], true],
      ['empties one asset among many members', all, [drop(all.at(-1)!), insert(root, 'g')], true],
      ['replaces many members', all.slice(0, -1), all.slice(0, -1).flatMap((graph) => [drop(graph), insert(graph)]), false],
      ['empties many members', all, all.map(drop), true],
    ];
    for (const [name, touched, operations, changes] of steps) {
      expect(await writeWithRevisions(store, fixture, touched, operations), name).toEqual({ checked: changes, reference: changes, presence: changes });
    }
  }), 60_000);

  it('decides as an EXISTS over each member does, for generated writes', async () => {
    const graph = fc.nat({ max: POOL - 1 });
    const value = fc.constantFrom('a', 'b');
    const operation = fc.oneof(
      fc.tuple(graph, value).map(([i, v]) => ({ graphs: [i], text: ([g]: string[]) => [insert(g!, v)] })),
      graph.map((i) => ({ graphs: [i], text: ([g]: string[]) => [insertBlank(g!)] })),
      fc.tuple(graph, value).map(([i, v]) => ({ graphs: [i], text: ([g]: string[]) => [remove(g!, v)] })),
      graph.map((i) => ({ graphs: [i], text: ([g]: string[]) => [`DELETE WHERE { GRAPH <${g}> { ?s <urn:p> ?o } }`] })),
      graph.map((i) => ({ graphs: [i], text: ([g]: string[]) => [drop(g!)] })),
      fc.tuple(graph, value).map(([i, v]) => ({ graphs: [i], text: ([g]: string[]) => [drop(g!), insert(g!, v)] })),
      fc.tuple(fc.uniqueArray(graph, { minLength: 2, maxLength: POOL }), value).map(([graphs, v]) => ({
        graphs, text: (names: string[]) => [`INSERT DATA { ${names.map((g) => triple(g, v)).join(' ')} }`] })),
    );
    // A write may declare members that it leaves as they are.
    const write = fc.record({ operations: fc.array(operation, { minLength: 1, maxLength: 4 }), declared: fc.uniqueArray(graph, { maxLength: POOL }) });
    const runs = backend === 'blazegraph' ? 8 : Math.min(propertyOptions().numRuns, 60);
    await fc.assert(fc.asyncProperty(fc.array(write, { minLength: 1, maxLength: 6 }), (writes) => withStore(async (store, fixture) => {
      const name = (i: number) => fixture.members[i]!;
      for (const { operations, declared } of writes) {
        const touched = [...new Set([...operations.flatMap((one) => one.graphs), ...declared])].map(name);
        const { checked, reference, presence } = await writeWithRevisions(store, fixture, touched, operations.flatMap((one) => one.text(one.graphs.map(name))));
        expect({ checked, reference }).toEqual({ checked: presence, reference: presence });
      }
    })), { ...propertyOptions(), numRuns: runs });
  }, 300_000);
});

it('knows the graphs that many assets share by the names the membership gives them', () => {
  const { root, shared, assets, checked, wholeSwm, agentWm } = revisionFixture();
  const cases: readonly (readonly [target: ReadGraphTarget, shared: readonly string[], assets: readonly string[], others: readonly string[]])[] = [
    [checked, [...shared, `${root}/code/_verifiable_memory/7`], [...assets, `${root}/code/_verifiable_memory/${AGENT}/1`],
      // The roots of child context graphs, and graphs that the view route leaves out.
      [`${root}/kid`, `${root}/context/8`, `${root}/context/7/_meta`, `${root}/_verifiable_memory/staging`, `${root}/_shared_memory`]],
    [wholeSwm, [`${root}/_shared_memory`, `${root}/code/_shared_memory`], [`${root}/_shared_memory/${AGENT}/1`, `${root}/code/_shared_memory/${AGENT}/1`],
      [root, `${root}/kid/_shared_memory`, `${root}/_shared_memory/staging`]],
    [agentWm, [], [`${root}/_working_memory/${AGENT}/1`, `${root}/assertion/${AGENT}/name`], [root, `${root}/_working_memory`]],
  ];
  for (const [{ membership }, sharedNames, assetNames, otherNames] of cases) {
    const look = (graph: string) => ({ graph, member: matchesGraphNameTest(membership, graph), shared: namesGraph(membership, graph) });
    for (const graph of sharedNames) expect(look(graph)).toEqual({ graph, member: true, shared: true });
    for (const graph of assetNames) expect(look(graph)).toEqual({ graph, member: true, shared: false });
    for (const graph of otherNames) expect(look(graph)).toEqual({ graph, member: false, shared: false });
  }
});

it('reads a graph that many assets share only up to its first triple to decide whether it is empty', () => {
  const { root, shared, assets, checked, wholeSwm } = revisionFixture();
  const render = createSparqlTermPolicy('reject').renderer({ adapter: 'blazegraph', operation: 'insert' }, () => {});
  const alone = /\{ SELECT \((<[^<>]+>) AS \?member\) WHERE \{ GRAPH \1 \{ \?\w+ \?\w+ \?\w+ \} \} LIMIT 1 \}/g;
  /** The members that a write's operations still read whole, once the reads that a `LIMIT 1` of their own ends are taken out. */
  const readWhole = (write: ReadGraphWrite, target: ReadGraphTarget, members: readonly string[]) => {
    const { before, after } = readGraphWriteChange(write, target, new Set(members), render);
    const rest = [...before, ...after].join('\n').replace(alone, '');
    const reads = [...rest.matchAll(/GRAPH (?:<([^<>]+)>|\?member) \{ \?\w+ \?\w+ \?\w+ \}/g)].filter(([, graph]) => graph === undefined || members.includes(graph));
    const together = [...rest.matchAll(/VALUES \?member \{ ([^}]*) \}/g)].map(([, graphs]) => graphs!.split(' ').map((graph) => graph.slice(1, -1)));
    return { reads: reads.length, together };
  };
  const quads = (graphs: readonly string[]) => graphs.map((graph) => q('urn:s', '"o"', graph));
  const none = { reads: 0, together: [] };
  for (const [target, sharedNames, assetNames] of [
    [checked, shared, assets],
    [wholeSwm, [`${root}/_shared_memory`, `${root}/code/_shared_memory`], assets.map((graph) => graph.replace('/_verifiable_memory/', '/_shared_memory/'))],
  ] as const) {
    // A write's only member is read alone, whatever it holds.
    for (const graph of [...sharedNames, assetNames[0]!]) {
      for (const write of [
        { kind: 'insert', quads: quads([graph]) }, { kind: 'delete', quads: quads([graph]) },
        { kind: 'delete-matching', graph, pattern: { subject: 'urn:s' } }, { kind: 'replace-subject', graph, subject: 'urn:s' },
      ] satisfies ReadGraphWrite[]) expect(readWhole(write, target, [graph]), `${write.kind} ${graph}`).toEqual(none);
    }
    expect(readWhole({ kind: 'insert', quads: quads(sharedNames) }, target, sharedNames)).toEqual(none);
    // Two graphs of one asset each are read together, without a sub-select for each.
    const pair = assetNames.slice(0, 2);
    expect(readWhole({ kind: 'insert', quads: quads(pair) }, target, pair)).toEqual({ reads: 2, together: [pair, pair] });
    // A shared graph is read alone among other members too: only graphs of one asset are read together, before the write and after it.
    for (const names of [assetNames.slice(0, 2), assetNames]) {
      for (const members of [[...sharedNames, ...names], [...names, ...sharedNames]]) {
        expect(readWhole({ kind: 'insert', quads: quads(members) }, target, members)).toEqual({ reads: 2, together: [names, names] });
      }
    }
  }
});

it('reads at most 16 shared graphs of one write on their own, the root graph among them', () => {
  const { root, checked } = revisionFixture();
  const verified = Array.from({ length: 40 }, (_, i) => `${root}/_verifiable_memory/${i + 100}`);
  const { before: [before] } = memberRevisionChange(checked, [...verified, root]);
  const alone = [...before!.matchAll(/SELECT \(<([^<>]+)> AS \?member\)/g)].map(([, graph]) => graph);
  const together = /VALUES \?member \{ ([^}]*) \}/.exec(before!)![1]!.split(' ').map((graph) => graph.slice(1, -1));
  expect(alone).toHaveLength(16);
  expect(alone).toContain(root);
  expect([...alone, ...together].sort()).toEqual([...verified, root].sort());
});

it('names a member once when the write names it twice', () => {
  const { assets, checked } = revisionFixture();
  const [first, second] = assets as [string, string];
  const plan = (touched: readonly string[]) => {
    const { before, after } = memberRevisionChange(checked, touched);
    return [...before, ...after].join('\n').replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, 'id');
  };
  expect(plan([first, first])).toBe(plan([first]));
  expect(plan([first, second, first])).toBe(plan([first, second]));
});
