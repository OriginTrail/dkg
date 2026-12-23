// SPDX-License-Identifier: Apache-2.0

/**
 * Room for one more call (OT-RFC-27) in an amount that calls running at once
 * share: a budget, or an access key's. Each call running holds the most it may
 * cost, and gives back most of that when it ends. So a call that lacks no more
 * than they hold waits for one of them to end, and looks again. One that lacks
 * more would not fit even without them.
 *
 * Calls look one at a time (`alone`): none counts on what another is taking,
 * and the first to wait is the first to fit.
 */
import { CallerGone, Places } from './places.js';

/** What the calls running under a name hold. */
interface Held {
  value: bigint;
  calls: number;
  /** How many of them ended so far. */
  ended: number;
  /** Called when the next of them ends. */
  waiting: Set<() => void>;
}

export class Room {
  private readonly lines = new Places(() => 1);
  private readonly names = new Map<string, Held>();

  /** Run `fn` once every call before it in `name`'s line is done with its own: whatever it looks at, only calls that end change. */
  alone<R>(name: string, signal: AbortSignal | undefined, fn: () => Promise<R>): Promise<R> {
    return this.lines.run(name, { signal }, fn);
  }

  /**
   * Whether there is room under `name`: `lacking` answers how much a call lacks now, 0 or less when it fits. Waits, and
   * asks it again, while calls running hold as much; rejects with `CallerGone` when `signal` aborts meanwhile. When it
   * answers `null`, the call wants no room any more, and so does this.
   */
  async has(name: string, signal: AbortSignal | undefined, lacking: () => Promise<bigint | null>): Promise<boolean | null> {
    for (;;) {
      // Read before `lacking` is: a call that ends while it looks may count in what is lacking still.
      const held = this.names.get(name);
      const { value, ended } = held ?? { value: 0n, ended: 0 };
      const lacks = await lacking();
      if (lacks === null) return null;
      if (lacks <= 0n) return true;
      if (!held || lacks > value) return false;
      if (held.ended === ended) await nextEnd(held, signal);
    }
  }

  /**
   * A call that runs from now, holding `value` under `name`, the most it may cost. Call the function returned when it
   * ends, once what it did not cost is given back.
   */
  hold(name: string, value: bigint): () => void {
    const held = this.names.get(name) ?? { value: 0n, calls: 0, ended: 0, waiting: new Set() };
    this.names.set(name, held);
    held.value += value;
    held.calls++;
    return () => {
      held.value -= value;
      held.ended++;
      if (--held.calls === 0) this.names.delete(name);
      const waiting = [...held.waiting];
      held.waiting.clear();
      for (const look of waiting) look();
    };
  }
}

/** The next end of a call that holds some of `held`, or the call's client going away first. */
function nextEnd(held: Held, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    const look = () => {
      signal?.removeEventListener('abort', leave);
      resolve();
    };
    const leave = () => {
      held.waiting.delete(look);
      reject(new CallerGone());
    };
    if (signal?.aborted) return leave();
    signal?.addEventListener('abort', leave, { once: true });
    held.waiting.add(look);
  });
}
