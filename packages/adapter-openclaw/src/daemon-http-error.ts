import {
  daemonRetryRequest,
  type DaemonRequestRoute,
  type DaemonRetryRequest,
} from '@origintrail-official/dkg-core/daemon-request-deadlines';

/**
 * Typed daemon HTTP error. Carries the response `status` and the parsed JSON
 * `body` (when the daemon returned JSON) so callers can branch structurally
 * (e.g. a 409 `UNSEALED_SHARE_BLOCKED` recovery hint) instead of re-parsing
 * JSON out of the message string. The human-readable `message` is preserved
 * verbatim (`DKG daemon <path> responded <status>: <text>`) for back-compat
 * with the existing `responded NNN` substring checks (e.g. the chat-turns 404
 * probe and the `wm/import-file` 404 path). When the node asks to try again
 * shortly, `retry` holds that, and the message ends with it.
 */
export class DkgDaemonHttpError extends Error {
  readonly status: number;
  readonly body?: unknown;
  readonly retry?: DaemonRetryRequest;
  constructor(message: string, status: number, body?: unknown, retry?: DaemonRetryRequest) {
    super(retry ? `${message} (${retry.hint})` : message);
    this.name = 'DkgDaemonHttpError';
    this.status = status;
    this.body = body;
    this.retry = retry;
  }
}

/**
 * Build a {@link DkgDaemonHttpError} from a non-2xx daemon response. Attempts to
 * parse `text` as JSON for the typed `body`; a non-JSON body leaves `body`
 * undefined (the raw text still appears in the message). The message format is
 * fixed -- do NOT change it without auditing the `responded ` substring checks.
 */
export function daemonHttpError(
  message: string,
  res: Response,
  text: string,
  route: DaemonRequestRoute,
): DkgDaemonHttpError {
  let body: unknown;
  if (text) {
    try { body = JSON.parse(text); } catch { body = undefined; }
  }
  return new DkgDaemonHttpError(message, res.status, body, daemonRetryRequest(route, res, body));
}
