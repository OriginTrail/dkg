// SPDX-License-Identifier: Apache-2.0
import type { DKGAgent } from '../dkg-agent.js';
import { forgetRecord, type UnconfirmedPublish } from './unconfirmed-publish-records.js';

/**
 * New content no longer waits for this transaction, so another one may have published the asset: record that version.
 * A transaction that `isOver` is forgotten only after that: until then, whoever replaces the content finds it, and waits.
 * When `signal` ends this because the node stops, it is kept for the next start.
 */
export async function recordElsewhereThenForget(
  agent: DKGAgent, record: UnconfirmedPublish, isOver: boolean, signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return;
  // Whichever version is confirmed here, if any: the transaction says nothing about that.
  await agent.recordVersionConfirmed({ contextGraphId: record.request.contextGraphId, ual: record.request.kaUal });
  if (isOver && !signal.aborted) await forgetRecord(agent.store, record);
}
