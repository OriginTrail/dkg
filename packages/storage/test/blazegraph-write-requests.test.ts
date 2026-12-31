import { G, P, S } from './helpers/write-request-recording.js';
import { PLAN, planned, carrying, registerWriteRequestContract, registerHttpUpdateTextContract } from './helpers/write-request-contract.js';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { BlazegraphStore } from '../src/adapters/blazegraph.js';
import {
  missingReadGraphMethods,
  readGraphCapabilitiesOf,
} from '../src/read-graph/adapter-contract.js';
import {
  BLAZEGRAPH_WRITE_CASES,
  recordBlazegraphWrite,
} from './helpers/blazegraph-write-requests.js';

/**
 * The requests BlazegraphStore sends for each write method, recorded on the
 * base of this change with `recordBlazegraphWrite`. A write that carries no
 * read-graph operations must keep sending exactly these requests.
 */
const TODAY: Readonly<Record<string, readonly string[]>> = JSON.parse(
  readFileSync(new URL('./fixtures/blazegraph-write-requests.json', import.meta.url), 'utf8'),
);

describe('BlazegraphStore write requests with read-graph operations', () => {
  const plannedCases = BLAZEGRAPH_WRITE_CASES;

  it('an empty insert sends nothing even with a plan', async () => {
    const { requests, error } = await recordBlazegraphWrite(store => store.insert([], planned(PLAN)));
    expect(error).toBeUndefined();
    expect(requests).toEqual([]);
  });

  it('replaceGraph sends its cleanup after a failed update without the operations', async () => {
    const replaceGraph = BLAZEGRAPH_WRITE_CASES.find((c) => c.name === 'replaceGraph')!;
    const { requests, error } = await recordBlazegraphWrite(
      (store) => replaceGraph.run(store, planned(PLAN)),
      (request) => request.body.includes('MOVE GRAPH'),
    );
    expect(String(error)).toMatch(/Blazegraph update failed \(500\)/);
    expect(requests).toEqual([
      carrying(TODAY.replaceGraph![0]!),
      'application/sparql-update\nDROP SILENT GRAPH <urn:dkg:internal:atomic-graph-replace:{uuid-1}>',
    ]);
  });

  it('declares every write it sends with operations, and that the engine runs one update at a time', () => {
    const store = new BlazegraphStore('http://blazegraph.invalid/sparql');
    expect(missingReadGraphMethods(store, readGraphCapabilitiesOf(store))).toEqual([]);
    expect([...store.readGraphCapabilities.methods].sort()).toEqual(plannedCases
      .map((c) => c.name.split(' ')[0]!).filter((name, i, all) => all.indexOf(name) === i).sort());
    expect(store.readGraphCapabilities.serialUpdates).toBe(true);
    // A build copies a large member graph from one streamed read: Blazegraph keeps no position in a graph that holds.
    expect(store.readGraphCapabilities.memberPages).toBe('stream');
    // Read-graph batches aim at one second: a batch of one member graph takes Blazegraph over a quarter of 200 ms.
    expect(store.readGraphCapabilities.batchTargetMs).toBe(1_000);
  });
});

/** A planned insert goes through the maintained update path: one INSERT DATA instead of its N-Quads request. */
const PLANNED_INSERT = `application/sparql-update\nINSERT DATA {\n  GRAPH <${G}> {\n    <${S}> <${P}> "one" .\n    <${S}> <${P}> "two" .\n  }\n}`;

registerWriteRequestContract({
  name: 'BlazegraphStore common write contract', cases: BLAZEGRAPH_WRITE_CASES,
  plannedCases: BLAZEGRAPH_WRITE_CASES,
  fixture: TODAY, record: recordBlazegraphWrite,
  expectedPlan: (write, baseline, plan) => (write.name === 'insert' ? [PLANNED_INSERT] : baseline).map((request, index) =>
    index === write.dataRequest ? carrying(request, plan) : request),
});
registerHttpUpdateTextContract('BlazegraphStore caller update text', recordBlazegraphWrite);
