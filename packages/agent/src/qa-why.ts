// SPDX-License-Identifier: Apache-2.0
// One-off for a measurement, not for the repository: who reads a private graph's member list from the chain, and how many at once.
import { AsyncLocalStorage } from 'node:async_hooks';

export const qaWhy = new AsyncLocalStorage<string>();
const running = new Map<string, number>();
const short = (contextGraphId: string): string => contextGraphId.split('/').at(-1)!.slice(-28);

export async function qaRosterRead<Value>(contextGraphId: string, read: () => Promise<Value>): Promise<Value> {
  const n = (running.get(contextGraphId) ?? 0) + 1;
  running.set(contextGraphId, n);
  const at = Date.now();
  const why = qaWhy.getStore() ?? (new Error().stack ?? '').split('\n').slice(2, 14)
    .map((line) => /at (?:async )?(?:new )?([\w.#<>$]+)/u.exec(line)?.[1] ?? '?')
    .filter((name) => !/^(?:Promise|process|Array|node:|runNext|AsyncLocalStorage|withRpcUsageSite|Object\.run)/u.test(name)).join('<').slice(0, 260);
  try {
    return await read();
  } finally {
    running.set(contextGraphId, running.get(contextGraphId)! - 1);
    console.log(`[qa-roster] cg=${short(contextGraphId)} n=${n} at=${at} ms=${Date.now() - at} why=${why}`);
  }
}

export function qaAuth(contextGraphId: string, operation: string, remotePeerId: string, reused: boolean): void {
  console.log(`[qa-auth] cg=${short(contextGraphId)} at=${Date.now()} op=${operation} peer=${remotePeerId.slice(-6)} reused=${reused ? 1 : 0}`);
}

const callers = (from: number): string => (new Error().stack ?? '').split('\n').slice(from, from + 14)
  .map((line) => /at (?:async )?(?:new )?([\w.#<>$]+)/u.exec(line)?.[1] ?? '?')
  .filter((name) => !/^(?:Promise|process|Array|node:|runNext|AsyncLocalStorage|AsyncResource|withRpc|withOwnedRpc|Object\.run|new|file)/u.test(name)).join('<').slice(0, 260);

/** What asked for another look at a graph. */
export function qaLook(contextGraphId: string, what: string): void {
  console.log(`[qa-look] cg=${short(contextGraphId)} at=${Date.now()} what=${what} by=${callers(3)}`);
}

export function qaPass(contextGraphId: string, text: string): void {
  console.log(`[qa-pass] cg=${short(contextGraphId)} at=${Date.now()} ${text}`);
}
