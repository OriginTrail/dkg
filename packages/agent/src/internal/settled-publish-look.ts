// SPDX-License-Identifier: Apache-2.0
import type { DKGAgent } from '../dkg-agent.js';
import { forgetRecord, type UnconfirmedPublish } from '../late-publish-store.js';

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

export const isOver = (state: ReleasedState | undefined): boolean => state === 'forgettable' || state === 'replaced';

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
  if (isDone && isOver(state())) await forgetRecord(agent.store, record);
}
