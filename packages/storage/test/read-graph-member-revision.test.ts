// SPDX-License-Identifier: Apache-2.0
import { parseReadGraphIri, readGraphIri, readGraphStateGraphIri } from '@origintrail-official/dkg-core';
import fc from 'fast-check';
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { propertyOptions } from '../../../scripts/testing/property-options.js';
import { createSparqlTermPolicy } from '../src/adapters/sparql-term-policy.js';
import { BlazegraphNamespaceManager, blazegraphNamespaceApiUrlFromSparqlEndpoint } from '../src/blazegraph-namespace-manager.js';
import { BlazegraphStore, OxigraphStore, OxigraphWorkerStore, type TripleStore } from '../src/index.js';
import { spliceReadGraphPlan, type ReadGraphWriteOptions } from '../src/read-graph/adapter-contract.js';
import { memberPresencePattern, memberPresencePlan, memberRevisionChange } from '../src/read-graph/member-revision.js';
import { matchesGraphNameTest, readGraphMembership, workingMemoryIdentityRule } from '../src/read-graph/membership.js';
import { READ_GRAPH_STATE_PREDICATES, readGraphStateRowQuery, parseReadGraphStateRows, readGraphStateCompareAndSet } from '../src/read-graph/state.js';
import type { ReadGraphTarget } from '../src/read-graph/statements.js';
import { readGraphWriteChange, type ReadGraphWrite } from '../src/read-graph/write-plan.js';
import { blazegraphIndexLookups } from './helpers/blazegraph-index-lookups.js';
import { AGENT, layerFixture, layeredStore, q, readyRow, expectLayerUnions } from './helpers/read-graph-layer-conformance.js';

