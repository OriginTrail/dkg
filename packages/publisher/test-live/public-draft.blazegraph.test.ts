// SPDX-License-Identifier: Apache-2.0
import { contextGraphMetaUri, MemoryLayer, createGraphKnowledgeAssetScope, knowledgeAssetLayerGraphUri } from '@origintrail-official/dkg-core';
import { readAssertionLifecycleRecord } from '../src/assertion-lifecycle-record.js';
import { afterEach, expect, it, vi } from 'vitest';
import { BlazegraphStore, blazegraphNamespaceApiUrlFromSparqlEndpoint, executeGuardedModify, renderScopedAtomicModify } from '@origintrail-official/dkg-storage';
import {
  AGENT, CG, DKG, NAME, SCHEMA, ENTITY_3, cleanupPullFixtures, key, makePublisher, q, seedShared,
} from '../test/_helpers/assertion-pull.js';

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await cleanupPullFixtures();
}, 60_000);

it('replaces a public draft and replays a lost commit reply on Blazegraph', async () => {
  const endpoint = process.env.BLAZEGRAPH_TEST_URL;
  if (!endpoint) throw new Error('BLAZEGRAPH_TEST_URL is required');
  const { publisher, store } = await makePublisher(blazegraphNamespaceApiUrlFromSparqlEndpoint(endpoint));
  expect(store).toBeInstanceOf(BlazegraphStore);
  const first = await seedShared(publisher, store);
  const read = async () => (await publisher.assertionQuery(CG, NAME, AGENT)).map(key).sort();
  const stage = (value: string) => publisher.assertionReplacePublicDraft(CG, NAME, AGENT, [q(ENTITY_3, SCHEMA, value)]);
  await stage('"second"');
  expect(await read()).toEqual([key(q(ENTITY_3, SCHEMA, '"second"'))]);
  const commit = store.update.bind(store);
  const updates = vi.spyOn(store, 'update').mockImplementationOnce(async (...args) => {
    await commit(...args);
    throw new Error('lost commit reply');
  });
  await expect(stage('"third"')).rejects.toThrow('lost commit reply');
  expect(await read()).toEqual([key(q(ENTITY_3, SCHEMA, '"third"'))]);
  await stage('"third"');
  expect(updates).toHaveBeenCalledTimes(2);
  expect(updates.mock.calls[1]![0]).toContain(DKG + 'publicDraftCommit');
  await publisher.assertionPullFrom(CG, NAME, AGENT, 'swm', { onConflict: 'replace' });
  expect(await read()).toEqual(first.publicQuads.map(key).sort());
});

it('persists the first public draft and reservation in one transaction on Blazegraph', async () => {
  const endpoint = process.env.BLAZEGRAPH_TEST_URL;
  if (!endpoint) throw new Error('BLAZEGRAPH_TEST_URL is required');
  const { publisher, store } = await makePublisher(blazegraphNamespaceApiUrlFromSparqlEndpoint(endpoint));
  const reservation = { number: 7n, reservedUal: `did:dkg:31337/${AGENT}/7` };
  const allocate = vi.fn(async () => reservation);
  const payload = [q(ENTITY_3, SCHEMA, '"first"')];
  const stage = () => publisher.assertionReplacePublicDraft(CG, NAME, AGENT, payload, undefined, allocate);
  const graph = knowledgeAssetLayerGraphUri(CG, MemoryLayer.WorkingMemory,
    createGraphKnowledgeAssetScope(reservation.reservedUal, '1'));
  const lifecycle = () => readAssertionLifecycleRecord(store, CG, AGENT, NAME, undefined, 'strict-reservation');
  const read = async () => {
    const result = await store.query(`CONSTRUCT { ?s ?p ?o } WHERE { GRAPH <${graph}> { ?s ?p ?o } }`);
    if (result.type !== 'quads') throw new Error('Expected physical WM triples');
    return result.quads.map(key);
  };
  const commit = store.update.bind(store);
  let delayed!: Parameters<typeof commit>;
  const updates = vi.spyOn(store, 'update').mockImplementationOnce(async (...args) => {
    delayed = args;
    throw new Error('rejected before commit');
  });
  await expect(publisher.assertionReplacePublicDraft(CG, NAME, AGENT, [q(ENTITY_3, SCHEMA, '"late"')], undefined, allocate))
    .rejects.toThrow('rejected before commit');
  expect((await lifecycle()).bindings).toHaveLength(0);
  expect(await read()).toEqual([]);
  expect(allocate).toHaveBeenCalledOnce();
  allocate.mockClear();
  updates.mockImplementationOnce(async (...args) => {
    await commit(...args);
    throw new Error('lost first commit reply');
  });
  await expect(stage()).rejects.toThrow('lost first commit reply');
  expect(await lifecycle()).toMatchObject(reservation);
  expect(await read()).toEqual(payload.map(key));
  await stage();
  expect(allocate).toHaveBeenCalledOnce();
  expect(updates).toHaveBeenCalledTimes(3);
  expect(updates.mock.calls[2]![0]).toContain(DKG + 'publicDraftCommit');
  await commit(...delayed);
  expect(await lifecycle()).toMatchObject(reservation);
  expect(await read()).toEqual(payload.map(key));
});

