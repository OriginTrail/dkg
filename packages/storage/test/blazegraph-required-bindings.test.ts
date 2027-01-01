// SPDX-License-Identifier: Apache-2.0
import { afterEach, expect, it, vi } from 'vitest';
import { BlazegraphStore } from '../src/adapters/blazegraph.js';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); });
const query = 'SELECT ?predicate ?object WHERE { GRAPH <urn:g> { <urn:asset> ?predicate ?object } }';
function fixture(...responses: (boolean | boolean[])[]) {
  let calls = 0;
  const send = vi.fn(async () => {
    const response = responses.shift();
    const rows = Array.isArray(response) ? response : [response];
    const call = ++calls;
    return Response.json({
      head: { vars: ['predicate', 'object'] },
      results: { bindings: rows.map((complete, i) => ({
        predicate: { type: 'uri', value: `urn:p${call}${i ? '-' + i : ''}` },
        ...(complete ? { object: { type: 'literal', value: 'value' } } : {}),
      })) },
    });
  });
  vi.stubGlobal('fetch', send);
  return { send, store: new BlazegraphStore('http://blazegraph.invalid/sparql') };
}

it('replaces an incomplete buffered answer and emits only one warning', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { send, store } = fixture(false, false, true);
  expect(await store.query(query)).toMatchObject({ bindings: [{ predicate: 'urn:p3', object: '"value"' }] });
  expect(send).toHaveBeenCalledTimes(3);
  expect(warn).toHaveBeenCalledTimes(1);
});

it('enforces the original byte limit on the replacement response', async () => {
  const { send, store } = fixture(false, Array(20).fill(true));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    await expect(store.query(query, { maxResponseBytes: 256 })).rejects.toThrow(/exceeds byte limit/);
    expect(send).toHaveBeenCalledTimes(2);
  } finally { await store.close(); }
});

it('replaces the entire result when a later row is incomplete', async () => {
  const { send, store } = fixture([true, false], [true, true], false);
  expect(await store.query(query)).toMatchObject({ bindings: [
    { predicate: 'urn:p2', object: '"value"' }, { predicate: 'urn:p2-1', object: '"value"' },
  ] });
  expect(send).toHaveBeenCalledTimes(2);
});

it('returns the last partial row after the bounded retries', async () => {
  const { send, store } = fixture(false, false, false);
  expect(await store.query(query)).toMatchObject({ bindings: [{ predicate: 'urn:p3' }] });
  expect(send).toHaveBeenCalledTimes(3);
});

it.each(['OPTIONAL { ?s ?predicate ?object }', '{ ?s ?predicate ?o } UNION { ?s ?p ?object }',
  'VALUES ?object { UNDEF }', 'BIND(1/0 AS ?object)', '<urn:s> ?predicate <urn:o>'])(
  'does not retry when a projection can be unbound in %s', async pattern => {
    const { send, store } = fixture(false);
    await store.query(`SELECT ?predicate ?object WHERE { ${pattern} }`);
    expect(send).toHaveBeenCalledOnce();
  });

it('accepts a complete row in one request', async () => {
  const { send, store } = fixture(true);
  await store.query(query);
  expect(send).toHaveBeenCalledOnce();
});

it('does not take inherited properties for bindings', async () => {
  const send = vi.fn(async () => Response.json({ head: { vars: ['constructor'] }, results: { bindings: [{}] } }));
  vi.stubGlobal('fetch', send);
  await new BlazegraphStore('http://blazegraph.invalid/sparql').query('SELECT ?constructor WHERE { <urn:s> <urn:p> ?constructor }');
  expect(send).toHaveBeenCalledTimes(3);
});

it('expires a pending retry at the original deadline', async () => {
  vi.useFakeTimers();
  const send = vi.fn().mockImplementationOnce(async () => {
    await new Promise(resolve => setTimeout(resolve, 60));
    return Response.json({ head: { vars: ['object'] }, results: { bindings: [{}] } });
  }).mockImplementation(async () => {
    await new Promise(resolve => setTimeout(resolve, 60));
    return Response.json({ head: { vars: ['object'] }, results: { bindings: [] } });
  });
  vi.stubGlobal('fetch', send);
  const store = new BlazegraphStore('http://blazegraph.invalid/sparql', { timeout: 100 });
  const result = store.query(query).catch(error => error);
  await vi.advanceTimersByTimeAsync(165);
  expect(send).toHaveBeenCalledTimes(2);
  expect(await result).toMatchObject({ code: 'STORE_OPERATION_TIMEOUT' });
});