const endpoint = process.env.BLAZEGRAPH_TEST_URL;
if (process.env.DKG_REQUIRE_BLAZEGRAPH === '1' && !endpoint) throw new Error('Blazegraph endpoint required');
const backends = ['embedded', 'worker', ...(endpoint ? ['blazegraph'] : [])];
it.each(backends.flatMap(backend => [[backend, 'the graph of one asset'], [backend, 'a shared-memory bucket']] as const))(
  'changes all affected revision stamps only at presence boundaries on %s for %s', async (backend, member) => {
  const adapter = backend === 'blazegraph' ? new BlazegraphStore(endpoint!) : backend === 'worker' ? new OxigraphWorkerStore() : new OxigraphStore();
  const fixture = layerFixture(`member-revision-${randomUUID()}`);
  const { layer, store } = await layeredStore(adapter, { backend: 'oxigraph' }, fixture, true);
  const { wholeVm, codeVm, wholeSwm } = fixture.readGraphs;
  const bucket = member === 'a shared-memory bucket';
  const layerRoot = `${fixture.root}/code/${bucket ? '_shared_memory' : '_verifiable_memory'}`;
  const graph = bucket ? layerRoot : `${layerRoot}/${AGENT}/99`;
  const other = `${layerRoot}/${AGENT}/100`;
  const [affected, unaffected] = bucket ? [[wholeSwm], [wholeVm, codeVm]] : [[wholeVm, codeVm], [wholeSwm]];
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
    for (const readGraph of unaffected) expect((await revision(readGraph)).memberRevision).toEqual(['initial']);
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
 * The read graphs of one context graph with a sub-graph, under the membership that the store gives them. For each: the members
 * that many assets share, members of one asset each, and names that are no members. Two child context graphs have the names
 * of a sub-graph's root and of a per-chain-id graph.
 */
function revisionFixture() {
  const fixture = layerFixture(`member-check-${randomUUID()}`);
  const { root, contextGraphId } = fixture;
  const registry = { contextGraphId, subGraphNames: ['code', 'kid'], childContextGraphRoots: [`${root}/kid`, `${root}/context/8`] };
  const identity = workingMemoryIdentityRule({ defaultAgentAddress: AGENT });
  const [wholeVm, wholeSwm, codeVm, agentWm] = fixture.keys.map((key): ReadGraphTarget =>
    ({ readGraph: readGraphIri(key), membership: readGraphMembership(key, registry, identity) })) as [ReadGraphTarget, ReadGraphTarget, ReadGraphTarget, ReadGraphTarget];
  const assets = (folder: string) => Array.from({ length: 8 }, (_, i) => `${folder}/${AGENT}/${i}`);
  const vm = {
    target: wholeVm,
    shared: [root, `${root}/code`, `${root}/context/7`, `${root}/_verifiable_memory/7`, `${root}/code/_verifiable_memory/7`],
    assets: assets(`${root}/_verifiable_memory`),
    others: [`${root}/kid`, `${root}/context/8`, `${root}/context/7/_meta`, `${root}/_verifiable_memory/staging`, `${root}/_shared_memory`],
  };
  const layouts = [
    vm,
    { target: codeVm, shared: [`${root}/code`, `${root}/code/_verifiable_memory/7`], assets: assets(`${root}/code/_verifiable_memory`), others: [root, `${root}/context/7`] },
    { target: wholeSwm, shared: [`${root}/_shared_memory`, `${root}/code/_shared_memory`],
      assets: [...assets(`${root}/_shared_memory`), ...assets(`${root}/code/_shared_memory`)], others: [root, `${root}/kid/_shared_memory`, `${root}/_shared_memory/staging`] },
    { target: agentWm, shared: [], assets: [`${root}/_working_memory/${AGENT}/1`, `${root}/assertion/${AGENT}/name`, `${root}/code/assertion/${AGENT}/name`],
      others: [root, `${root}/_working_memory`] },
  ];
  return { ...vm, root, state: readGraphStateGraphIri(contextGraphId), readGraph: wholeVm.readGraph, members: [...vm.shared, ...vm.assets], layouts };
}
type RevisionFixture = ReturnType<typeof revisionFixture>;

/** One request with a write and its revision operations. Returns whether the revision changed, and whether a member was filled or emptied. */
async function writeWithRevision(store: TripleStore, { state, members, readGraph }: RevisionFixture, touched: readonly string[], operations: readonly string[]) {
  const look = async () => {
    const rows = await store.query(`SELECT ?s ?p ?o WHERE { GRAPH <${state}> { ?s ?p ?o } }`);
    if (rows.type !== 'bindings') throw new Error('expected bindings');
    // Each member is asked for by name: on Blazegraph, a list of names that holds an unknown one can match nothing.
    const held = await Promise.all(members.map(async (graph) => {
      const answer = await store.query(`ASK { GRAPH <${graph}> { ?s ?p ?o } }`);
      return answer.type === 'boolean' && answer.value;
    }));
    // One stamp, and no marker left.
    expect(rows.bindings.map(({ s, p }) => [s, p])).toEqual([[readGraph, READ_GRAPH_STATE_PREDICATES.memberRevision]]);
    return { revision: rows.bindings[0]!.o, held: held.join() };
  };
  const { before, after } = memberRevisionChange(readGraph, touched);
  const old = await look();
  await store.update!(spliceReadGraphPlan({ readGraphs: [], before, after }, operations));
  const now = await look();
  return { revision: old.revision !== now.revision, presence: old.held !== now.held };
}

describe.each(['oxigraph', ...(endpoint ? ['blazegraph'] : [])])('member presence check on %s', (backend) => {
  const withStore = async (run: (store: TripleStore, fixture: RevisionFixture) => Promise<void>, fixture = revisionFixture()) => {
    const store = backend === 'blazegraph' ? new BlazegraphStore(endpoint!) : new OxigraphStore();
    try {
      await store.update!(`INSERT DATA { GRAPH <${fixture.state}> { <${fixture.readGraph}> <${READ_GRAPH_STATE_PREDICATES.memberRevision}> "initial" } }`);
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
      expect(await writeWithRevision(store, fixture, touched, operations), name).toEqual({ revision: changes, presence: changes });
    }
  }), 60_000);

  it('changes the revision for shared graphs on both sides of the limit on members read alone', () => {
    const base = revisionFixture();
    const all = [base.root, ...Array.from({ length: 19 }, (_, i) => `${base.root}/_verifiable_memory/${i + 100}`)];
    const { alone, together } = memberPresencePlan(parseReadGraphIri(base.readGraph)!, all);
    expect([alone.length, together.length]).toEqual([16, 4]);
    const readAlone = alone.at(-1)!, readTogether = together[0]!;
    const others = (graph: string, value: string) => all.filter((other) => other !== graph).map((other) => insert(other, value));
    const steps: readonly (readonly [name: string, operations: readonly string[], changes: boolean])[] = [
      ['fills every graph', all.map((graph) => insert(graph)), true],
      ['adds to every graph', all.map((graph) => insert(graph, 'b')), false],
      ['empties a graph read alone', [drop(readAlone), ...others(readAlone, 'c')], true],
      ['leaves it empty', others(readAlone, 'd'), false],
      ['fills it again', [insert(readAlone), ...others(readAlone, 'e')], true],
      ['empties a graph read together with others', [drop(readTogether), ...others(readTogether, 'f')], true],
      ['leaves it empty', others(readTogether, 'g'), false],
      ['fills it again', [insert(readTogether), ...others(readTogether, 'h')], true],
      ['replaces one graph of each side', [readAlone, readTogether].flatMap((graph) => [drop(graph), insert(graph)]), false],
      ['empties the one read together', [drop(readTogether)], true],
      ['fills it and empties the one read alone', [insert(readTogether), drop(readAlone)], true],
    ];
    return withStore(async (store, fixture) => {
      // Every write names all the graphs, so each is checked the same way in every step.
      for (const [name, operations, changes] of steps) {
        expect(await writeWithRevision(store, fixture, all, operations), name).toEqual({ revision: changes, presence: changes });
      }
    }, { ...base, members: all });
  }, 60_000);

  it('changes the revision exactly when a member is filled or emptied, for generated writes', async () => {
    const pool = revisionFixture().members.length;
    const graph = fc.nat({ max: pool - 1 });
    const value = fc.constantFrom('a', 'b');
    const operation = fc.oneof(
      fc.tuple(graph, value).map(([i, v]) => ({ graphs: [i], text: ([g]: string[]) => [insert(g!, v)] })),
      graph.map((i) => ({ graphs: [i], text: ([g]: string[]) => [insertBlank(g!)] })),
      fc.tuple(graph, value).map(([i, v]) => ({ graphs: [i], text: ([g]: string[]) => [remove(g!, v)] })),
      graph.map((i) => ({ graphs: [i], text: ([g]: string[]) => [`DELETE WHERE { GRAPH <${g}> { ?s <urn:p> ?o } }`] })),
      graph.map((i) => ({ graphs: [i], text: ([g]: string[]) => [drop(g!)] })),
      fc.tuple(graph, value).map(([i, v]) => ({ graphs: [i], text: ([g]: string[]) => [drop(g!), insert(g!, v)] })),
      fc.tuple(fc.uniqueArray(graph, { minLength: 2, maxLength: pool }), value).map(([graphs, v]) => ({
        graphs, text: (names: string[]) => [`INSERT DATA { ${names.map((g) => triple(g, v)).join(' ')} }`] })),
    );
    // A write may declare members that it leaves as they are.
    const write = fc.record({ operations: fc.array(operation, { minLength: 1, maxLength: 4 }), declared: fc.uniqueArray(graph, { maxLength: pool }) });
    const runs = backend === 'blazegraph' ? 8 : Math.min(propertyOptions().numRuns, 60);
    await fc.assert(fc.asyncProperty(fc.array(write, { minLength: 1, maxLength: 6 }), (writes) => withStore(async (store, fixture) => {
      const name = (i: number) => fixture.members[i]!;
      for (const { operations, declared } of writes) {
        const touched = [...new Set([...operations.flatMap((one) => one.graphs), ...declared])].map(name);
        const { revision, presence } = await writeWithRevision(store, fixture, touched, operations.flatMap((one) => one.text(one.graphs.map(name))));
        expect(revision).toBe(presence);
      }
    })), { ...propertyOptions(), numRuns: runs });
  }, 300_000);
});