it('replays a committed replacement after an indeterminate HTTP timeout without duplicating events', async () => {
  const endpoint = process.env.BLAZEGRAPH_TEST_URL;
  if (!endpoint) throw new Error('BLAZEGRAPH_TEST_URL is required');
  vi.stubEnv('DKG_BLAZEGRAPH_OPERATION_TIMEOUT_MS', '3000');
  const { publisher, store } = await makePublisher(blazegraphNamespaceApiUrlFromSparqlEndpoint(endpoint));
  const reservation = { number: 7n, reservedUal: `did:dkg:31337/${AGENT}/7` };
  const allocate = vi.fn(async () => reservation);
  const payload = [q(ENTITY_3, SCHEMA, '"timeout"')];
  const stage = () => publisher.assertionReplacePublicDraft(CG, NAME, AGENT, payload, undefined, allocate);
  const history = async () => {
    const result = await store.query(`SELECT ?event ?type WHERE { GRAPH <${contextGraphMetaUri(CG)}> {
      VALUES ?type { <${DKG}AssertionCreated> <${DKG}AssertionWritten> }
      ?event a ?type
    } } ORDER BY ?event`);
    if (result.type !== 'bindings') throw new Error('Expected write events');
    return result.bindings;
  };
  const send = globalThis.fetch.bind(globalThis);
  let committed = 0;
  // Forward the real SPARQL POST. Delay only delivery of its successful reply
  // until the adapter's own deadline aborts the HTTP request.
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const response = await send(input, init);
    if (response.ok && typeof init?.body === 'string' && init.body.includes('publicDraftCommit')
        && new Headers(init.headers).get('content-type')?.includes('sparql-update') && ++committed === 1) {
      await response.arrayBuffer();
      const signal = init.signal;
      if (!signal) throw new Error('Missing deadline');
      await new Promise<void>(resolve => {
        if (signal.aborted) resolve();
        else signal.addEventListener('abort', () => resolve(), { once: true });
      });
      signal.throwIfAborted();
    }
    return response;
  });
  await expect(stage()).rejects.toMatchObject({ outcome: 'indeterminate' });
  expect(committed).toBe(1);
  const before = await history();
  expect(before).toHaveLength(2);
  await stage();
  // A retry commits only a fresh marker, maintaining the original event history.
  expect(committed).toBe(2);
  expect(allocate).toHaveBeenCalledOnce();
  expect(await readAssertionLifecycleRecord(store, CG, AGENT, NAME, undefined, 'strict-reservation')).toMatchObject(reservation);
  expect((await publisher.assertionQuery(CG, NAME, AGENT)).map(key)).toEqual(payload.map(key));
  expect(await history()).toEqual(before);
}, 60_000);

it('keeps the large archive comparison inside the guarded Blazegraph update', async () => {
  const endpoint = process.env.BLAZEGRAPH_TEST_URL;
  if (!endpoint) throw new Error('BLAZEGRAPH_TEST_URL is required');
  const { store } = await makePublisher(blazegraphNamespaceApiUrlFromSparqlEndpoint(endpoint));
  const graph = 'urn:archive:source';
  const prior = Array.from({ length: 8 }, (_, i) => q(ENTITY_3, 'urn:field:' + i,
    JSON.stringify('x'.repeat(18_000) + i) + '@en', graph));
  await store.insert(prior);
  const target = 'urn:archive:seal';
  const plan = renderScopedAtomicModify([{ graph: target }], [[q('urn:seal', 'urn:state', '"done"', target)]],
    [{ kind: 'graph', graph, quads: prior }])!;
  const ask = 'ASK { GRAPH <urn:archive:seal> { <urn:seal> <urn:state> "done" } }';
  const changed = { ...prior[0]!, object: prior[0]!.object.replace(/@en$/, '@de') };
  await store.delete([prior[0]!]);
  await store.insert([changed]);
  expect(await executeGuardedModify(store, plan, ask)).toEqual({ kind: 'conflict' });
  await store.delete([changed]);
  await store.insert([prior[0]!]);
  expect(await executeGuardedModify(store, plan, ask)).toEqual({ kind: 'committed' });
}, 60_000);
