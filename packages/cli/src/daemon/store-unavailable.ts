import { readStoreInternalLimit, type StoreInternalLimitFields, STORE_OPERATION_TIMEOUT_CODE, isStoreSchedulerBusyError, isStoreOperationTimeoutError } from '@origintrail-official/dkg-storage';
import { storeInternalLimitResponseBody } from './store-internal-limit.js';

/**
 * Map transient triple-store pressure to one retryable HTTP contract across
 * query and lifecycle routes. Scheduler shedding is known not to have started;
 * a dispatched write timeout is indeterminate and clients must retry the same
 * idempotency key / Knowledge Asset name rather than minting a new asset.
 */
export type StoreUnavailableOutcome = 'not_started' | 'indeterminate';

export interface StoreUnavailableClassification {
  outcome: StoreUnavailableOutcome;
  diagnostic?: StoreInternalLimitFields;
  body: Record<string, unknown>;
}

/**
 * Pure store-failure classification. Partial-success routes can extend the
 * body before rendering; only rendering records a diagnostic.
 */
export function classifyStoreUnavailable(
  err: unknown,
): StoreUnavailableClassification | null {
  if (isStoreSchedulerBusyError(err)) {
    return {
      outcome: 'not_started',
      body: {
        error: err.message ?? 'Store scheduler is temporarily busy; retry the request',
        code: err.code,
        reason: err.reason,
        priority: err.priority,
        retryable: true,
        outcome: 'not_started',
      },
    };
  }

  const diagnostic = readStoreInternalLimit(err);
  if (diagnostic) return { outcome: 'indeterminate', body: storeInternalLimitResponseBody(diagnostic), diagnostic };
  if (!isStoreOperationTimeoutError(err)) return null;
  const outcome = err.outcome ?? 'indeterminate';
  return {
    outcome,
    body: {
      error: typeof err.message === 'string'
        ? err.message
        : 'Triple-store operation exceeded its deadline',
      code: STORE_OPERATION_TIMEOUT_CODE,
      retryable: true,
      outcome,
      ...(typeof err.backend === 'string' ? { backend: err.backend } : {}),
      ...(typeof err.operation === 'string' ? { operation: err.operation } : {}),
      ...(typeof err.timeoutMs === 'number' ? { timeoutMs: err.timeoutMs } : {}),
    },
  };
}
