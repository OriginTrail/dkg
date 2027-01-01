// SPDX-License-Identifier: Apache-2.0
import { afterEach, expect, it, vi } from 'vitest';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { DKGAgent } from '../src/index.js';
import { storeAgentProfileQuads } from '../src/agent-profile-updates.js';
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

it.each([false, true])('retains the survivor and retries failed deletion (restart %s)', async restart => {
  await store.insert([{ ...time(0), object: '"2026-10-01T10:00:00+02:00"' }, time(1)]);
  vi.spyOn(store, 'delete').mockRejectedValueOnce(new Error('busy'));
  const cleanup = new RegistrationTimeCleanup();
  await expect(cleanup.step(store, now)).rejects.toThrow('busy');
  expect(await store.countQuads()).toBe(3);
  const restarted = restart ? new RegistrationTimeCleanup() : cleanup;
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

it('replaces a survivor with an earlier time from the next split page', async () => {
  const page = (start: number) => Array.from({ length: 1025 }, (_, i) => time(start + i));
  const later = page(1025), earlier = page(0);
  await store.insert([...later, ...earlier]);
  const bindings = (rows: typeof later) => rows.map(({ subject: s, object: o }) => ({ s, o }));
  vi.spyOn(store, 'query')
    .mockResolvedValueOnce({ type: 'bindings', bindings: bindings(later) })
    .mockResolvedValueOnce({ type: 'bindings', bindings: bindings(earlier) });
  const cleanup = new RegistrationTimeCleanup();
  await cleanup.step(store, now);
  await cleanup.step(store, now);
  await cleanup.step(store, now);
  expect(await store.countQuads()).toBe(1);
  await store.delete([time(0)]);
  expect(await store.countQuads()).toBe(0);
});

it('carries a stored survivor through a split page containing only unusable times', async () => {
  const valid = [time(0), ...Array.from({ length: 1024 }, (_, i) => time(i + 1))];
  const invalid = Array.from({ length: 1025 }, (_, i) => ({ ...time(0), object: `"bad${i}"` }));
  await store.insert([...valid, ...invalid]);
  const bindings = (rows: typeof valid) => rows.map(({ subject: s, object: o }) => ({ s, o }));
  vi.spyOn(store, 'query')
    .mockResolvedValueOnce({ type: 'bindings', bindings: bindings(valid) })
    .mockResolvedValueOnce({ type: 'bindings', bindings: bindings(invalid) });
  const cleanup = new RegistrationTimeCleanup();
  expect(await cleanup.step(store, now)).toBe(1024);
  expect(await cleanup.step(store, now)).toBe(1025);
  expect(await store.countQuads()).toBe(1);
  await store.delete([time(0)]);
  expect(await store.countQuads()).toBe(0);
});

it('finishes after an oversized group without a usable time and keeps all its rows', async () => {
  const malformed = Array.from({ length: 1025 }, (_, i) => ({ ...time(0), object: `"bad${i}"` }));
  await store.insert([...malformed, time(1, 'b'), time(2, 'b')]);
  const cleanup = new RegistrationTimeCleanup();
  // Scan the split subject, seek two lexical pages, then process B.
  for (let step = 0; step < 3; step++) expect(await cleanup.step(store, now)).toBe(0);
  expect(await cleanup.step(store, now)).toBe(1);
  const query = vi.spyOn(store, 'query');
  expect(await cleanup.step(store, now)).toBe(0);
  expect(query).not.toHaveBeenCalled();
  expect(await store.countQuads()).toBe(1026);
  await store.delete([...malformed, time(1, 'b')]);
  expect(await store.countQuads()).toBe(0);
});

it('holds incoming profile reads until cleanup finishes writing the stored time', async () => {
  await store.insert([time(1), time(2)]);
  const query = vi.spyOn(store, 'query');
  const remove = store.delete.bind(store);
  let release!: () => void;
  const paused = new Promise<void>(resolve => { release = resolve; });
  const write = vi.spyOn(store, 'delete').mockImplementationOnce(async (...args) => {
    await paused;
    return remove(...args);
  });
  const cleanup = new RegistrationTimeCleanup().step(store, now);
  await vi.waitFor(() => expect(write).toHaveBeenCalledOnce());
  const update = storeAgentProfileQuads(store, [time(0)], async rows => {
    await store.insert(rows);
    return rows;
  }, { nowMs: now });
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(query).toHaveBeenCalledTimes(1);
  } finally {
    release();
    await Promise.all([cleanup, update]);
  }
  expect(query.mock.calls.some(([, options]) => options?.source === 'agent.agentProfile.readRegistrationTimes')).toBe(true);
  expect(await store.countQuads()).toBe(1);
  await store.delete([time(0)]);
  expect(await store.countQuads()).toBe(0);
});

it('retries a failed offline registration cleanup on the next profile heartbeat', async () => {
  const db = new OxigraphStore();
  const period = 239_913;
  const agent = await DKGAgent.create({
    name: 'registration-retry', listenPort: 0, listenHost: '127.0.0.1', bootstrapPeers: [],
    store: db, chainAdapter: new MockChainAdapter(), agentProfileHeartbeatMs: period,
    syncOnConnectEnabled: false, durableSyncEnabled: false, vmReconcilerEnabled: false,
  });
  const intervals = vi.spyOn(globalThis, 'setInterval');
  try {
    await agent.start();
    const tick = intervals.mock.calls.find(([, ms]) => ms === period)?.[0];
    if (typeof tick !== 'function') throw new Error('No profile heartbeat scheduled');
    intervals.mockRestore();
    const past = Date.now() - first - 60_000;
    const rows = [time(past, 'offline'), time(past + 1, 'offline')];
    // An earlier full page separates the successful retry from the offline subject.
    const earlier = Array.from({ length: 1024 }, (_, index) => time(past, `early-${index}`));
    await db.insert([...earlier, ...rows]);
    const read = db.query.bind(db);
    let attempts = 0;
    vi.spyOn(db, 'query').mockImplementation(async (query, options) => {
      if (options?.source === 'agent.agentProfile.cleanupRegistrationTimes' && ++attempts === 1) {
        throw new Error('busy');
      }
      return read(query, options);
    });
    const times = async () => {
      const result = await read(`SELECT ?o WHERE { GRAPH <${rows[0]!.graph}> {
        <${rows[0]!.subject}> <${rows[0]!.predicate}> ?o } }`);
      return result.type === 'bindings' ? result.bindings.map(row => row.o).sort() : [];
    };
    tick();
    await vi.waitFor(() => expect(attempts).toBe(1));
    expect(await times()).toEqual(rows.map(row => row.object));
    await tick();
    await vi.waitFor(() => expect(attempts).toBe(2));
    expect(await times()).toEqual(rows.map(row => row.object));
    await tick();
    await vi.waitFor(async () => expect(await times()).toEqual([rows[0]!.object]));
    expect(attempts).toBe(3);
  } finally {
    intervals.mockRestore();
    await agent.stop();
  }
});
