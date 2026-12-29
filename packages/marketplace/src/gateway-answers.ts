// SPDX-License-Identifier: Apache-2.0

/** The gateway's answers to a call (gateway.ts): the shape they share, and those that refuse one. */

export interface GatewayAnswer {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}

export type Refusal = GatewayAnswer & { kind: 'refusal' };
export type PaidAnswer<Output> = Refusal
  | { kind: 'completion'; status: 200; body: Output; headers?: Record<string, string> };

export const fail = (status: number, code: string, message: string, more: Record<string, unknown> = {}, headers?: Record<string, string>): Refusal =>
  ({ kind: 'refusal', status, body: { error: { code, message, type: 'marketplace' }, ...more }, ...(headers ? { headers } : {}) });

/** What a caller refused for want of room, or of an answer from the chain, is told of when to try again. */
export const RETRY_SHORTLY = { 'Retry-After': '5' };

/** The answer to a call too near the epoch's end, at the chain's time `now`. */
export const epochEnding = (endsAt: number, now: number): Refusal =>
  fail(503, 'epoch_ending', 'the epoch is ending; calls resume when the next one starts', { nextEpochAt: endsAt },
    { 'Retry-After': String(Math.max(1, endsAt - now)) });

/** The answer to a call whose client went away before it was sent: nobody reads it. */
export const gone = (): Refusal => fail(499, 'client_gone', 'the client went away before its call was sent');
