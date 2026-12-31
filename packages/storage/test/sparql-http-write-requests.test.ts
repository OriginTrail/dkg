import { PLAN, planned, carrying, registerWriteRequestContract, registerHttpUpdateTextContract } from './helpers/write-request-contract.js';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  missingReadGraphMethods,
  readGraphCapabilitiesOf,
} from '../src/read-graph/adapter-contract.js';
import {
  newSparqlHttpTestStore,
  recordSparqlHttpWrite,
  SPARQL_HTTP_WRITE_CASES,
} from './helpers/sparql-http-write-requests.js';
import { createManagedOxigraphSparqlStoreV1, SparqlHttpStore } from '../src/adapters/sparql-http.js';

/**
 * The requests SparqlHttpStore sends for each write method, recorded on the
 * base of this change with `recordSparqlHttpWrite`. A write that carries no
 * read-graph operations must keep sending exactly these requests.
 */
const TODAY: Readonly<Record<string, readonly string[]>> = JSON.parse(
  readFileSync(new URL('./fixtures/sparql-http-write-requests.json', import.meta.url), 'utf8'),
);

describe('SparqlHttpStore write requests with read-graph operations', () => {
  const plannedCases = SPARQL_HTTP_WRITE_CASES;
  const plannedMethods = [...new Set(plannedCases.map((c) => c.name.split(' ')[0]!))].sort();

  it('replaceGraph sends its cleanup after a failed update without the operations', async () => {
    const replaceGraph = SPARQL_HTTP_WRITE_CASES.find((c) => c.name === 'replaceGraph')!;
    const { requests, error } = await recordSparqlHttpWrite(
      (store) => replaceGraph.run(store, planned(PLAN)),
      { fail: (request) => request.body.includes('MOVE SILENT GRAPH') || request.body.includes('MOVE GRAPH') },
    );
    expect(String(error)).toMatch(/500/);
    expect(requests).toEqual([
      carrying(TODAY.replaceGraph![0]!),
      'application/sparql-update\nDROP SILENT GRAPH <urn:dkg:internal:atomic-graph-replace:{uuid-1}>',
    ]);
  });

  it('counts the read graphs a planned write maintains among the graphs it writes', async () => {
    const replaceSubject = SPARQL_HTTP_WRITE_CASES.find((c) => c.name === 'replaceSubject')!;
    const [readGraph] = PLAN.readGraphs;
    const { error } = await recordSparqlHttpWrite(async (store) => {
      const before = store.getWriteRevision(readGraph!);
      await replaceSubject.run(store);
      expect(store.getWriteRevision(readGraph!)).toEqual(before);
      await replaceSubject.run(store, planned(PLAN));
      const after = store.getWriteRevision(readGraph!);
      expect(after.generation).not.toEqual(before.generation);
      expect(after.stable).toBe(true);
    });
    expect(error).toBeUndefined();
  });

  it('declares every write it sends with operations on an atomic endpoint, and that updates may run side by side', () => {
    for (const profile of ['atomic-update', 'atomic-readback'] as const) {
      const store = newSparqlHttpTestStore(profile);
      expect(missingReadGraphMethods(store, readGraphCapabilitiesOf(store))).toEqual([]);
      expect([...store.readGraphCapabilities.methods].sort()).toEqual(plannedMethods);
      expect(store.readGraphCapabilities.serialUpdates).toBe(false);
      // A generic endpoint's OFFSET pages need not keep their triples: a build copies a large member graph whole.
      expect(store.readGraphCapabilities.memberPages).toBeUndefined();
    }
  });

  it('promises that an earlier process\'s updates have settled only on the Oxigraph server the daemon runs', () => {
    // The daemon's server listens on loopback only; nothing here sends a request.
    const queryEndpoint = 'http://127.0.0.1:1/query';
    // That store is always atomic, whatever profile its options name.
    const attached = createManagedOxigraphSparqlStoreV1({ queryEndpoint });
    expect(attached.readGraphCapabilities.settlesEarlierProcessUpdates).toBeUndefined();
    const managed = createManagedOxigraphSparqlStoreV1({ queryEndpoint }, { settlesEarlierProcessUpdates: true });
    expect(managed.readGraphCapabilities).toMatchObject({ serialUpdates: false, settlesEarlierProcessUpdates: true });
    expect(managed.readGraphCapabilities.methods).toEqual(newSparqlHttpTestStore('atomic-readback').readGraphCapabilities.methods);
    for (const consistencyProfile of ['best-effort', 'atomic-update', 'atomic-readback'] as const) {
      expect(newSparqlHttpTestStore(consistencyProfile).readGraphCapabilities.settlesEarlierProcessUpdates).toBeUndefined();
      // A configuration can name the server and call it managed, but cannot make the promise.
      const named = new SparqlHttpStore({ queryEndpoint, consistencyProfile, managedByDkg: true, managedOxigraph: true });
      expect(named.readGraphCapabilities.settlesEarlierProcessUpdates).toBeUndefined();
    }
  });

  it('declares nothing on a best-effort endpoint, and refuses operations there before it sends anything', async () => {
    const store = newSparqlHttpTestStore('best-effort');
    expect(store.readGraphCapabilities.methods).toEqual([]);
    expect(missingReadGraphMethods(store, readGraphCapabilitiesOf(store)).sort()).toEqual(plannedMethods);
    for (const name of ['delete', 'deleteByPatternWithoutCount', 'dropGraph', 'update']) {
      const writeCase = SPARQL_HTTP_WRITE_CASES.find((c) => c.name === name)!;
      const { requests, error } = await recordSparqlHttpWrite((s) => writeCase.run(s, planned(PLAN)), { profile: 'best-effort' });
      expect(String(error)).toMatch(/cannot send read-graph operations in its request/);
      expect(requests).toEqual([]);
      // Without a plan the best-effort endpoint gets today's requests.
      expect((await recordSparqlHttpWrite((s) => writeCase.run(s), { profile: 'best-effort' })).requests).toEqual(TODAY[name]);
    }
  });
});

registerWriteRequestContract({
  name: 'SparqlHttpStore common write contract', cases: SPARQL_HTTP_WRITE_CASES,
  plannedCases: SPARQL_HTTP_WRITE_CASES,
  fixture: TODAY, record: recordSparqlHttpWrite,
  expectedPlan: (write, baseline, plan) => baseline.map((request, index) =>
    index === write.dataRequest ? carrying(request, plan) : request),
});
registerHttpUpdateTextContract('SparqlHttpStore caller update text', recordSparqlHttpWrite);
