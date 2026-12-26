// SPDX-License-Identifier: Apache-2.0

/**
 * The one deadline of the waits inside a write request.
 *
 * A write can wait twice before it does anything: for its context graph, which
 * the node may still be catching up (the daemon's write preflight), and then
 * for the graph's owner and other peers, when it names a sub-graph this node
 * has not registered (the agent's lookup). A client that gives a quick write
 * 30 s must still get the node's answer, so the two share the time: the
 * preflight starts the clock, and the lookup takes what is left.
 *
 * The clock is per request and travels with the request's async work, because
 * the lookup runs deep inside the publisher. Work that a request leaves behind
 * (a share it queued, for one) inherits it too, and nobody waits for an answer
 * to that: so the clock counts only until the response is closed.
 */

import { AsyncLocalStorage } from 'node:async_hooks';

interface WriteAnswerClock {
  deadlineAt?: number;
  closed: boolean;
}

/** The part of a request's response the clock reads. */
export interface WriteAnswerResponse {
  once?(event: 'close', listener: () => void): unknown;
}

const clocks = new AsyncLocalStorage<WriteAnswerClock>();

/** Handle one request; a write in it may start the clock with {@link startWriteAnswerDeadline}. */
export function withWriteAnswerClock<T>(response: WriteAnswerResponse, handle: () => T): T {
  const clock: WriteAnswerClock = { closed: false };
  response.once?.('close', () => { clock.closed = true; });
  return clocks.run(clock, handle);
}

/** The request's waits end within `withinMs` from now. The first call of a request counts; without a request it does nothing. */
export function startWriteAnswerDeadline(withinMs: number): void {
  const clock = clocks.getStore();
  if (clock !== undefined) clock.deadlineAt ??= Date.now() + withinMs;
}

/** What is left of the request's time for waits, 0 when it is used up; undefined when nobody waits for an answer. */
export function writeAnswerTimeLeftMs(): number | undefined {
  const clock = clocks.getStore();
  if (clock?.deadlineAt === undefined || clock.closed) return undefined;
  return Math.max(0, clock.deadlineAt - Date.now());
}
