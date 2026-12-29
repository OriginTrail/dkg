// SPDX-License-Identifier: Apache-2.0
/**
 * Watches who asks for the lock of a graph in the join subsystem, and whether they got it. A suite sees
 * it once it mocks the locks:
 *
 *   vi.mock('../src/requester-join-locks.js', async (importOriginal) => (
 *     (await import('./_helpers/graph-lock-watch.js')).watchGraphLock(await importOriginal())));
 */
import { vi } from 'vitest';
import type { DKGAgent } from '../../src/index.js';

/** Each time that a task asked for the lock, in that order. */
const asks: Array<{ hasBegun: boolean }> = [];

export function watchGraphLock(locks: typeof import('../../src/requester-join-locks.js')): typeof locks {
  const withRequesterJoinGraphLock: typeof locks.withRequesterJoinGraphLock = (agent, key, task) => {
    const ask = { hasBegun: false };
    asks.push(ask);
    return locks.withRequesterJoinGraphLock(agent, key, () => {
      ask.hasBegun = true;
      return task();
    });
  };
  return { ...locks, withRequesterJoinGraphLock };
}

/**
 * Watches the next request the user makes. `isWaiting` settles once it has asked for the lock of the graph and would
 * have begun if that were free: only promises are between the two, and all of them have run by the next turn. It
 * rejects when the request goes on without the lock. `hasBegun` says whether it has the lock, or had it.
 */
export function nextRequestOf(agent: DKGAgent) {
  const start = Reflect.get(agent, 'startJoinRequest') as (...args: unknown[]) => Promise<unknown>;
  const { promise: isWaiting, resolve, reject } = Promise.withResolvers<void>();
  isWaiting.catch(() => undefined); // For a test that ended before it asked.
  let ask: (typeof asks)[number] | undefined;
  vi.spyOn(agent as unknown as { startJoinRequest: typeof start }, 'startJoinRequest').mockImplementationOnce((...args) => {
    const before = asks.length;
    const started = start.apply(agent, args);
    ask = asks[before];
    if (ask === undefined) reject(new Error('The request did not ask for the lock of its graph'));
    else setImmediate(resolve);
    return started;
  });
  return { isWaiting, hasBegun: () => ask?.hasBegun === true };
}
