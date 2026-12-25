import type { ServerResponse } from 'node:http';
import { jsonResponse } from '../http-utils.js';

export interface RegistrationPendingBody {
  readonly error: string;
  readonly code: 'CONTEXT_GRAPH_REGISTRATION_PENDING';
  /** Only where the same call can succeed later without another step. */
  readonly retryable?: true;
}

/** The body for a graph whose registration has begun and whose end is not known yet, or undefined for another error. */
export function registrationPendingBody(err: unknown): RegistrationPendingBody | undefined {
  const { code, message, retryable } = (err ?? {}) as { code?: unknown; message?: unknown; retryable?: unknown };
  if (code !== 'CONTEXT_GRAPH_REGISTRATION_PENDING') return undefined;
  return { error: String(message), code, ...(retryable === true ? { retryable } : {}) };
}

/** Answer a member change that was refused: 409 while the graph's registration is open, else 400. */
export function respondMemberChangeError(res: ServerResponse, err: unknown): void {
  const pending = registrationPendingBody(err);
  if (pending) return jsonResponse(res, 409, pending);
  return jsonResponse(res, 400, { error: err instanceof Error ? err.message : String(err) });
}
