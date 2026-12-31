// SPDX-License-Identifier: Apache-2.0
import { afterEach, expect, it, vi } from 'vitest';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { RegistrationTimeCleanup } from '../src/registration-time-cleanup.js';
import { AGENT_REGISTRY_GRAPH } from '../src/profile.js';

const store = new OxigraphStore();
const first = Date.parse('2026-10-01T08:00:00.000Z');
const now = first + 60_000;
const time = (ms: number, agent = 'a') => ({
  graph: AGENT_REGISTRY_GRAPH, subject: `did:dkg:agent:${agent}/.well-known/genid/registration`,
  predicate: 'http://www.w3.org/ns/prov#atTime', object: `"${new Date(first + ms).toISOString()}"`,
});
afterEach(async () => {
  vi.restoreAllMocks();
  await store.deleteByPattern({});
});

it('shrinks an oversized registration before advancing and leaves other activity alone', async () => {
  const keep = [
    { ...time(2), subject: 'did:dkg:agent:a/.well-known/genid/revocation' },
    { ...time(3), predicate: 'urn:lastSeen' },
    { ...time(4), graph: 'urn:elsewhere' },
  ];
  await store.insert([...keep, ...Array.from({ length: 1200 }, (_, i) => time(i)), time(9, 'b'), time(1, 'b')]);
  const cleanup = new RegistrationTimeCleanup();
  expect(await cleanup.step(store, now)).toBe(1024);
  expect(await cleanup.step(store, now)).toBe(176);
  expect(await store.countQuads()).toBe(5);
  await store.delete([...keep, time(0), time(1, 'b')]);
  expect(await store.countQuads()).toBe(0);
  const query = vi.spyOn(store, 'query');
  expect(await cleanup.step(store, now)).toBe(0);
  expect(query).not.toHaveBeenCalled();
});

it('keeps the canonical survivor before a failed delete and retries safely after a restart', async () => {
  await store.insert([{ ...time(0), object: '"2026-10-01T10:00:00+02:00"' }, time(1)]);
  vi.spyOn(store, 'delete').mockRejectedValueOnce(new Error('busy'));
  const cleanup = new RegistrationTimeCleanup();
  await expect(cleanup.step(store, now)).rejects.toThrow('busy');
  expect(await store.countQuads()).toBe(3);
  const restarted = new RegistrationTimeCleanup();
  expect(await restarted.step(store, now)).toBe(2);
  expect(await restarted.step(store, now)).toBe(0);
  expect(await store.countQuads()).toBe(1);
  await store.delete([time(0)]);
  expect(await store.countQuads()).toBe(0);
});

it('passes oversized unusable pages, reduces later valid values and reaches the next subject', async () => {
  // The boundary is a tab-prefixed literal. Its escaped RDF spelling
  // sorts after a valid ISO date, its lexical value before the date.
  const malformed = Array.from({ length: 1025 }, (_, i) => ({ ...time(0), object: `"\\tbad${i}"` }));
  await store.insert([...malformed, time(2), time(1), time(3, 'b'), time(4, 'b')]);
  const spy = vi.spyOn(store, 'query').mockResolvedValueOnce({
    type: 'bindings', bindings: malformed.map(({ subject: s, object: o }) => ({ s, o })),
  });
  const cleanup = new RegistrationTimeCleanup();
  for (let i = 0; i < 8; i++) await cleanup.step(store, now);
  expect(spy.mock.calls.some(([q]) => String(q).includes('FILTER(STR(?v) >'))).toBe(true);
  expect(await store.countQuads()).toBe(2);
  await store.delete([time(1), time(3, 'b')]);
  expect(await store.countQuads()).toBe(0);
});

it('seeks past complete subjects without skipping the split one', async () => {
  await store.insert([...Array.from({ length: 1024 }, (_, i) => time(i)), time(3, 'b'), time(4, 'b')]);
  const cleanup = new RegistrationTimeCleanup();
  expect(await cleanup.step(store, now)).toBe(1023);
  expect(await cleanup.step(store, now)).toBe(1);
  expect(await store.countQuads()).toBe(2);
});
