// SPDX-License-Identifier: Apache-2.0

/**
 * How long a seller's backends may take, and the calls that come too late for
 * that (OT-RFC-27): one that would expire before its answer is there and its
 * receipt stored, and a model's whose buyer may have stopped waiting by then.
 */
import type { ServiceRequest } from '@origintrail-official/dkg-chain';
import type { SellerCallService } from './seller-call.js';
import type { SellerService } from './seller.js';
import { PEER_LIMITS } from './wire.js';

/** The longest a service's backend takes to answer, when its settings name no time limit. */
export const DEFAULT_BACKEND_TIMEOUT_MS = 60_000;
/**
 * The longest time limit a model's backend may have: ten seconds inside the buyer gateway's wait for an answer
 * (`PEER_LIMITS.serveTimeoutMs`). A slower answer reaches a buyer that has stopped waiting, which still pays for it.
 * A call service's is `MAX_CALL_TIMEOUT_MS` (seller-call.ts).
 */
export const MAX_BACKEND_TIMEOUT_MS = PEER_LIMITS.serveTimeoutMs - 10_000;
/** What a call needs after its backend answers, before its request expires or its buyer stops waiting: the chain's time, the receipt signed and stored. */
const RECEIPT_SECONDS = 5;

/** How long a service's backend may take, in ms. */
export const timeoutOf = (s: SellerService | SellerCallService): number => ('connector' in s ? s.backendTimeoutMs ?? DEFAULT_BACKEND_TIMEOUT_MS : s.timeoutMs);

/** Whether `request` expires before the service's backend could answer and its receipt be signed, at chain time `now`. */
export function expiresTooSoon(service: SellerService | SellerCallService, request: ServiceRequest, now: number): boolean {
  return request.expiry - now < Math.ceil(timeoutOf(service) / 1_000) + RECEIPT_SECONDS;
}

/** Whether the buyer of a model's call that came at `startedAt`, on this host's clock, may have stopped waiting by the time its receipt is stored. */
export function outlastsBuyer(service: SellerService, startedAt: number): boolean {
  return Date.now() - startedAt + timeoutOf(service) + RECEIPT_SECONDS * 1_000 > PEER_LIMITS.serveTimeoutMs;
}
