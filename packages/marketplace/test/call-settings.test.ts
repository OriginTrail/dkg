// SPDX-License-Identifier: Apache-2.0
/**
 * The seller's settings for its call services: a saved query by its graph and
 * IRI, sold per call, with its defaults and the bounds of each setting.
 */
import { describe, expect, it } from 'vitest';
import { CALL_LIMITS, MAX_BACKEND_TIMEOUT_MS, MAX_CALL_TIMEOUT_MS, catalogQueryServiceIdOf, resolveSellerConfig, serviceIdOf } from '../src/index.js';
import { SOLD_GRAPH, definitionOf } from './fixtures/call-services.js';

const QUERY = definitionOf().queryIri;
const call = { kind: 'catalog-query' as const, contextGraphId: SOLD_GRAPH, query: QUERY, pricePerUnit: '50' };
const model = { model: 'urn:test:model:a', pricePerUnit: '1000', backend: { kind: 'llamacpp' as const, baseUrl: 'http://127.0.0.1:8080/v1', model: 'm' } };
const resolve = (seller: Record<string, unknown>) => resolveSellerConfig({ seller: { enabled: true, ...seller } } as never);

describe("the seller's call services in its settings", () => {
  it('sell a saved query by its IRI, with the defaults, alone or beside models', () => {
    expect(resolve({ calls: [call] })!.calls).toEqual([{
      kind: 'catalog-query', contextGraphId: SOLD_GRAPH, query: QUERY, serviceId: catalogQueryServiceIdOf(QUERY), pricePerUnit: 50n,
      capacity: 2, timeoutMs: CALL_LIMITS.timeoutMs, maxRows: CALL_LIMITS.maxRows, maxResultBytes: CALL_LIMITS.maxResultBytes,
    }]);
    expect(resolve({ calls: [call] })!.services).toEqual([]);
    const both = resolve({ services: [model], calls: [{ ...call, capacity: 4, timeoutMs: MAX_CALL_TIMEOUT_MS, maxRows: 10, maxResultBytes: 4096 }] })!;
    expect(both.services.map((s) => s.serviceId)).toEqual([serviceIdOf(model.model)]);
    expect(both.calls[0]).toMatchObject({ capacity: 4, timeoutMs: MAX_CALL_TIMEOUT_MS, maxRows: 10, maxResultBytes: 4096 });
  });

  it("give a call's run at most ten seconds less than a model's, for the call's checks before it", () => {
    expect(MAX_CALL_TIMEOUT_MS).toBe(100_000);
    expect(MAX_BACKEND_TIMEOUT_MS - MAX_CALL_TIMEOUT_MS).toBe(10_000);
  });

  it.each([
    [{ services: [], calls: [] }, /services or marketplace\.seller\.calls must list/],
    [{}, /must list at least one service/],
    [{ services: 'all' }, /services must be a list/],
    [{ calls: {} }, /calls must be a list/],
    [{ calls: [{ ...call, kind: 'graph-operation' }] }, /kind must be catalog-query/],
    [{ calls: [null] }, /kind must be catalog-query/],
    [{ calls: [{ ...call, contextGraphId: '' }] }, /contextGraphId/],
    [{ calls: [{ ...call, query: 'urn:dkg:profile:other:query:x' }] }, /IRI of a saved query/],
    [{ calls: [{ ...call, query: `urn:dkg:profile:${SOLD_GRAPH}:query:` }] }, /IRI of a saved query/],
    [{ calls: [call, call] }, /listed twice/],
    [{ calls: [{ ...call, pricePerUnit: '0' }] }, /wei per call, above 0/],
    [{ calls: [{ ...call, pricePerUnit: String(1n << 96n) }] }, /wei per call/],
    [{ calls: [{ ...call, capacity: 0 }] }, /capacity must be a whole number from 1/],
    [{ calls: [{ ...call, timeoutMs: MAX_CALL_TIMEOUT_MS + 1 }] }, /timeoutMs must be a whole number from 1 to 100000/],
    [{ calls: [{ ...call, maxRows: CALL_LIMITS.maxRows + 1 }] }, /maxRows/],
    [{ calls: [{ ...call, maxResultBytes: 1.5 }] }, /maxResultBytes/],
  ])('refuse %j', (seller, message) => {
    expect(() => resolve(seller)).toThrow(message);
  });
});
