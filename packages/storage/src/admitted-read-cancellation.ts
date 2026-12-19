import { composeAbortSignals } from './abortable-store-work-lifecycle.js';

export interface AdmittedReadDeadline {
  readonly signal: AbortSignal;
  /** How long the operation may take in all, where the deadline says: an HTTP store bounds the server's work by it. */
  readonly timeoutMs?: number;
  check(): void;
  waitFor<T>(work: Promise<T>): Promise<T>;
}
/** Share the original deadline, while each admitted read can cancel its transport. */
export async function withAdmittedReadCancellation<T>(
  deadline: AdmittedReadDeadline, signal: AbortSignal | undefined, work: (context: AdmittedReadDeadline) => Promise<T>,
): Promise<T> {
  const scope = composeAbortSignals(deadline.signal, signal === deadline.signal ? undefined : signal);
  const check = () => { deadline.check(); scope.signal!.throwIfAborted(); };
  const waitFor = async <R>(pending: Promise<R>): Promise<R> => {
    try { return await deadline.waitFor(pending); }
    finally { check(); }
  };
  try {
    check();
    const result = await work({ signal: scope.signal!, timeoutMs: deadline.timeoutMs, check, waitFor });
    check();
    return result;
  } finally { scope.dispose(); }
}
