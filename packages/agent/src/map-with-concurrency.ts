// Bounded-concurrency ordered map shared by agent subsystems. Keeping this
// neutral avoids coupling p2p retry scheduling to the sync directory.

/**
 * Like `Promise.all(items.map(fn))` but with at most `limit` callbacks in
 * flight. Results preserve input order. A rejecting callback rejects the call.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  if (!Number.isInteger(limit) || limit <= 0 || limit >= items.length) {
    return Promise.all(items.map((item, i) => fn(item, i)));
  }

  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = nextIndex++;
      if (i >= items.length) return;
      results[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: limit }, () => worker()));
  return results;
}

/**
 * {@link mapWithConcurrency} for callbacks whose work must not outlive the
 * call. The first rejection stops further callbacks from starting, the ones
 * already running are awaited, and only then does the call reject with that
 * first error. Results preserve input order.
 */
export async function mapWithConcurrencyDrained<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const workerCount = !Number.isInteger(limit) || limit <= 0
    ? items.length : Math.min(limit, items.length);
  return mapWithConcurrencyAbortAndDrain(items, workerCount, (item, index) => fn(item, index));
}

/**
 * Bounded concurrent `every`. The first false result or rejection settles the
 * predicate immediately, aborts active siblings and prevents queued callbacks
 * from starting. Work already in flight is observed so a non-cooperative
 * callback cannot create an unhandled rejection.
 */
export async function everyWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number, signal: AbortSignal) => Promise<boolean>,
  externalSignal?: AbortSignal,
): Promise<boolean> {
  externalSignal?.throwIfAborted();
  if (items.length === 0) return true;
  const workerCount = !Number.isInteger(limit) || limit <= 0 || limit >= items.length
    ? items.length
    : limit;
  const stop = new AbortController();
  const signal = externalSignal === undefined
    ? stop.signal
    : AbortSignal.any([externalSignal, stop.signal]);
  let nextIndex = 0;
  let settled = false;

  return new Promise<boolean>((resolve, reject) => {
    let remainingWorkers = workerCount;
    let onExternalAbort: (() => void) | undefined;
    const cleanup = () => {
      if (onExternalAbort !== undefined) {
        externalSignal!.removeEventListener('abort', onExternalAbort);
      }
    };
    const settleFalse = () => {
      if (settled) return;
      settled = true;
      stop.abort(new Error('Bounded every predicate returned false'));
      cleanup();
      resolve(false);
    };
    const settleError = (error: unknown) => {
      if (settled) return;
      settled = true;
      stop.abort(error);
      cleanup();
      reject(error);
    };
    if (externalSignal !== undefined) {
      onExternalAbort = () => settleError(
        externalSignal.reason ?? Object.assign(new Error('Bounded every aborted'), { name: 'AbortError' }),
      );
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      if (externalSignal.aborted) onExternalAbort();
    }
    const settleWorker = () => {
      remainingWorkers -= 1;
      if (remainingWorkers === 0 && !settled) {
        settled = true;
        cleanup();
        resolve(true);
      }
    };
    const worker = async () => {
      try {
        while (!settled) {
          const index = nextIndex++;
          if (index >= items.length) return;
          if (!(await fn(items[index]!, index, signal))) {
            settleFalse();
            return;
          }
        }
      } catch (error) {
        settleError(error);
      } finally {
        settleWorker();
      }
    };
    if (!settled) {
      for (let index = 0; index < workerCount; index += 1) void worker();
    }
  });
}

/** Bounded counterpart to Promise.allSettled; results preserve input order. */
export async function mapWithConcurrencySettled<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<PromiseSettledResult<R>[]> {
  return mapWithConcurrency(items, limit, async (item, index) => {
    try {
      return Object.freeze({
        status: 'fulfilled' as const,
        value: await fn(item, index),
      });
    } catch (reason) {
      return Object.freeze({ status: 'rejected' as const, reason });
    }
  });
}

/** Failed repairs retain ownership of admitted reads until physical retirement. */
export async function mapWithConcurrencyAbortAndDrain<T, R>(
  rows: readonly T[],
  concurrency: number,
  resolve: (row: T, index: number, signal: AbortSignal) => Promise<R>,
  externalSignal?: AbortSignal,
): Promise<R[]> {
  return drainWorkers(rows, concurrency, resolve, externalSignal);
}

/** In a scan, a stale target stops admission without turning a completed pass into an error. */
export async function forEachWhileCurrent<T>(
  rows: readonly T[], concurrency: number,
  current: (() => boolean | Promise<boolean>) | undefined,
  run: (row: T, stale: () => void) => Promise<void>,
  onStale: () => void,
): Promise<void> {
  await drainWorkers(rows, concurrency, (row, _index, _signal, stale) => run(row, stale), undefined, current, onStale);
}

async function drainWorkers<T, R>(
  rows: readonly T[], concurrency: number,
  resolve: (row: T, index: number, signal: AbortSignal, stale: () => void) => Promise<R>,
  externalSignal?: AbortSignal,
  current?: () => boolean | Promise<boolean>,
  onStale?: () => void,
): Promise<R[]> {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new RangeError('concurrency must be a positive safe integer');
  externalSignal?.throwIfAborted();
  const controller = new AbortController();
  const results: R[] = [];
  let next = 0;
  let failed = false;
  let failure: unknown;
  const stop = (error: unknown) => {
    if (failed) return;
    failed = true;
    failure = error;
    controller.abort(error);
  };
  const stale = () => {
    onStale?.();
    controller.abort();
  };
  const onAbort = () => stop(externalSignal!.reason);
  externalSignal?.addEventListener('abort', onAbort, { once: true });
  try {
    await Promise.all(Array.from({
      length: Math.min(rows.length, concurrency),
    }, async () => {
      while (!controller.signal.aborted && next < rows.length) {
        const index = next++;
        try {
          if (current && !await current()) { stale(); return; }
          if (controller.signal.aborted) return;
          results[index] = await resolve(rows[index]!, index, controller.signal, stale);
        } catch (error) {
          stop(error);
        }
      }
    }));
  } finally {
    externalSignal?.removeEventListener('abort', onAbort);
  }
  if (failed) throw failure;
  return results;
}

