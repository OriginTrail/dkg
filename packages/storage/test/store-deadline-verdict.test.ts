// SPDX-License-Identifier: Apache-2.0
import { expect, it, vi } from 'vitest';
import {
  assertManagedOxigraphSparqlResponseComplete, MANAGED_OXIGRAPH_CANCELLATION_SUFFIX,
} from '../src/adapters/sparql-response-policy.js';
import {
  didStoreOperationReachDeadline, isStoreOperationTimeoutError, StoreOperationTimeoutError, STORE_OPERATION_TIMEOUT_CODE,
} from '../src/store-operation-timeout.js';

// Translate just this diagnostic *before* the constructor can infer a legacy
// deadline from its wording. The policy must supply the typed evidence.
vi.mock('../src/store-operation-timeout.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/store-operation-timeout.js')>();
  return {
    ...actual,
    StoreOperationTimeoutError: class extends actual.StoreOperationTimeoutError {
      constructor(options: ConstructorParameters<typeof actual.StoreOperationTimeoutError>[0]) {
        super(options.backend === 'oxigraph-server' ? { ...options, message: 'cancelled' } : options);
      }
    },
  };
});

it('tags the managed evaluator cancellation even if its diagnostic is later changed', () => {
  expect.assertions(3);
  try {
    assertManagedOxigraphSparqlResponseComplete(MANAGED_OXIGRAPH_CANCELLATION_SUFFIX, 'query');
  } catch (error) {
    expect(error).toBeInstanceOf(StoreOperationTimeoutError);
    if (!isStoreOperationTimeoutError(error)) throw error;
    expect(error.deadlineExceeded).toBe(true);
    expect(didStoreOperationReachDeadline({ ...error, message: 'translated' })).toBe(true);
  }
});

it('validates structural deadline metadata and retains legacy timer evidence', () => {
  const legacy = { code: STORE_OPERATION_TIMEOUT_CODE, timeoutMs: 300 } as const;
  expect(isStoreOperationTimeoutError(legacy)).toBe(true);
  expect(didStoreOperationReachDeadline(legacy)).toBe(true);
  for (const deadlineExceeded of [true, false]) {
    const error = { ...legacy, deadlineExceeded };
    expect(isStoreOperationTimeoutError(error)).toBe(true);
    expect(didStoreOperationReachDeadline(error)).toBe(deadlineExceeded);
    expect(didStoreOperationReachDeadline({ ...error, outcome: 'not_started' })).toBe(false);
  }
  expect(isStoreOperationTimeoutError({ ...legacy, deadlineExceeded: 'false' })).toBe(false);
});

it('retains default deadline evidence when the message or prototype is lost', () => {
  const base = { backend: 'blazegraph', operation: 'query' };
  const implicit = new StoreOperationTimeoutError(base);
  const explicit = new StoreOperationTimeoutError({ ...base, message: implicit.message });
  for (const error of [implicit, explicit]) {
    expect(didStoreOperationReachDeadline(error)).toBe(true);
    expect(didStoreOperationReachDeadline({ ...error })).toBe(true);
  }
});
