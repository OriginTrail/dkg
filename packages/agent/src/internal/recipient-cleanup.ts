// SPDX-License-Identifier: Apache-2.0

/**
 * Clears of shared copies beside the check of who may read a private graph.
 *
 * The check is taken again when a key may have changed meanwhile, three times at most. While this node does not know
 * which graphs hold keys, each graph that a clear removes counts as such a change. In a row of publishes one clear
 * follows the other, and the check would be refused although no key has changed. So before the last try the clears that
 * run end first, and those that are due wait for it. Nothing is accepted that would not be accepted without this: a
 * real change is seen as before.
 */

/** The longest that clears are held back for one group of last tries. */
const HOLD_MS = 4_000;
/** The longest that a last try waits for the clears that run. One can wait for a lock that this very caller holds. */
const WAIT_FOR_RUNNING_MS = 1_000;

interface Hold {
  readonly over: Promise<void>;
  readonly end: () => void;
  readers: number;
}

class RecipientCleanup {
  private started = 0;
  private readonly running = new Set<Promise<void>>();
  private hold?: Hold;

  /** Returns whether a clear has run since this call, also one that has ended by then. */
  observe(): () => boolean {
    const { started } = this;
    const isRunning = this.running.size > 0;
    return () => isRunning || started !== this.started;
  }

  /** Before the last try: returns what to call after it. */
  async protectLastRead(): Promise<() => void> {
    const hold = this.hold ??= this.newHold();
    hold.readers++;
    if (this.running.size > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const limit = new Promise<void>((resolve) => { timer = setTimeout(resolve, WAIT_FOR_RUNNING_MS); });
      await Promise.race([Promise.all(this.running), limit]);
      clearTimeout(timer);
    }
    return () => { if (--hold.readers === 0) hold.end(); };
  }

  private newHold(): Hold {
    let resolve!: () => void;
    const over = new Promise<void>((done) => { resolve = done; });
    const end = () => {
      if (this.hold === hold) this.hold = undefined;
      clearTimeout(timer);
      resolve();
    };
    const hold: Hold = { over, end, readers: 0 };
    const timer = setTimeout(end, HOLD_MS);
    return hold;
  }

  /** Run a clear, after the last tries that are under way. It waits for one group of them at most, so also a caller with locks goes on. */
  async clear<T>(run: () => Promise<T>): Promise<T> {
    if (this.hold) await this.hold.over;
    this.started++;
    let end!: () => void;
    const ended = new Promise<void>((resolve) => { end = resolve; });
    this.running.add(ended);
    try {
      return await run();
    } finally {
      this.running.delete(ended);
      end();
    }
  }
}

const byAgent = new WeakMap<object, RecipientCleanup>();

export function recipientCleanupFor(agent: object): RecipientCleanup {
  const present = byAgent.get(agent) ?? new RecipientCleanup();
  byAgent.set(agent, present);
  return present;
}