it('takes its members from the membership that the store gives a read graph, which holds no child context graph', () => {
  for (const { target: { membership }, shared, assets, others } of revisionFixture().layouts) {
    expect([...shared, ...assets].filter((graph) => !matchesGraphNameTest(membership, graph))).toEqual([]);
    expect(others.filter((graph) => matchesGraphNameTest(membership, graph))).toEqual([]);
  }
});

it('asks before and after a write whether each member holds a triple, and reads a graph that many assets share only up to its first', () => {
  const render = createSparqlTermPolicy('reject').renderer({ adapter: 'blazegraph', operation: 'insert' }, () => {});
  /** The plan for a write's members. The write asks by it once before its own change and once after it. */
  const planOf = (write: ReadGraphWrite, { readGraph, membership }: ReadGraphTarget, members: readonly string[]) => {
    const plan = memberPresencePlan(parseReadGraphIri(readGraph)!, members);
    const { before, after } = readGraphWriteChange(write, { readGraph, membership }, new Set(members), render);
    for (const operations of [before, after]) {
      expect(operations.join('\n').split(memberPresencePattern(plan)), `${write.kind} ${members.join(' ')}`).toHaveLength(2);
    }
    return plan;
  };
  const quads = (graphs: readonly string[]) => graphs.map((graph) => q('urn:s', '"o"', graph));
  for (const { target, shared, assets } of revisionFixture().layouts) {
    const insert = (graphs: readonly string[]) => {
      const { alone, together } = planOf({ kind: 'insert', quads: quads(graphs) }, target, graphs);
      return { alone: [...alone].sort(), together: [...together].sort() };
    };
    const sharedAlone = [...shared].sort();
    // A write's only member is read alone, whatever it holds.
    for (const graph of [...shared, assets[0]!]) {
      for (const write of [
        { kind: 'insert', quads: quads([graph]) }, { kind: 'delete', quads: quads([graph]) },
        { kind: 'delete-matching', graph, pattern: { subject: 'urn:s' } }, { kind: 'replace-subject', graph, subject: 'urn:s' },
      ] satisfies ReadGraphWrite[]) expect(planOf(write, target, [graph])).toEqual({ alone: [graph], together: [] });
    }
    // Working memory has no graph that many assets share.
    if (shared.length > 0) expect(insert(shared)).toEqual({ alone: sharedAlone, together: [] });
    // The graphs of one asset each are read together, without a sub-select for each; a shared graph is read alone among them too.
    for (const names of [assets.slice(0, 2), assets]) {
      const together = [...names].sort();
      expect(insert(names)).toEqual({ alone: [], together });
      expect(insert([...shared, ...names])).toEqual({ alone: sharedAlone, together });
      expect(insert([...names, ...shared])).toEqual({ alone: sharedAlone, together });
    }
  }
});

