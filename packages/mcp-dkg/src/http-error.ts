import type { DaemonRetryRequest } from '@origintrail-official/dkg-core/daemon-request-deadlines';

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
