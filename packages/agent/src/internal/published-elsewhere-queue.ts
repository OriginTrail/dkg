// SPDX-License-Identifier: Apache-2.0
import type { DKGAgent } from '../dkg-agent.js';

/** How many own assets a node brings up to date at once beside its other work: each can wait for the chain. */
const RECORDED_AT_ONCE = 4;

interface Queue { readonly waiting: Map<string, () => Promise<void>>; running: number }
const queueByAgent = new WeakMap<DKGAgent, Queue>();

/**
 * Look at an own asset beside the other work of the node, for whoever cannot wait for it. All of these share one limit,
 * whichever page, confirmed version or transaction they come from. `key` is the asset or the transaction. One that still
 * waits is not added again: its look begins later than this, and finds all that is here now. `look` must not throw.
 */
export function lookBesideOtherWork(agent: DKGAgent, key: string, look: () => Promise<void>): void {
  const queue = queueByAgent.get(agent) ?? { waiting: new Map(), running: 0 };
  queueByAgent.set(agent, queue);
  if (!queue.waiting.has(key)) queue.waiting.set(key, look);
  if (queue.running < RECORDED_AT_ONCE) agent['workLifetime'].track(work(queue));
}

async function work(queue: Queue): Promise<void> {
  queue.running++;
  try {
    for (;;) {
      const [next] = queue.waiting;
      if (!next) return;
      queue.waiting.delete(next[0]);
      await next[1]();
    }
  } finally {
    queue.running--;
  }
}
