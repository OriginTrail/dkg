// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  DKG_ONTOLOGY,
  SYSTEM_CONTEXT_GRAPHS,
  contextGraphCatalogUri,
  contextGraphDataGraphUri,
} from '@origintrail-official/dkg-core';
import { type OxigraphStore, type Quad, type TripleStore } from '@origintrail-official/dkg-storage';

import { RECIPIENT_KEY_ROUTE_PREDICATES } from '../src/internal/recipient-key-route-fence.js';
import {
  AGENT, CG_DID, CONTROL_GRAPH, JOIN_CACHE, KA_GRAPH, KA_UAL, KEY_IRI, MEMORY_LAYER, META_GRAPH, NAME,
  PROFILE_GRAPH, SWM_META_GRAPH, keyFact, quad, stack,
} from './_helpers/recipient-fence-stack.js';

type Operation = (store: TripleStore) => Promise<unknown>;

interface Universe {
  readonly graphs: readonly string[];
  readonly subjects: readonly string[];
  readonly predicates: readonly string[];
  readonly irregular: readonly string[];
  readonly prefixes: readonly string[];
  /** The graph and quads of a replace of a graph together with a metadata subject. */
  readonly metaGraph: string;
}

const iri = (values: readonly string[]) => fc.constantFrom(...values);

/** Names an operation by its arguments, so that a counterexample reads as what it did. */
const named = (label: string, args: unknown, run: Operation): Operation =>
  Object.assign(run, { toString: () => `${label}(${JSON.stringify(args)})` });

/** Every operation the store wrapper can see, over the terms of one universe, including malformed ones. */
function operations(u: Universe): fc.Arbitrary<Operation> {
  const quadIn = (graph: fc.Arbitrary<string>, subject: fc.Arbitrary<string> = iri(u.subjects)): fc.Arbitrary<Quad> =>
    fc.record({ subject, predicate: iri(u.predicates), object: fc.constantFrom('"a"', '"b"'), graph });
  const pattern = fc.record({
    graph: fc.option(iri([...u.graphs, ...u.irregular]), { nil: undefined }),
    subject: fc.option(iri([...u.subjects, ...u.irregular]), { nil: undefined }),
    predicate: fc.option(iri([...u.predicates, ...u.irregular]), { nil: undefined }),
  });
  return fc.oneof(
    fc.array(quadIn(iri(u.graphs)), { minLength: 1, maxLength: 3 }).map((q): Operation => named('insert', q, (s) => s.insert(q))),
    fc.array(quadIn(iri(u.graphs)), { minLength: 1, maxLength: 3 }).map((q): Operation => named('delete', q, (s) => s.delete(q))),
    fc.array(quadIn(iri(u.graphs), fc.constant('_:b0')), { minLength: 1, maxLength: 2 }).map((q): Operation => named('deleteBlank', q, (s) => s.delete(q))),
    pattern.map((p): Operation => named('deleteByPattern', p, (s) => s.deleteByPattern(p))),
    pattern.map((p): Operation => named('deleteByPatternWithoutCount', p, (s) => s.deleteByPatternWithoutCount!(p))),
    iri(u.graphs).map((graph): Operation => named('dropGraph', graph, (s) => s.dropGraph(graph))),
    iri(u.graphs).chain((graph) => fc.array(quadIn(fc.constant(graph)), { maxLength: 3 })
      .map((q): Operation => named('replaceGraph', [graph, q], (s) => s.replaceGraph!(graph, q)))),
    fc.tuple(iri(u.graphs), iri(u.subjects)).chain(([graph, subject]) =>
      fc.array(quadIn(fc.constant(graph), fc.constant(subject)), { maxLength: 3 })
        .map((q): Operation => named('replaceSubject', [graph, subject, q], (s) => s.replaceSubject!(graph, subject, q)))),
    fc.tuple(iri(u.graphs), iri(u.subjects), fc.array(quadIn(iri(u.graphs)), { maxLength: 2 })).map(
      ([graph, subject, graphQuads]): Operation => named('replaceGraphAndSubject', [graph, subject, graphQuads], (s) => s.replaceGraphAndSubject!(
        graph,
        graphQuads.map((q) => ({ ...q, graph })),
        u.metaGraph,
        subject,
        [quad(subject, NAME, u.metaGraph), quad(subject, u.predicates[0]!, u.metaGraph)],
      )),
    ),
    fc.tuple(iri(u.graphs), iri(u.prefixes)).map(([graph, prefix]): Operation =>
      named('deleteBySubjectPrefix', [graph, prefix], (s) => s.deleteBySubjectPrefix(graph, prefix))),
    fc.tuple(iri(u.graphs), iri(u.subjects), iri(u.predicates)).map(([graph, subject, predicate]): Operation =>
      named('insertDataUpdate', [graph, subject, predicate], (s) =>
        s.update!(`INSERT DATA { GRAPH <${graph}> { <${subject}> <${predicate}> "u" } }`))),
    iri(u.graphs).map((graph): Operation =>
      named('deleteWhereQuery', graph, (s) => s.query(`DELETE WHERE { GRAPH <${graph}> { ?s ?p ?o } }`))),
  );
}

