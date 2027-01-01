// SPDX-License-Identifier: Apache-2.0
import { afterEach, expect, it, vi } from 'vitest';
import { BlazegraphStore } from '../src/adapters/blazegraph.js';

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
const query = 'SELECT ?predicate ?object WHERE { GRAPH <urn:g> { <urn:asset> ?predicate ?object } }';
function fixture(...complete: boolean[]) {
  const send = vi.fn(async () => Response.json({
    head: { vars: ['predicate', 'object'] },
    results: { bindings: [{ predicate: { type: 'uri', value: 'urn:p' },
      ...(complete.shift() ? { object: { type: 'literal', value: 'value' } } : {}) }] },
  }));
  vi.stubGlobal('fetch', send);
  return { send, store: new BlazegraphStore('http://blazegraph.invalid/sparql') };
}

it('replaces an incomplete buffered answer and emits only one warning', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const { send, store } = fixture(false, false, true);
  expect(await store.query(query)).toMatchObject({ bindings: [{ predicate: 'urn:p', object: '"value"' }] });
  expect(send).toHaveBeenCalledTimes(3);
  expect(warn).toHaveBeenCalledTimes(1);
});

it('returns the last partial row after the bounded retries', async () => {
  const { send, store } = fixture(false, false, false);
  expect(await store.query(query)).toMatchObject({ bindings: [{ predicate: 'urn:p' }] });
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
