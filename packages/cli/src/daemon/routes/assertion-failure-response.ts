import type { ServerResponse } from 'node:http';
import type { StoreInternalLimitFields } from '@origintrail-official/dkg-storage';
import { jsonResponse } from '../http-utils.js';
import { renderWithStoreDiagnostic } from '../store-internal-limit.js';

/** Existing HTTP classification, before route-specific partial-success metadata. */
export interface AssertionFailureResponse {
  status: number;
  storeDiagnostic?: StoreInternalLimitFields;
  body: Record<string, unknown>;
  /** Store unavailability must interrupt a partially completed one-shot request. */
  partialDisposition?: 'unavailable';
  headers?: Record<string, string>;
}

/** Render a classified assertion failure, then record its private operator diagnostic once. */
export function renderAssertionFailure(res: ServerResponse, failure: AssertionFailureResponse,
  body = failure.body): void {
  renderWithStoreDiagnostic(failure.storeDiagnostic, () => jsonResponse(res, failure.status, body, undefined, failure.headers));
}
