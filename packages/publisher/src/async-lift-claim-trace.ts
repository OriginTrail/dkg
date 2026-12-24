import { Logger, createOperationContext } from '@origintrail-official/dkg-core';
import { withClaimDomainLock, type AdmissionWait, type ClaimLockKind, type ClaimLockQueue } from './async-lift-claim-lock.js';

import { emitTrace, type TraceClockSnapshot, type TraceFields, type TraceSink } from './async-lift-trace-emitter.js';

export type { ClaimLockKind } from './async-lift-claim-lock.js';
export interface ClaimTraceSources extends TraceSink {
  clock(): number;
  wallClock(): number;
  monotonicNs?(): bigint;
}
const logger = new Logger('AsyncLiftPublisher');
const sources: ClaimTraceSources = {
  enabled: () => process.env.DKG_ASYNC_PUBLISH_TRACE === '1',
  clock: () => performance.now(),
  monotonicNs: () => process.hrtime.bigint(),
  wallClock: () => Date.now(),
  write: (line) => logger.info(createOperationContext('publish', 'claim-trace'), line),
};
let nextOperationId = 0;

/** Opt-in diagnostics only: no store reads, retained job state, or business clock changes. */
export class ClaimTrace {
  constructor(private readonly source: ClaimTraceSources = sources) {}

  emit(event: string, fields: TraceFields = {}, walletId?: string, claimToken?: string): number | undefined {
    const source = this.source;
    return emitTrace(source, 'async_publish_claim_trace ', event, (): TraceClockSnapshot => {
      const monotonicMs = source.clock();
      const wallTimeMs = source.wallClock();
      const hrtimeNs = source.monotonicNs?.().toString();
      return { monotonicMs, wallTimeMs, hrtimeNs };
    }, (monotonicMs) => ({
      ...fields,
      ...(typeof fields.acquiredAtMs === 'number' ? { holdMs: monotonicMs - fields.acquiredAtMs } : {}),
    }), walletId, claimToken);
  }
}
export const claimTrace = new ClaimTrace();
export interface ClaimLockTrace {
  emit(event: string, fields?: TraceFields, claimToken?: string): void;
}

/** Observe canonical claim-domain scheduling and release with monotonic boundary observations. */
export async function withObservedClaimLock<T>(
  queues: Map<string, ClaimLockQueue>,
  key: string,
  fn: (trace: ClaimLockTrace) => Promise<T>,
  kind: ClaimLockKind,
  walletId?: string,
  observer: ClaimTrace = claimTrace,
  claimWait?: AdmissionWait,
): Promise<T> {
  const operationId = ++nextOperationId;
  const fields = { operationId, kind };
  const trace: ClaimLockTrace = {
    emit: (event, detail = {}, claimToken) => { observer.emit(event, { ...fields, ...detail }, walletId, claimToken); },
  };
  let waitingAt: number | undefined;
  let acquiredAt: number | undefined;
  let result = 'error';
  return await withClaimDomainLock(queues, key, kind, async () => {
    const value = await fn(trace);
    result = 'success';
    return value;
  }, {
    queued: () => { waitingAt = observer.emit('claim_lock_wait', fields, walletId); },
    withdrawn: () => { observer.emit('claim_lock_withdrawn', fields, walletId); },
    acquired: () => { acquiredAt = observer.emit('claim_lock_acquired', fields, walletId); },
    released: () => {
      observer.emit('claim_lock_released', {
        ...fields, result,
        waitMs: waitingAt === undefined || acquiredAt === undefined ? undefined : acquiredAt - waitingAt,
        acquiredAtMs: acquiredAt,
      }, walletId);
    },
  }, claimWait);
}

export async function traceProcessNext<T extends { readonly jobId: string }>(
  walletId: string,
  operation: () => Promise<T | null>,
): Promise<T | null> {
  const operationId = ++nextOperationId;
  claimTrace.emit('process_next_start', { operationId }, walletId);
  try {
    const job = await operation();
    claimTrace.emit('process_next_end', {
      operationId, result: job === null ? 'idle' : 'processed', jobId: job?.jobId,
    }, walletId);
    return job;
  } catch (error) {
    claimTrace.emit('process_next_end', { operationId, result: 'error' }, walletId);
    throw error;
  }
}
