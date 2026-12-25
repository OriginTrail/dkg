// SPDX-License-Identifier: Apache-2.0
import { recordSyncAttempt, recordSyncAttemptRequestBytes, recordSyncAttemptResponseBytes,
  type SyncAttemptOutcome, syncAttemptAttributes } from './attempt-telemetry.js';
import { trackPhysical } from '@origintrail-official/dkg-core';
import { toSyncValidationRejectionError } from './error-tags.js';

interface AttemptInput {
  readonly attributes: ReturnType<typeof syncAttemptAttributes>;
  readonly signal?: AbortSignal;
  /** One cancellation checkpoint; the owner fixes its positions around preparation and receipt. */
  readonly checkpoint: () => void;
  readonly request: Uint8Array | (() => Promise<Uint8Array>);
  /** Synchronous local admission must finish before any physical-send accounting. */
  readonly admit: (bytes: Uint8Array) => () => Promise<Uint8Array>;
  readonly mapSendFailure?: (error: unknown) => unknown;
}
type ResponsePolicy =
  | { readonly response: 'delivered' }
  | { readonly response: 'validate'; readonly validate?: (bytes: Uint8Array) => void | Promise<void> };

/** One physical attempt, with optional preparation and validation; retries stay with the lane. */
export async function runSyncSendAttempt(input: AttemptInput & ResponsePolicy): Promise<Uint8Array> {
  input.checkpoint();
  const bytes = typeof input.request === 'function' ? await input.request() : input.request;
  input.checkpoint();
  const send = input.admit(bytes);
  let outcome: SyncAttemptOutcome = 'transport_error';
  let responseBytes: number | undefined;
  recordSyncAttemptRequestBytes(input.attributes, bytes.byteLength);
  try {
    let response: Uint8Array;
    try { response = await trackPhysical(send()); }
    catch (error) {
      outcome = input.signal?.aborted === true ? 'cancelled' : 'transport_error';
      throw input.mapSendFailure ? input.mapSendFailure(error) : error;
    }
    outcome = 'response';
    responseBytes = response.byteLength;
    if (input.response === 'validate') {
      input.checkpoint();
      try { await input.validate?.(response); }
      catch (error) {
        outcome = 'validation_rejected';
        throw toSyncValidationRejectionError(error);
      }
      input.checkpoint();
    }
    return response;
  } finally {
    recordSyncAttempt(input.attributes, outcome);
    if (responseBytes !== undefined) recordSyncAttemptResponseBytes(input.attributes, responseBytes, outcome);
  }
}
