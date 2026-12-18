// SPDX-License-Identifier: Apache-2.0
import { MemoryLayer, createGraphKnowledgeAssetScope, knowledgeAssetLayerGraphUri } from '@origintrail-official/dkg-core';
import { readAssertionLifecycleRecord } from '../src/assertion-lifecycle-record.js';
import { afterEach, expect, it, vi } from 'vitest';
import { BlazegraphStore, blazegraphNamespaceApiUrlFromSparqlEndpoint } from '@origintrail-official/dkg-storage';
import {
  AGENT, CG, NAME, SCHEMA, ENTITY_3, cleanupPullFixtures, key, makePublisher, q, seedShared,
} from '../test/_helpers/assertion-pull.js';

afterEach(async () => {
  vi.restoreAllMocks();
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
  expect(updates).toHaveBeenCalledTimes(1);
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
  expect(updates).toHaveBeenCalledTimes(2);
  await commit(...delayed);
  expect(await lifecycle()).toMatchObject(reservation);
  expect(await read()).toEqual(payload.map(key));
});
