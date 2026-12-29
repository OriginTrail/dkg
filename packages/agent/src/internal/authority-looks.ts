// SPDX-License-Identifier: Apache-2.0

/** What an agent remembers about the refreshes of its graphs' accepted authority, whoever asked for them. */
interface AuthorityLooks {
  /** How many are running, by graph. */
  readonly running: Map<string, number>;
  /** The graphs whose two member lists differed: how often they were looked at again, and when it is due next. */
  readonly repeats: Map<string, { looks: number; timer: ReturnType<typeof setTimeout> | null }>;
}

const FIRST_REPEAT_MS = 15_000;
const MAX_REPEAT_MS = 5 * 60_000;

const looksByAgent = new WeakMap<object, AuthorityLooks>();

function looksOf(agent: object): AuthorityLooks {
  let looks = looksByAgent.get(agent);
  if (looks === undefined) looksByAgent.set(agent, looks = { running: new Map(), repeats: new Map() });
  return looks;
}

export async function duringAuthorityLook<T>(agent: object, contextGraphId: string, look: () => Promise<T>): Promise<T> {
  const { running } = looksOf(agent);
  running.set(contextGraphId, (running.get(contextGraphId) ?? 0) + 1);
  try {
    return await look();
  } finally {
    const others = running.get(contextGraphId)! - 1;
    if (others > 0) running.set(contextGraphId, others);
    else running.delete(contextGraphId);
  }
}

export function isAuthorityLookRunning(agent: object, contextGraphId: string): boolean {
  return looksOf(agent).running.has(contextGraphId);
}

/**
 * The members of a registered graph come from the node's index of the chain and
 * from the contract, which is read at every look. Right after a change the two
 * can be a few blocks apart. Look again once both have moved on: after 15
 * seconds, and as long as they differ after twice the time each, up to 5 minutes.
 */
export function lookAgainWhileListsDiffer(agent: object, contextGraphId: string, differ: boolean, look: () => void): void {
  if (!differ) {
    endRepeatedLooks(agent, contextGraphId);
    return;
  }
  const { repeats } = looksOf(agent);
  const known = repeats.get(contextGraphId);
  if (known?.timer) return;
  const repeat = known ?? { looks: 0, timer: null };
  repeat.timer = setTimeout(() => {
    repeat.timer = null;
    look();
  }, Math.min(FIRST_REPEAT_MS * 2 ** repeat.looks, MAX_REPEAT_MS));
  repeat.timer.unref?.();
  repeat.looks += 1;
  repeats.set(contextGraphId, repeat);
}

/** The next difference starts afresh. Says whether the two lists still differed. */
export function endRepeatedLooks(agent: object, contextGraphId: string): boolean {
  const { repeats } = looksOf(agent);
  const known = repeats.get(contextGraphId);
  if (known?.timer) clearTimeout(known.timer);
  return repeats.delete(contextGraphId);
}
