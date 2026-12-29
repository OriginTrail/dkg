// SPDX-License-Identifier: Apache-2.0
import type { DKGAgent } from '../dkg-agent.js';
import { forgetRecord, keepTransaction, keepTransactionInMemory, openKeyOf, type UnconfirmedPublish } from '../late-publish-store.js';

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

/**
 * What the last answer of the chain means for a kept transaction; no `state` when new content waits for it. One that is
 * not over after all is kept anew, because its clean-up can be deleting it: this comes after that. In memory when the
 * store does not take it. Not when the asset is recorded with it. `before` is its state from before the chain was asked:
 * once the clean-up is done, a turn of the timer drops the state while the answer is still on its way.
 */
export async function noteState(
  store: DKGAgent['store'], runtime: { readonly released: Map<string, ReleasedState>; storeIsEmpty: boolean },
  record: UnconfirmedPublish, state: ReleasedState | undefined, isRecorded = false, before?: ReleasedState,
): Promise<void> {
  const key = openKeyOf(record);
  const wasOver = isOver(before) || isOver(runtime.released.get(key));
  if (state === undefined) runtime.released.delete(key);
  else runtime.released.set(key, state);
  if (!wasOver || isOver(state) || isRecorded) return;
  await keepTransaction(store, record).catch(() => keepTransactionInMemory(store, record));
  runtime.storeIsEmpty = false;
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