it('reads a member alone up to its first triple, and the others with one EXISTS', () => {
  const triple = '{ ?memberSubject ?memberPredicate ?memberObject }';
  expect(memberPresencePattern({ alone: ['urn:a', 'urn:b'], together: ['urn:c', 'urn:d'] })).toBe([
    `{ SELECT (<urn:a> AS ?member) WHERE { GRAPH <urn:a> ${triple} } LIMIT 1 }`,
    `{ SELECT (<urn:b> AS ?member) WHERE { GRAPH <urn:b> ${triple} } LIMIT 1 }`,
    `{ VALUES ?member { <urn:c> <urn:d> } FILTER EXISTS { GRAPH ?member ${triple} } }`,
  ].join(' UNION '));
});

it('reads at most 16 shared graphs of one read graph on their own, the root graphs among them', () => {
  const { root, readGraph } = revisionFixture();
  const verified = Array.from({ length: 40 }, (_, i) => `${root}/_verifiable_memory/${i + 100}`);
  const members = [...verified, `${root}/code`, root];
  const { alone, together } = memberPresencePlan(parseReadGraphIri(readGraph)!, members);
  expect(alone).toHaveLength(16);
  expect(alone).toEqual(expect.arrayContaining([root, `${root}/code`]));
  expect([...alone, ...together].sort()).toEqual([...members].sort());
});

it('plans a member once when the write names it more than once', () => {
  const { root, assets, readGraph } = revisionFixture();
  const plan = (...touched: string[]) => memberPresencePlan(parseReadGraphIri(readGraph)!, touched);
  const [first, second] = assets as [string, string];
  expect(plan(root, root)).toEqual({ alone: [root], together: [] });
  expect(plan(first, first)).toEqual({ alone: [first], together: [] });
  expect(plan(first, root, second, first, root)).toEqual({ alone: [root], together: [first, second] });
});

