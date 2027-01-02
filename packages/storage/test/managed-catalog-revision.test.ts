// SPDX-License-Identifier: Apache-2.0
import { afterEach, expect, it, vi } from 'vitest';
import { SparqlHttpStore, StorePriorityScheduler } from '../src/index.js';

// Two ordinary requests side by side need four places, whatever this machine has:
// one is kept for acknowledgements and one for health checks.
const twoAtOnce = () => new StorePriorityScheduler({ maxConcurrent: 4 });

afterEach(() => vi.unstubAllGlobals());
const response = (graph: string) => new Response(JSON.stringify({ head: { vars: ['g'] },
  results: { bindings: [{ g: { type: 'uri', value: graph } }] } }),
{ headers: { 'Content-Type': 'application/sparql-results+json' } });
const stamp = (revision: string) => ({ graphInventoryRevision: { key: 'read-graph', revision } });

it('publishes a forced managed scan to the ordinary adapter cache', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(response('urn:old')).mockResolvedValueOnce(response('urn:new'));
  vi.stubGlobal('fetch', fetch);
  const store = new SparqlHttpStore({ queryEndpoint: 'http://catalog.test/query', managedByDkg: true });
  try {
    expect(await store.listGraphs()).toEqual(['urn:old']);
    expect(await store.listGraphs(stamp('r2'))).toEqual(['urn:new']);
    expect(await store.listGraphs()).toEqual(['urn:new']);
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally { await store.close(); }
});

it.each([false, true])('fences an older managed scan after a forced refresh, older forced=%s', async forced => {
  const releases: Array<(response: Response) => void> = [];
  vi.stubGlobal('fetch', vi.fn(() => releases.length < 2
    ? new Promise<Response>(resolve => { releases.push(resolve); })
    : Promise.resolve(response('urn:unexpected-third-scan'))));
  const store = new SparqlHttpStore({ queryEndpoint: 'http://catalog.test/query', managedByDkg: true,
    scheduler: twoAtOnce() });
  const old = store.listGraphs(forced ? stamp('r1') : undefined);
  const drains: Promise<unknown>[] = [Promise.allSettled([old])];
  try {
    await vi.waitFor(() => expect(releases).toHaveLength(1));
    const fresh = store.listGraphs(stamp('r2')); drains.push(Promise.allSettled([fresh]));
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    releases[1]!(response('urn:new')); expect(await fresh).toEqual(['urn:new']);
    releases[0]!(response('urn:old')); await old;
    expect(await store.listGraphs()).toEqual(['urn:new']);
    expect(releases).toHaveLength(2);
  } finally {
    releases.forEach(resolve => resolve(response('urn:cleanup')));
    await Promise.all(drains); await store.close();
  }
});
