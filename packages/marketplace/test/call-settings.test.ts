// SPDX-License-Identifier: Apache-2.0
/**
 * The seller's settings for its call services: a saved query by its graph and
 * IRI, or an approved operation by its graph and IRI and the node's identity it
 * runs as, sold per call, with their defaults and the bounds of each setting.
 */
import { ethers } from 'ethers';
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
    [{ calls: [{ ...call, kind: 'program' }] }, /kind must be catalog-query or graph-operation/],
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

describe("the seller's operations in its settings", () => {
  const SELF = '0x000000000000000000000000000000000000abcd';
  const operation = { kind: 'graph-operation' as const, contextGraphId: SOLD_GRAPH, operationIri: 'urn:example:operation:hottest', invokeAs: SELF, pricePerUnit: '70' };

  it('sell an approved operation by its graph and IRI, as the identity named, its id read with its approval', () => {
    // A call of it has 40 s by default: a program approved with the Graph Computer's default limit, 30 s, and the margin.
    expect(CALL_LIMITS.operationTimeoutMs).toBe(30_000 + CALL_LIMITS.operationTimeMarginMs);
    expect(resolve({ calls: [operation] })!.calls).toEqual([{
      kind: 'graph-operation', contextGraphId: SOLD_GRAPH, operationIri: operation.operationIri, invokeAs: ethers.getAddress(SELF), pricePerUnit: 70n,
      capacity: 2, timeoutMs: CALL_LIMITS.operationTimeoutMs, maxRows: CALL_LIMITS.maxRows, maxResultBytes: CALL_LIMITS.maxResultBytes,
    }]);
    // At most a call service's time, as for a saved query: the longest an operation's definition may state with its margin.
    expect(CALL_LIMITS.maxTimeoutMs).toBe(MAX_CALL_TIMEOUT_MS);
    const both = resolve({ calls: [call, { ...operation, capacity: 3, timeoutMs: MAX_CALL_TIMEOUT_MS, maxResultBytes: 2048 }] })!;
    expect(both.calls.map((c) => c.kind)).toEqual(['catalog-query', 'graph-operation']);
    expect(both.calls[1]).toMatchObject({ capacity: 3, timeoutMs: MAX_CALL_TIMEOUT_MS, maxResultBytes: 2048 });
    // One operation IRI in two graphs is two operations.
    expect(resolve({ calls: [operation, { ...operation, contextGraphId: 'cg-other' }] })!.calls).toHaveLength(2);
  });

  it.each([
    [{ ...operation, contextGraphId: '' }, /contextGraphId/],
    [{ ...operation, operationIri: 'not an iri' }, /operationIri must be the operation's IRI/],
    [{ ...operation, operationIri: undefined }, /operationIri/],
    [{ ...operation, invokeAs: 'node' }, /invokeAs must be the address/],
    [{ ...operation, maxRows: 10 }, /maxRows is a saved query's/],
    [{ ...operation, pricePerUnit: '0' }, /wei per call, above 0/],
    [{ ...operation, timeoutMs: MAX_CALL_TIMEOUT_MS + 1 }, /timeoutMs must be a whole number from 1 to 100000/],
    [{ ...operation, maxResultBytes: CALL_LIMITS.maxResultBytes + 1 }, /maxResultBytes/],
  ])('refuse %j', (c, message) => {
    expect(() => resolve({ calls: [c] })).toThrow(message);
  });

  it('refuse one operation listed twice', () => {
    expect(() => resolve({ calls: [operation, { ...operation, invokeAs: `0x${'12'.repeat(20)}` }] })).toThrow(/listed twice/);
  });
});
