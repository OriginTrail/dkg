/** The reason of a cancelled signal as an `AbortError`, with the original error as its cause. */
export function asAbortError(reason: unknown): Error {
  if (reason instanceof Error) {
    if (reason.name === 'AbortError') return reason;
    const err = new Error(reason.message || 'aborted', { cause: reason });
    err.name = 'AbortError';
    return err;
  }
  const err = new Error(typeof reason === 'string' ? reason : 'aborted');
  err.name = 'AbortError';
  return err;
}
