import {
  DAEMON_READ_AUTHORITY_UNAVAILABLE_CODE,
  type DaemonRetryRequest,
} from '@origintrail-official/dkg-core/daemon-request-deadlines';

/** The answer for shared memory that a node is still loading, shortly after a start. */
export function isNotReadyAnswer(status: number, body: unknown): boolean {
  return status === 503 && (body as { code?: unknown } | null | undefined)?.code === DAEMON_READ_AUTHORITY_UNAVAILABLE_CODE;
}

export const isNotReady = (error: unknown): boolean =>
  error instanceof DkgHttpError && isNotReadyAnswer(error.status, error.body);

export class DkgHttpError extends Error {
  readonly status: number;
  readonly body: unknown;
  /** Set when the node asks to try again shortly; the message says so too. */
  readonly retry?: DaemonRetryRequest;
  constructor(status: number, body: unknown, message: string, retry?: DaemonRetryRequest) {
    super(retry ? `${message} (${retry.hint})` : message);
    this.name = 'DkgHttpError';
    this.status = status;
    this.body = body;
    this.retry = retry;
  }
}
