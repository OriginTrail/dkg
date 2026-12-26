// SPDX-License-Identifier: Apache-2.0

/** The locks of the join subsystem, each with its own keys, and the order in which they are taken. */

import { withKeyedLocks } from '@origintrail-official/dkg-publisher';
import type { TripleStore } from '@origintrail-official/dkg-storage';

/** A lock per owner and key: tasks of the same key run one after the other. */
export function keyedLock<Owner extends object>() {
  const tailsOf = new WeakMap<Owner, Map<string, Promise<void>>>();
  return <T>(owner: Owner, key: string, task: () => Promise<T>): Promise<T> => {
    let tails = tailsOf.get(owner);
    if (tails === undefined) {
      tails = new Map();
      tailsOf.set(owner, tails);
    }
    return withKeyedLocks(tails, [key], task);
  };
}

/** Keyed by context graph and agent; held while a request is sent. Taken before the two below, in this order. */
export const withRequesterJoinForwardLock = keyedLock<object>();
/**
 * Keyed by context graph; held while a request of any agent is recorded, and
 * while an agent is remembered for the graph, for its request or its approval.
 * So what the node does by itself sees every request the user made before it,
 * and never takes the graph from their agent.
 */
export const withRequesterJoinGraphLock = keyedLock<object>();
/** Keyed by context graph and agent; held while the state of a request is judged and written. */
export const withRequesterJoinStateLock = keyedLock<object>();
/** Keyed by context graph and agent; held while the curator's side stores a request. */
export const withCuratorJoinRequestStoreLock = keyedLock<object>();
export const withJoinEncryptionKeyCacheLock = keyedLock<TripleStore>();
