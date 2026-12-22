// SPDX-License-Identifier: Apache-2.0
// Each open or handler owns its links to long-lived shutdown signals.
export function composeAbortSignalsScoped(
  primary: AbortSignal | undefined,
  secondary: AbortSignal | undefined,
): { signal: AbortSignal | undefined; dispose: () => void } {
  if (!primary || !secondary || primary === secondary) {
    return { signal: primary ?? secondary, dispose: () => undefined };
  }
  const combined = new AbortController();
  let disposed = false;
  const cleanup = () => {
    if (disposed) return;
    disposed = true;
    primary.removeEventListener('abort', forwardPrimary);
    secondary.removeEventListener('abort', forwardSecondary);
  };
  const forwardPrimary = () => {
    if (!combined.signal.aborted) combined.abort(primary.reason);
    cleanup();
  };
  const forwardSecondary = () => {
    if (!combined.signal.aborted) combined.abort(secondary.reason);
    cleanup();
  };
  if (primary.aborted) {
    combined.abort(primary.reason);
  } else if (secondary.aborted) {
    combined.abort(secondary.reason);
  } else {
    primary.addEventListener('abort', forwardPrimary, { once: true });
    secondary.addEventListener('abort', forwardSecondary, { once: true });
  }
  return { signal: combined.signal, dispose: cleanup };
}
