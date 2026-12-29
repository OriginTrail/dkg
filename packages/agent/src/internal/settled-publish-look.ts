// SPDX-License-Identifier: Apache-2.0
import type { DKGAgent } from '../dkg-agent.js';
import { forgetRecord, keepAnew, openKeyOf, type UnconfirmedPublish } from '../late-publish-store.js';

/** What is left to do about a kept transaction that new content no longer waits for. One that it waits for has no such state. */
export type ReleasedState =
  /** It can still be mined, or its proof is missing: the chain is asked about it again. */
  | 'retry'
  /** The same, but no node has known it for a quarter of an hour: a share doesn't wait for it either. */
  | 'unknown'
  /** It failed, or no node has known it for a week: nobody asks about it again. */
  | 'forgettable'
  /** It is mined, but a newer version has replaced what it published: nothing of it is recorded any more, whatever is missing here. */
  | 'replaced';

/** Nothing of the transaction can be recorded any more: it only waits to be forgotten. */
export const isOver = (state: ReleasedState | undefined): boolean => state === 'forgettable' || state === 'replaced';

type Runtime = { readonly released: Map<string, ReleasedState>; storeIsEmpty: boolean };

/** The questions about kept transactions that wait for their answer, by {@link openKeyOf}. `seenOpen`: another one has found it open since. */
const askedByRuntime = new WeakMap<Runtime, Map<string, Set<{ seenOpen: boolean }>>>();

/** The chain has the transaction, or a node still waits to mine it. */
function markOpen(runtime: Runtime, key: string): void {
  for (const question of askedByRuntime.get(runtime)?.get(key) ?? []) question.seenOpen = true;
}

/** Whether an answer about the transaction is still to come. It can find one open that counts as over by now. */
export const isAsked = (runtime: Runtime, record: UnconfirmedPublish): boolean => askedByRuntime.get(runtime)?.has(openKeyOf(record)) ?? false;

/**
 * Ask what became of a kept transaction, and note what is left to do about it: `left` when it is gone, and "retry" when
 * new content waits for a pending one no longer. The timer and whoever replaces the content can ask at the same time,
 * and the older answer can come last. So "gone" does not count when another question has found the transaction open
 * meanwhile: the chain is asked again. An open one always counts.
 */
export async function askAndNote<Answer extends { readonly state: string; readonly left?: ReleasedState; readonly retryAtMs?: number }>(
  store: DKGAgent['store'], runtime: Runtime, record: UnconfirmedPublish, ask: () => Promise<Answer>,
): Promise<{ readonly answer: Answer; readonly state: ReleasedState | undefined }> {
  const key = openKeyOf(record);
  const byKey = askedByRuntime.get(runtime) ?? new Map<string, Set<{ seenOpen: boolean }>>();
  askedByRuntime.set(runtime, byKey);
  const asked = byKey.get(key) ?? new Set();
  byKey.set(key, asked);
  const question = { seenOpen: false };
  asked.add(question);
  try {
    for (;;) {
      question.seenOpen = false;
      const answer = await ask();
      if (answer.state === 'gone' && question.seenOpen) continue;
      if (answer.state !== 'gone') markOpen(runtime, key);
      const state = answer.left ?? (answer.retryAtMs !== undefined && answer.retryAtMs <= Date.now() ? 'retry' : undefined);
      await noteState(store, runtime, record, state, answer.state === 'recorded');
      return { answer, state };
    }
  } finally {
    asked.delete(question);
    if (asked.size === 0) byKey.delete(key);
  }
}

/** The transaction is mined, and new content no longer waits for it. Its clean-up may have deleted it. */
export function noteMined(store: DKGAgent['store'], runtime: Runtime, record: UnconfirmedPublish): Promise<void> {
  markOpen(runtime, openKeyOf(record));
  return noteState(store, runtime, record, 'retry');
}

/**
 * What the last answer of the chain means for a kept transaction; no `state` when new content waits for it. One that is
 * not over after all is kept anew, because its clean-up can be deleting it: this comes after that. Not when the asset is
 * recorded with it.
 *
 * Whoever has read the record can hear that long after it is deleted. So that one was over stays noted until the next
 * start: one short entry for each transaction that failed or was replaced.
 */
export async function noteState(
  store: DKGAgent['store'], runtime: Runtime, record: UnconfirmedPublish, state: ReleasedState | undefined, isRecorded = false,
): Promise<void> {
  const key = openKeyOf(record);
  const wasOver = isOver(runtime.released.get(key));
  if (state === undefined) runtime.released.delete(key);
  else runtime.released.set(key, state);
  if (!wasOver || isOver(state) || isRecorded) return;
  runtime.storeIsEmpty = false; // First: when the store fails, the timer has to come back to it.
  await keepAnew(store, record);
}

/**
 * New content no longer waits for this transaction, so another one may have published the asset: record that version.
 * A transaction that is over is forgotten only after that: until then, whoever replaces the content finds it, and waits.
 * Its `state` is read only then: the look can wait long for its turn and for the chain, and the transaction can be mined
 * after all. When the chain or the store fails, or `signal` ends this because the node stops, the timer comes back to it.
 */
export async function recordElsewhereThenForget(
  agent: DKGAgent, record: UnconfirmedPublish, state: () => ReleasedState | undefined, signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return;
  // Whichever version is confirmed here, if any: the transaction says nothing about that.
  const isDone = await agent.recordVersionConfirmed({ contextGraphId: record.request.contextGraphId, ual: record.request.kaUal });
  if (!isDone) return;
  const isStillOver = () => isOver(state());
  if (isStillOver()) await forgetRecord(agent.store, record, isStillOver);
}