it('checks each read graph of a write on its own, with a limit and a revision of its own', async () => {
  const adapter = new OxigraphStore();
  try {
    const fixture = layerFixture(`overlap-${randomUUID()}`);
    const { root, readGraphs: { wholeVm, codeVm } } = fixture;
    const { store } = await layeredStore(adapter, { backend: 'oxigraph' }, fixture, true);
    const verified = (base: string) => Array.from({ length: 20 }, (_, i) => `${base}/_verifiable_memory/${i + 100}`);
    const inCode = verified(`${root}/code`);
    const all = [...verified(root), ...inCode];
    const revisions = () => Promise.all([wholeVm, codeVm].map(async (readGraph) => {
      const result = await adapter.query(readGraphStateRowQuery(readGraph));
      return parseReadGraphStateRows(result.type === 'bindings' ? result.bindings : []).rows[0]!.memberRevision;
    }));
    const sent = vi.spyOn(adapter, 'insert');
    await store.insert(all.map((graph) => q('urn:s', '"o"', graph)));
    const { before, after } = (sent.mock.calls[0]![1] as ReadGraphWriteOptions).readGraphPlan!;
    // The sub-graph's members are members of the whole context graph too, and are checked for both.
    for (const [readGraph, touched] of [[wholeVm, all], [codeVm, inCode]] as const) {
      const plan = memberPresencePlan(parseReadGraphIri(readGraph)!, touched);
      expect([plan.alone.length, plan.together.length]).toEqual([16, touched.length - 16]);
      for (const operations of [before, after]) {
        expect(operations.filter((text) => text.includes(`<${readGraph}> <`) && text.includes(memberPresencePattern(plan)))).toHaveLength(1);
      }
    }
    for (const operations of [before, after]) expect(operations.join('\n').match(/ LIMIT 1 /g)).toHaveLength(2 * 16);
    const [whole, code] = await revisions();
    expect([whole, code]).not.toContainEqual(['initial']);
    // A graph outside the sub-graph is filled in a write to both: only the whole context graph gets a new revision.
    await store.insert([`${root}/_verifiable_memory/7`, inCode[0]!].map((graph) => q('urn:next', '"o"', graph)));
    const [nextWhole, nextCode] = await revisions();
    expect(nextWhole).not.toEqual(whole);
    expect(nextCode).toEqual(code);
  } finally {
    await adapter.close();
  }
});

// The checks above see which requests are sent. This one sees what Blazegraph reads for them, through the store's own insert.
it.each(endpoint ? [endpoint] : [])('does not go through shared graphs of 100,000 triples to write to them on blazegraph', async (server) => {
  const manager = new BlazegraphNamespaceManager({ namespaceApiUrl: blazegraphNamespaceApiUrlFromSparqlEndpoint(server) });
  const handles = await manager.acquireMany([`member-revision-${randomUUID()}`]);
  const url = handles[0]!.sparqlUrl;
  const adapter = new BlazegraphStore(url, { timeout: 60_000 });
  try {
    const fixture = layerFixture('sizes');
    const { root, readGraphs: { wholeVm } } = fixture;
    const { store } = await layeredStore(adapter, { backend: 'blazegraph', options: { url } }, fixture, true);
    const assets = fixture.graphs.slice(1, 3);
    const verified = `${root}/_verifiable_memory/8`;
    await adapter.insert([q('urn:s', '"o"', verified)]);
    const lookups = async (write: () => Promise<unknown>) => {
      const before = await blazegraphIndexLookups(url);
      await write();
      return await blazegraphIndexLookups(url) - before;
    };
    let writes = 0;
    const insert = (graphs: readonly string[]) => lookups(() => store.insert(graphs.map((graph) => q(`urn:write:${writes += 1}`, '"new"', graph))));
    const measure = async () => ({
      alone: await insert([root]),
      amongAssets: await insert([root, ...assets]),
      twoShared: await insert([root, verified]),
      // What it costs to go through the whole graph once, as Blazegraph does for this form.
      whole: await lookups(() => adapter.update!(`INSERT { GRAPH <urn:out> { <urn:s> <urn:p> ?g } } WHERE { VALUES ?g { <${root}> } FILTER EXISTS { GRAPH ?g { ?s ?p ?o } } }`)),
    });
    const small = await measure();
    for (const graph of [root, verified]) await adapter.insert(Array.from({ length: 100_000 }, (_, i) => q(`urn:size:${i}`, `"${i}"`, graph)));
    const large = await measure();
    const whole = large.whole - small.whole;
    expect(whole).toBeGreaterThan(2_000);
    expect(large.alone - small.alone).toBeLessThan(whole / 3);
    expect(large.amongAssets - small.amongAssets).toBeLessThan(whole / 3);
    expect(large.twoShared - small.twoShared).toBeLessThan(whole / 3);
    // None of these writes filled or emptied a member. One that fills a member beside the large graph changes the revision.
    const revision = async () => {
      const result = await adapter.query(readGraphStateRowQuery(wholeVm));
      return parseReadGraphStateRows(result.type === 'bindings' ? result.bindings : []).rows[0]!.memberRevision;
    };
    expect(await revision()).toEqual(['initial']);
    await insert([root, `${root}/_verifiable_memory/7`]);
    expect(await revision()).not.toEqual(['initial']);
  } finally {
    await adapter.close();
    await manager.disposeAll(handles);
  }
}, 120_000);
