// SPDX-License-Identifier: Apache-2.0

/** What an agent remembers about the refreshes of its graphs' accepted authority, whoever asked for them. */
interface AuthorityLooks {
  /** When it was last asked whether to go on following a graph whose list names no agent of this node. */
  readonly asked: Map<string, number>;
  /** How many are running, by graph. */
  readonly running: Map<string, number>;
  /** The graphs whose two member lists differed: how often they were looked at again, and when it is due next. */
  readonly repeats: Map<string, { looks: number; timer: ReturnType<typeof setTimeout> | null }>;
}

const ASK_AGAIN_MS = 10 * 60_000;
const FIRST_REPEAT_MS = 15_000;
const MAX_REPEAT_MS = 5 * 60_000;

const looksByAgent = new WeakMap<object, AuthorityLooks>();

function looksOf(agent: object): AuthorityLooks {
  let looks = looksByAgent.get(agent);
  if (looks === undefined) looksByAgent.set(agent, looks = { asked: new Map(), running: new Map(), repeats: new Map() });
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
 * Whether to decide anew about following a graph whose accepted list names no agent of this node: once for each new
 * list, since a decision to go on ends in another look at the same list. The contract's answer can be a few blocks
 * behind that list. So it is asked once more after ten minutes; an unchanged graph is looked at every 15 minutes.
 */
export function asksAboutList(agent: object, contextGraphId: string, changed: boolean): boolean {
  const { asked } = looksOf(agent);
  const now = performance.now();
  const last = asked.get(contextGraphId);
  if (!changed && last !== undefined && now - last < ASK_AGAIN_MS) return false;
  asked.set(contextGraphId, now);
  return true;
}

/**
 * The members of a registered graph come from the node's index of the chain and
 * from the contract, which is read at every look. Right after a change the two
 * can be a few blocks apart. Look again once both have moved on: after 15
 * seconds, and as long as they differ after twice the time each, up to 5 minutes.
 */
export function lookAgainWhileListsDiffer(agent: object, contextGraphId: string, differ: boolean, look: () => void): void {
  const { repeats } = looksOf(agent);
  if (!differ) {
    endRepeats(repeats, contextGraphId);
    return;
  }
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

function endRepeats(repeats: AuthorityLooks['repeats'], contextGraphId: string): boolean {
  const known = repeats.get(contextGraphId);
  if (known?.timer) clearTimeout(known.timer);
  return repeats.delete(contextGraphId);
}

/** This node follows the graph from now on, or again. Says whether its two member lists still differed before. */
export function startLooksAfresh(agent: object, contextGraphId: string): boolean {
  const { asked, repeats } = looksOf(agent);
  asked.delete(contextGraphId);
  return endRepeats(repeats, contextGraphId);
}
