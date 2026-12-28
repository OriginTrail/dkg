import { observeSafely } from './observe-safely.js';
import type { Stream } from '@libp2p/interface';

export type InboundDuplexStage = 'pre-read' | 'read-request' | 'peer-admission' | 'handler' | 'close';

/** Only structured, sanitized data crosses this optional observation boundary. */
export interface InboundDuplexDiagnostics {
  onInboundOpen?: (peerIdSuffix: string) => unknown;
  onInboundFailure?: (failure: {
    peerIdSuffix: string;
    stage: InboundDuplexStage;
    errorName: string;
    errorCode: string | undefined;
    signalAborted: boolean;
  }) => unknown;
}


export function validateDuplexStreamOptions(options: {
  timeoutMs: number; maxReadBufferBytes: number;
}, maxReadBytes: number): void {
  if (!Number.isSafeInteger(options.timeoutMs) || options.timeoutMs <= 0
    || !Number.isSafeInteger(options.maxReadBufferBytes) || options.maxReadBufferBytes <= 0
    || options.maxReadBufferBytes > maxReadBytes) throw new RangeError('Invalid duplex stream limits');
}

export function boundDuplexStreamBuffers(stream: Stream, limit: number): void {
  stream.maxReadBufferLength = Math.min(stream.maxReadBufferLength || limit, limit);
  stream.maxWriteBufferLength = Math.min(stream.maxWriteBufferLength || limit, limit);
}

export function notifyInboundOpen(options: InboundDuplexDiagnostics, peerId: string): void {
  observeSafely(() => options.onInboundOpen?.(peerId.slice(-8)));
}

export function notifyInboundFailure(options: InboundDuplexDiagnostics, peerId: string,
  stage: InboundDuplexStage, error: unknown, signal: AbortSignal): void {
  const safeTag = (value: unknown): string | undefined => typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(value)
    ? value : undefined;
  observeSafely(() =>
    options.onInboundFailure?.({ peerIdSuffix: peerId.slice(-8), stage,
      errorName: safeTag(error instanceof Error ? error.name : undefined) ?? 'UnknownError',
      errorCode: safeTag(error !== null && typeof error === 'object' && 'code' in error ? error.code : undefined),
      signalAborted: signal.aborted }));
}

export function asAbortError(reason: unknown): Error {
  if (reason instanceof Error) {
    if (reason.name === 'AbortError') return reason;
    const err = new Error(reason.message || 'aborted');
    (err as Error & { name: string }).name = 'AbortError';
    (err as Error & { cause?: unknown }).cause = reason;
    return err;
  }
  const err = new Error(typeof reason === 'string' ? reason : 'aborted');
  (err as Error & { name: string }).name = 'AbortError';
  return err;
}

/** What a handler can say about the end of its stream: the peer needs nothing more and may reset it. */
export type DuplexStreamEnd = void | 'allow-peer-reset';

/** Ends this side and waits for the peer's end. A reset by the peer is a failure unless `end` allows it. */
export async function closeDuplexStream(stream: Stream, signal: AbortSignal, end?: DuplexStreamEnd): Promise<void> {
  // close() flushes and half-closes only the writable end. Wait for the
  // peer's half-close too: resetting immediately could discard final bytes
  // already handed to the transport but not yet consumed by the peer.
  let onClose!: () => void;
  let onAbort!: () => void;
  const settled = new Promise<void>((resolve, reject) => {
    // Only the peer itself leaves the stream 'reset'. After a failure on this side it is 'aborted'.
    onClose = () => stream.status === 'closed' || (end === 'allow-peer-reset' && stream.status === 'reset')
      ? resolve() : reject(new Error('Duplex stream closed before settlement'));
    onAbort = () => reject(asAbortError(signal.reason));
    stream.addEventListener('close', onClose, { once: true });
    signal.addEventListener('abort', onAbort, { once: true });
  });
  // The close operation may fail before the close-event promise is awaited.
  void settled.catch(() => undefined);
  try {
    if (signal.aborted) throw asAbortError(signal.reason);
    await stream.close({ signal });
    if (stream.status !== 'closed') await settled;
  } finally {
    stream.removeEventListener('close', onClose);
    signal.removeEventListener('abort', onAbort);
  }
}
