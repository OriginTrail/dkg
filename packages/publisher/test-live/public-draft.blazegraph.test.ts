// SPDX-License-Identifier: Apache-2.0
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
  const updates = vi.spyOn(store, 'update');
  const payload = [q(ENTITY_3, SCHEMA, '"first"')];
  await publisher.assertionReplacePublicDraft(CG, NAME, AGENT, payload, undefined, allocate);
  expect(allocate).toHaveBeenCalledOnce();
  expect(updates).toHaveBeenCalledOnce();
  expect((await publisher.assertionQuery(CG, NAME, AGENT)).map(key)).toEqual(payload.map(key));
  expect(await readAssertionLifecycleRecord(store, CG, AGENT, NAME, undefined, 'strict-reservation'))
    .toMatchObject(reservation);
});
