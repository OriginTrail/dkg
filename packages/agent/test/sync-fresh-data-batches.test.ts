// SPDX-License-Identifier: Apache-2.0
import { expect, it, vi } from 'vitest';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { registerTestSyncHandler, DKG_NS, linesFromNquads } from './_helpers/sync-responder.js';

function share(id: number, size: number): Quad[] {
  const suffix = `0x00000000000000000000000000000000000000ab/${id}`;
  const ual = `did:dkg:hardhat:31337/${suffix}`;
  const op = `urn:dkg:share:batch:s${id}`;
  const head = `${ual}#dkg-swm-head`;
  const bucket = 'did:dkg:context-graph:batch/_shared_memory';
  const graph = `${bucket}/${suffix}`;
  const meta: Quad[] = [];
  const add = (subject: string, predicate: string, object: string) =>
    meta.push({ graph: bucket + '_meta', subject, predicate, object });
  for (const subject of [op, head]) {
    add(subject, DKG_NS + 'contentScopeVersion', '"2"');
    add(subject, DKG_NS + 'kaUal', ual);
    add(subject, DKG_NS + 'assertionVersion', '"1"');
    add(subject, DKG_NS + 'shareOperationId', `"s${id}"`);
  }
  add(op, 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type', DKG_NS + 'WorkspaceOperation');
  add(op, DKG_NS + 'contextGraphId', '"batch"');
  add(op, DKG_NS + 'publishedAt', `"${new Date().toISOString()}"^^<http://www.w3.org/2001/XMLSchema#dateTime>`);
  add(head, DKG_NS + 'assertionGraph', graph);
  return meta.concat(Array.from({ length: size }, (_, row) => ({
    subject: `urn:s:${id}:${row}`, predicate: 'urn:p', object: '"value"', graph,
  })));
}

it('counts many shares together and reads one large share without sorted 500-row windows', async () => {
  const store = new OxigraphStore();
  try {
    await store.insert([...Array.from({ length: 36 }, (_, i) => share(i + 1, 2)).flat(), ...share(37, 1200)]);
    const query = vi.spyOn(store, 'query');
    const handler = registerTestSyncHandler(store, { sharedMemoryTtlMs: 60_000, syncPageSize: 500 });
    const rows: string[] = [];
    for (let offset = 0; offset < 1272; offset += 500) {
      rows.push(...linesFromNquads(await handler.invoke({
        contextGraphId: 'batch', phase: 'data', includeSharedMemory: true, syncSessionId: 'batches', offset, limit: 500,
      })));
    }
    expect(rows).toHaveLength(1272);
    expect(new Set(rows).size).toBe(1272);
    const counts = query.mock.calls.filter(([, o]) => o?.source === 'sync.responder.countFreshSwmGraphRows');
    expect(counts).toHaveLength(1);
    expect(counts[0]![0]).toContain('GROUP BY ?g');
    expect(query.mock.calls.some(([, o]) => o?.source === 'sync.responder.readFreshSwmDataRowsPage')).toBe(false);
    const reads = query.mock.calls.filter(([, o]) => o?.source?.startsWith('sync.responder.readExactGraphSnapshot'));
    expect(reads.length).toBeGreaterThan(0);
    expect(reads.length).toBeLessThan(8);
  } finally { await store.close(); }
});
