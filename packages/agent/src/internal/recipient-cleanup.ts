// SPDX-License-Identifier: Apache-2.0

// One short, non-renewable grace period per agent. Cleanup can drop graphs
// whose key contents are unknown. If it overlapped a repeatedly invalidated
// private read, let the last read finish before starting more queued clears.
// This never authorizes a read or waits for a write that is already underway.
const MAX_GRACE_MS = 4_000;

interface Grace {
  readonly done: Promise<void>;
  readonly finish: () => void;
  readers: number;
}

class RecipientCleanup {
  private started = 0;
  private running = 0;
  private grace?: Grace;

  /** Capture overlap even if a clear ends before the next transport read. */
  observe(): () => boolean {
    const started = this.started;
    const busy = this.running > 0;
    return () => busy || started !== this.started;
  }

  protectLastRead(): () => void {
    if (!this.grace) {
      let resolve!: () => void;
      const done = new Promise<void>(release => { resolve = release; });
      const finish = () => {
        if (this.grace !== group) return;
        this.grace = undefined;
        clearTimeout(timer);
        resolve();
      };
      const group: Grace = { done, finish, readers: 0 };
      const timer = setTimeout(finish, MAX_GRACE_MS);
      this.grace = group;
    }
    const group = this.grace;
    group.readers++;
    return () => {
      if (--group.readers === 0) group.finish();
    };
  }

  async clear<T>(run: (beforeMutation: () => void) => Promise<T>): Promise<T> {
    // At most one grace wait per clear. A reader can start while the
    // publisher waits for a writer lock, so recheck under the locks just
    // before the first mutation. Unwind both locks before waiting.
    const initial = this.grace;
    if (initial) await initial.done;
    const defer = Symbol();
    let wait: Promise<void> | undefined;
    const beforeMutation = () => {
      if (initial || !this.grace) return;
      wait = this.grace.done;
      throw defer;
    };
    this.started++;
    this.running++;
    try {
      try {
        return await run(beforeMutation);
      } catch (error) {
        if (error !== defer) throw error;
      }
      await wait;
      // Reacquire and revalidate ownership. A new group cannot renew the wait.
      return await run(() => {});
    } finally {
      this.running--;
    }
  }
}

const coordinators = new WeakMap<object, RecipientCleanup>();

export function recipientCleanupFor(agent: object): RecipientCleanup {
  let coordinator = coordinators.get(agent);
  if (!coordinator) {
    coordinator = new RecipientCleanup();
    coordinators.set(agent, coordinator);
  }
  return coordinator;
}
