import { setTimeout as delay } from 'node:timers/promises';
import { isStoreSchedulerBusyError } from '@origintrail-official/dkg-storage';
export type ExactExportReadPriority = 'normal' | 'background';

export const EXACT_EXPORT_METADATA_OPERATION = 'sync.responder.exactAssetExport.metadata';
export const EXACT_EXPORT_PAYLOAD_OPERATION = 'sync.responder.exactAssetExport.payload';

/** Waits. When the signal ends it early, it throws the signal's own reason. */
export async function pause(ms: number, signal?: AbortSignal): Promise<void> {
  try { await delay(ms, undefined, { signal }); }
  catch (error) { signal?.throwIfAborted(); throw error; }
}

/** Retry only the named read that the scheduler proves never started.
 * Queue limits, priority and the caller's existing session deadline stay intact.
 * At most two re-admissions avoid resetting a warm stream on transient pressure;
 * persistent overload still propagates the final typed admission error.
 */
async function retryExactReadAdmission<T>(
  operation: string, read: () => Promise<T>, signal?: AbortSignal, onRetry?: (waitMs: number) => void,
  priority: ExactExportReadPriority = 'background',
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted();
    try { return await read(); }
    catch (error) {
      signal?.throwIfAborted();
      if (attempt >= 2 || !isStoreSchedulerBusyError(error)
        || error.priority !== priority || error.operation !== operation) throw error;
      const started = performance.now();
      await pause(250 * (attempt + 1), signal);
      signal?.throwIfAborted();
      onRetry?.(performance.now() - started);
    }
  }
}

export function retryExactMetadataAdmission<T>(
  read: () => Promise<T>, signal?: AbortSignal, onRetry?: (waitMs: number) => void,
  priority: ExactExportReadPriority = 'background',
): Promise<T> {
  return retryExactReadAdmission(EXACT_EXPORT_METADATA_OPERATION, read, signal, onRetry, priority);
}

export function retryExactPayloadAdmission<T>(
  read: () => Promise<T>, signal?: AbortSignal, onRetry?: (waitMs: number) => void,
  priority: ExactExportReadPriority = 'background',
): Promise<T> {
  return retryExactReadAdmission(EXACT_EXPORT_PAYLOAD_OPERATION, read, signal, onRetry, priority);
}
