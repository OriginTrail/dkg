// SPDX-License-Identifier: Apache-2.0

/** What goes in and out of the gateway (gateway.ts): its answers and refusals, its callers, and the kinds of call. */
import type { QueryInferenceReceipt } from '@origintrail-official/dkg-chain';
import type { AccessKey } from './keys.js';
import { largestBodyFor } from './large-calls.js';
import type { RouteNeeds } from './router.js';
import type { LargeTerms, ServeAnswerReceived, ServeRefusal, ServeUsage } from './wire.js';

export interface GatewayAnswer {
  status: number;
  body: unknown;
  headers?: Record<string, string>;
}

export type Refusal = GatewayAnswer & { kind: 'refusal' };
export type PaidAnswer<Output> = Refusal
  | { kind: 'completion'; status: 200; body: Output; headers?: Record<string, string> };

/** Who calls, once checked: a live access key. A node or agent token is not one. */
export interface GatewayCaller {
  key: AccessKey;
}

export interface CallOptions {
  /** Aborted when the call's client goes away. */
  signal?: AbortSignal;
}

/** A seller's answer read as one kind of call reads it: a refusal, or a result of that kind with its receipt as it came. */
export type ShapedResponse<R> = ServeRefusal | (Omit<ServeAnswerReceived, 'result'> & { result: R });

/** What a served call is, once its receipt checked and was kept: for the caller's answer. */
export interface ServedForCaller {
  callId: string;
  receipt: QueryInferenceReceipt;
  usage?: ServeUsage;
  seller: bigint;
  /** What the budget has left, less what this node's calls on it may still cost. */
  budgetLeft: bigint;
}

/**
 * What one kind of call brings to the gateway's flow, whose steps are the module comment's: the service and the class
 * of budget it spends, the most units it may take and what its seller must take, the body its seller reads, how its
 * answer reads and what its receipt commits to, and the caller's answer. A chat completion is one (`chatCompletion`);
 * a call to a call service another (gateway-calls.ts).
 */
export interface CallShape<R = unknown, Output = unknown> {
  serviceId: string;
  serviceClass: number;
  maxUnits: bigint;
  needs: RouteNeeds;
  /** The most units it may take as a large call, under its seller's terms; without it, it is never sent as one. */
  unitsUnder?(terms: LargeTerms): bigint;
  /** The body its seller reads, as JSON. */
  json: string;
  /** The seller's answer as it came; throws for one that does not read as an answer, as no answer counts. */
  read(raw: unknown): ShapedResponse<R>;
  /** What a receipt must commit to for `result`. */
  commitmentOf(result: R): string;
  /** The caller's answer to a served call. */
  answer(result: R, served: ServedForCaller): Output;
}

/** A call whose shape needs what its epoch offers: made once the call has its place in the gateway, as its first read. */
export interface PreparedCall<Output = unknown> {
  serviceId: string;
  /** The call's shape in `epoch`, or the answer that refuses it. */
  prepare(epoch: number): Promise<CallShape<unknown, Output> | GatewayAnswer>;
}

export const fail = (status: number, code: string, message: string, more: Record<string, unknown> = {}, headers?: Record<string, string>): Refusal =>
  ({ kind: 'refusal', status, body: { error: { code, message, type: 'marketplace' }, ...more }, ...(headers ? { headers } : {}) });
/** The answer to a call too near the epoch's end, at the chain's time `now`. */
export const epochEnding = (endsAt: number, now: number): Refusal =>
  fail(503, 'epoch_ending', 'the epoch is ending; calls resume when the next one starts', { nextEpochAt: endsAt },
    { 'Retry-After': String(Math.max(1, endsAt - now)) });
/** The answer to a call whose client went away before it was sent: nobody reads it. */
export const gone = (): Refusal => fail(499, 'client_gone', 'the client went away before its call was sent');
/** A call larger than any seller that serves now takes: `largest` is what the one that takes the most states. */
export const tooLarge = (largest: LargeTerms | undefined): Refusal =>
  fail(413, 'request_too_large', `the call is larger than a seller takes: send at most ${largestBodyFor(largest)} bytes`,
    { max_request_bytes: largestBodyFor(largest) });
/**
 * A call with more tokens than the model takes, as its seller's backend counted them; `context` is the model's, when
 * its seller states it. The words are those that clients look for before they shorten a conversation.
 */
export const tooManyTokens = (context: number | undefined): Refusal =>
  fail(413, 'request_too_large', `the call has more tokens than ${context ? `the model takes: this model's maximum context length is ${context} tokens` : "the model's maximum context length"}; send a shorter conversation or a lower max_tokens`,
    { ...(context ? { context_length: context } : {}), sellerCode: 'BadRequest', retry: false });
/**
 * Whether a seller's refusal says that a call has more tokens than its model takes, and can be right: only a model has
 * a context, and no call has more tokens than the units its request pays for. A seller whose stated context holds
 * those is not taken at its word, and the refusal counts against it as any other.
 */
export const isTooLong = (refused: ServeRefusal, shape: CallShape, stated: LargeTerms | undefined): boolean =>
  refused.tooLong === true && !shape.needs.call && !(stated && shape.maxUnits <= BigInt(stated.contextTokens));
/** What a node without room for one more large call answers, before anything is signed. */
export const largeBusy = (message: string): Refusal => fail(503, 'large_calls_busy', message, {}, { 'Retry-After': '15' });