// ---------------------------------------------------------------------------
// Property: whatever a wrapper operation does to the key and route facts a
// resolution reads, the fence has moved. Oracle: the set of (graph, subject,
// predicate, object) rows with an agent DID subject and a key or route
// predicate, read straight from the store.
// ---------------------------------------------------------------------------

const KEY_UNIVERSE: Universe = {
  graphs: [PROFILE_GRAPH, JOIN_CACHE, META_GRAPH, SWM_META_GRAPH, CONTROL_GRAPH, KA_GRAPH, 'urn:dkg:graph:new1', 'urn:dkg:graph:new2'],
  subjects: [AGENT, AGENT.toLowerCase(), KEY_IRI, CG_DID, 'urn:dkg:share:s1', 'urn:dkg:promote-queue:job:j1', KA_UAL, 'urn:x:other'],
  predicates: [...RECIPIENT_KEY_ROUTE_PREDICATES, NAME, MEMORY_LAYER, DKG_ONTOLOGY.DKG_ACCESS_POLICY, 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type'],
  irregular: ['', `<${AGENT}`, `<${AGENT}>`, 'urn:x y', 'urn:x"y'],
  prefixes: ['urn:', 'did:dkg:agent:', 'did:dkg:agent:0xAb', 'did:dkg:', 'urn:x:'],
  metaGraph: META_GRAPH,
};

const ORACLE = `SELECT ?g ?s ?p ?o WHERE {
  VALUES ?p { ${[...RECIPIENT_KEY_ROUTE_PREDICATES].map((p) => `<${p}>`).join(' ')} }
  GRAPH ?g { ?s ?p ?o }
  FILTER(STRSTARTS(STR(?s), "did:dkg:agent:"))
}`;

async function relevantFacts(store: OxigraphStore): Promise<string> {
  const result = await store.query(ORACLE);
  if (result.type !== 'bindings') throw new Error('oracle returned no bindings');
  return JSON.stringify(result.bindings.map((row) => [row['g'], row['s'], row['p'], row['o']].join(' ')).sort());
}

describe('recipient key/route fence is sound over random wrapper operations (GH#3067)', () => {
  it('moves whenever an operation changes a key or route fact, whatever the order and whether the graphs were scanned', async () => {
    await fc.assert(
      fc.asyncProperty(fc.boolean(), fc.array(operations(KEY_UNIVERSE), { minLength: 1, maxLength: 10 }), async (scanFirst, ops) => {
        const { wrapper, store, fence } = await stack();
        try {
          if (!scanFirst) await wrapper.update!('INSERT DATA { GRAPH <urn:dkg:graph:staler> { <urn:x:s> <urn:x:p> "o" } }');
          for (const run of ops) {
            const factsBefore = await relevantFacts(store);
            const revisionBefore = fence.revision;
            try { await run(wrapper); } catch { /* a refused or failed operation may have changed nothing, or something */ }
            const factsAfter = await relevantFacts(store);
            if (factsAfter !== factsBefore && fence.revision === revisionBefore) {
              throw new Error(`fence did not move although key facts changed\nbefore: ${factsBefore}\nafter: ${factsAfter}`);
            }
          }
        } finally {
          await store.close();
        }
      }),
      { numRuns: 150 },
    );
  }, 120_000);

  it('moves whenever an operation changes a key or route fact, also beside updates that time out and commit later', async () => {
    // Few graphs and mostly key facts, so that a removal often meets what an update added late.
    const graph = iri([KA_GRAPH, 'urn:dkg:graph:new1', 'urn:dkg:graph:new2']);
    const source = fc.oneof(graph, fc.constant(PROFILE_GRAPH));
    const row = fc.constantFrom(`<${AGENT}> <${DKG_ONTOLOGY.DKG_PEER_ID}> "late"`, `<${KEY_IRI}> <${DKG_ONTOLOGY.DKG_REVOKED_AT}> "late"`, `<urn:x:other> <${NAME}> "late"`);
    const removal = fc.oneof(
      graph.map((g): Operation => named('dropGraph', g, (s) => s.dropGraph(g))),
      graph.map((g): Operation => named('replaceGraph', g, (s) => s.replaceGraph!(g, []))),
      graph.map((g): Operation => named('deleteByPattern', g, (s) => s.deleteByPattern({ graph: g }))),
    );
    const lateUpdate = fc.oneof(
      fc.tuple(graph, row).map(([g, r]) => ({ graphs: [g], sparql: `INSERT DATA { GRAPH <${g}> { ${r} } }` })),
      fc.tuple(graph, row).map(([g, r]) => ({ graphs: [g], sparql: `DROP SILENT GRAPH <${g}>; INSERT DATA { GRAPH <${g}> { ${r} } }` })),
      graph.map((g) => ({ graphs: [g], sparql: `DELETE WHERE { GRAPH <${g}> { ?s ?p ?o } }` })),
      fc.tuple(source, graph).map(([from, to]) => ({ graphs: [to], sparql: `INSERT { GRAPH <${to}> { ?s ?p ?o } } WHERE { GRAPH <${from}> { ?s ?p ?o } }` })),
      fc.tuple(source, graph).map(([from, to]) => ({ graphs: [from, to],
        sparql: `DELETE { GRAPH <${from}> { ?s ?p ?o } } INSERT { GRAPH <${to}> { ?s ?p ?o } } WHERE { GRAPH <${from}> { ?s ?p ?o } }` })),
    );
    const step = fc.oneof(
      { weight: 6, arbitrary: removal.map((run) => ({ kind: 'operation' as const, run })) },
      { weight: 1, arbitrary: operations(KEY_UNIVERSE).map((run) => ({ kind: 'operation' as const, run })) },
      { weight: 3, arbitrary: lateUpdate.map((update) => ({ kind: 'times out' as const, update })) },
      { weight: 3, arbitrary: fc.constant({ kind: 'commits' as const }) },
      { weight: 3, arbitrary: fc.constant({ kind: 'scan' as const }) },
    );
    await fc.assert(
      fc.asyncProperty(fc.array(step, { minLength: 4, maxLength: 24 }), async (steps) => {
        let timesOut = false;
        const { wrapper, store, fence } = await stack({ inner: (inner) => new Proxy(inner, {
          get(target, key) {
            if (key === 'update' && timesOut) return async () => { throw new Error('timed out'); };
            const value = Reflect.get(target, key, target);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        }) });
        const open: string[] = [];
        try {
          for (const next of steps) {
            if (next.kind === 'scan') await fence.ensureReady();
            else if (next.kind === 'commits') { const sparql = open.shift(); if (sparql) await store.update(sparql); }
            else if (next.kind === 'times out') {
              timesOut = true;
              await expect(wrapper.update!(next.update.sparql, { writtenGraphs: next.update.graphs })).rejects.toThrow('timed out');
              timesOut = false;
              open.push(next.update.sparql);
            } else {
              const factsBefore = await relevantFacts(store);
              const revisionBefore = fence.revision;
              try { await next.run(wrapper); } catch { /* it may have changed nothing, or something */ }
              if (await relevantFacts(store) !== factsBefore) expect(fence.revision).not.toBe(revisionBefore);
            }
          }
        } finally {
          await store.close();
        }
      }),
      { numRuns: 2_000 },
    );
  }, 120_000);

  it('leaves no check current whose key was removed since, however writes, scans and other checks overlap', async () => {
    const G = 'urn:dkg:graph:new1';
    const write = fc.constantFrom<Operation>(
      named('dropGraph', G, (s) => s.dropGraph(G)),
      named('deleteByPattern', G, (s) => s.deleteByPattern({ graph: G, subject: AGENT })),
      named('insert', G, (s) => s.insert([keyFact(G)])),
      named('update', G, (s) => s.update!(`INSERT DATA { GRAPH <${G}> { <${AGENT}> <${DKG_ONTOLOGY.DKG_PEER_ID}> "v" } }`, { writtenGraphs: [G] })),
      // Writes that hold no key: the list is untrusted after them, or for good when one that names no graph is lost.
      named('update elsewhere', undefined, (s) => s.update!('INSERT DATA { GRAPH <urn:dkg:ledger> { <urn:x:s> <urn:x:p> "v" } }', { writtenGraphs: ['urn:dkg:ledger'] })),
      named('update of unnamed graphs', undefined, (s) => s.update!('INSERT DATA { GRAPH <urn:dkg:ledger> { <urn:x:s> <urn:x:p> "v" } }')),
    );
    // Each write comes up three times: it begins, takes effect, settles. `lost`: its answer never comes.
    const plan = fc.array(fc.record({ run: write, lost: fc.boolean() }), { minLength: 1, maxLength: 3 }).chain((writes) => {
      const steps = [...writes.flatMap((_, at) => [at, at, at]), 'check without a scan', 'check', 'scan'] as const;
      return fc.record({ writes: fc.constant(writes), seeded: fc.boolean(), steps: fc.shuffledSubarray([...steps], { minLength: steps.length }) });
    });
    await fc.assert(
      fc.asyncProperty(plan, async ({ writes, seeded, steps }) => {
        interface Held { takeEffect(): Promise<void>; settle(): void }
        let last: Held | undefined;
        let lost = false;
        const { wrapper, store, fence } = await stack({ inner: (inner) => new Proxy(inner, {
          get(target, key) {
            const value = Reflect.get(target, key, target);
            if (typeof value !== 'function') return value;
            if (!['dropGraph', 'deleteByPattern', 'insert', 'update'].includes(String(key))) return value.bind(target);
            return (...args: unknown[]) => new Promise((resolve, reject) => {
              const fails = lost;
              let result: unknown;
              last = { takeEffect: async () => { result = await value.apply(target, args); },
                settle: () => (fails ? reject(new Error('timed out')) : resolve(result)) };
            });
          },
        }) });
        const facts = async () => JSON.parse(await relevantFacts(store)) as string[];
        const held = new Map<number, Held[]>();
        const checks: { readonly revision: number; readonly facts: string[] }[] = [];
        try {
          // A key from before: no scan has seen its graph yet.
          if (seeded) { await store.insert([keyFact(G)]); fence.noteUnscopedWrite(); }
          for (const next of steps) {
            if (next === 'scan') await fence.ensureReady();
            else if (typeof next === 'string') {
              if (next === 'check') await fence.ensureReady();
              checks.push({ revision: fence.revision, facts: await facts() });
            } else {
              const stages = held.get(next);
              if (!stages) {
                lost = writes[next]!.lost;
                void Promise.resolve(writes[next]!.run(wrapper)).catch(() => {});
                held.set(next, [last!]);
              } else if (stages.length === 1) { await stages[0]!.takeEffect(); stages.push(stages[0]!); }
              else { stages[0]!.settle(); await new Promise((resolve) => { setImmediate(resolve); }); }
            }
            const now = new Set(await facts());
            for (const check of checks) {
              if (check.facts.every((fact) => now.has(fact))) continue;
              for (const agents of [[], [AGENT.slice('did:dkg:agent:'.length)]]) expect(fence.isCurrentFor(check.revision, agents)).toBe(false);
            }
          }
        } finally {
          await store.close();
        }
      }),
      { numRuns: 2_000 },
    );
  }, 120_000);

  it('does not move for operations built only from harmless graphs, subjects, predicates and payloads', async () => {
    const harmlessGraph = iri([META_GRAPH, SWM_META_GRAPH, CONTROL_GRAPH, KA_GRAPH, 'urn:dkg:graph:new1']);
    const harmlessSubject = iri(['urn:dkg:share:s1', 'urn:dkg:promote-queue:job:j1', KA_UAL, 'urn:x:other', CG_DID]);
    const harmlessPredicate = iri([NAME, MEMORY_LAYER, DKG_ONTOLOGY.DKG_ACCESS_POLICY]);
    const harmlessQuad = fc.record({ subject: harmlessSubject, predicate: harmlessPredicate, object: fc.constant('"a"'), graph: harmlessGraph });
    const harmless: fc.Arbitrary<Operation> = fc.oneof(
      fc.array(harmlessQuad, { minLength: 1, maxLength: 3 }).map((q): Operation => named('insert', q, (s) => s.insert(q))),
      fc.array(harmlessQuad, { minLength: 1, maxLength: 3 }).map((q): Operation => named('delete', q, (s) => s.delete(q))),
      fc.record({ graph: harmlessGraph, subject: harmlessSubject }).map((p): Operation =>
        named('deleteByPatternWithoutCount', p, (s) => s.deleteByPatternWithoutCount!(p))),
      fc.record({ graph: harmlessGraph, predicate: harmlessPredicate }).map((p): Operation =>
        named('deleteByPattern', p, (s) => s.deleteByPattern(p))),
      harmlessGraph.map((g): Operation => named('dropGraph', g, (s) => s.dropGraph(g))),
      harmlessGraph.chain((g) => fc.array(fc.record({ subject: harmlessSubject, predicate: harmlessPredicate, object: fc.constant('"a"'), graph: fc.constant(g) }), { maxLength: 3 })
        .map((q): Operation => named('replaceGraph', [g, q], (s) => s.replaceGraph!(g, q)))),
      fc.tuple(harmlessGraph, harmlessSubject).map(([g, subject]): Operation =>
        named('replaceSubject', [g, subject], (s) => s.replaceSubject!(g, subject, [{ subject, predicate: NAME, object: '"a"', graph: g }]))),
    );
    await fc.assert(
      fc.asyncProperty(fc.array(harmless, { minLength: 1, maxLength: 10 }), async (ops) => {
        const { wrapper, store, fence } = await stack();
        try {
          const before = fence.revision;
          for (const run of ops) {
            try { await run(wrapper); } catch { /* ignore */ }
          }
          expect(fence.revision).toBe(before);
        } finally {
          await store.close();
        }
      }),
      { numRuns: 100 },
    );
  }, 120_000);
});

// ---------------------------------------------------------------------------
// Property: whatever a wrapper operation does to the peer allowlist a context
// graph's projection builds, its peer gate revision has moved. Oracle: the
// allowlist the projection rebuilds from the store before and after.
// ---------------------------------------------------------------------------

const GATE_CG = '0xabc/proj';
const GATE_UNIVERSE: Universe = {
  graphs: [
    META_GRAPH, contextGraphCatalogUri(GATE_CG), contextGraphDataGraphUri(SYSTEM_CONTEXT_GRAPHS.AGENTS),
    contextGraphDataGraphUri(SYSTEM_CONTEXT_GRAPHS.ONTOLOGY), SWM_META_GRAPH, KA_GRAPH, CONTROL_GRAPH,
  ],
  subjects: [CG_DID, `${CG_DID}/sub`, `did:dkg:agent-delegation:${GATE_CG}:d1`, KA_UAL, AGENT, 'urn:x:other', 'urn:dkg:assertion:a1'],
  predicates: [DKG_ONTOLOGY.DKG_ALLOWED_PEER, DKG_ONTOLOGY.DKG_ACCESS_POLICY, DKG_ONTOLOGY.DKG_ALLOWED_AGENT, MEMORY_LAYER, NAME, DKG_ONTOLOGY.DKG_PEER_ID],
  irregular: ['', `<${CG_DID}`, 'urn:x y', 'relative-name'],
  prefixes: ['urn:', 'did:dkg:', 'did:dkg:context-graph:', 'did:dkg:agent-delegation:'],
  metaGraph: META_GRAPH,
};

describe('peer gate revision is sound over random wrapper operations (GH#3067)', () => {
  it('moves whenever an operation changes the allowlist the projection builds', async () => {
    await fc.assert(
      fc.asyncProperty(fc.array(operations(GATE_UNIVERSE), { minLength: 1, maxLength: 10 }), async (ops) => {
        const { wrapper, store, projection } = await stack();
        const allowlist = async (): Promise<string> => {
          projection.requireFreshRead(GATE_CG);
          return JSON.stringify([...(await projection.get(GATE_CG)).allowedPeers].sort());
        };
        try {
          await wrapper.insert([
            quad(CG_DID, DKG_ONTOLOGY.DKG_ALLOWED_PEER, META_GRAPH),
            { ...quad(CG_DID, DKG_ONTOLOGY.DKG_ALLOWED_PEER, META_GRAPH), object: '"peer-b"' },
          ]);
          for (const run of ops) {
            const before = await allowlist();
            const revisionBefore = projection.peerGateRevision.read(GATE_CG);
            try { await run(wrapper); } catch { /* a refused or failed operation may have changed nothing, or something */ }
            const after = await allowlist();
            if (after !== before && projection.peerGateRevision.read(GATE_CG) === revisionBefore) {
              throw new Error(`peer gate revision did not move although the allowlist changed\nbefore: ${before}\nafter: ${after}`);
            }
          }
        } finally {
          await store.close();
        }
      }),
      { numRuns: 150 },
    );
  }, 120_000);
});
