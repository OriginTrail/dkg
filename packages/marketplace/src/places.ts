// SPDX-License-Identifier: Apache-2.0

/**
 * Places (OT-RFC-27): how many calls run at once under a name, such as a
 * budget, a seller or the gateway itself. A call takes a place before it runs
 * and leaves it after, whatever became of it. One that finds none free waits,
 * or is refused at once where none may wait. One whose client goes away while
 * it waits leaves the queue, so it never takes a place.
 *
 * Where askers are named, as the gateway names its access keys, one asker
 * never holds the last of several places, so it never keeps every other out. A
 * place that comes free goes to the asker with the fewest calls running, first
 * come first served among those with as many.
 */

/** How many calls run at once by default: a buyer's on one budget, and one subscription's at a seller, for a service. */
export const DEFAULT_PARALLEL_CALLS = 4;
/** The most of either that can be set. */
export const MAX_PARALLEL_CALLS = 16;

/** A call whose client went away before it had its place. */
export class CallerGone extends Error {
  constructor() {
    super('the client went away before its call was sent');
    this.name = 'CallerGone';
  }
}

export interface PlaceAsk {
  /** How many places the name has by now: the newest call's number stands for every call that waits. */
  places: number;
  /** Who asks. Without one, first come first served. */
  asker?: string;
  /** The most of them one asker holds: all but one, or the only one, when not given. */
  share?: number;
  /** `false` for a call that is refused at once when no place is free for it, and does not wait for one. */
  waits?: false;
  /** Aborted when the call's client goes away. */
  signal?: AbortSignal;
}

interface Waiter {
  ask: PlaceAsk;
  start(): void;
}

interface Named {
  places: number;
  running: number;
  /** asker => its calls running. */
  byAsker: Map<string, number>;
  queue: Waiter[];
}

/** The most of `places` that one of several askers holds: all but one, or the only one. */
export function shareOf(places: number): number {
  return Math.max(1, places - 1);
}

export class Places {
  private readonly names = new Map<string, Named>();

  /** @param full the error a call that does not wait is refused with */
  constructor(private readonly full: () => Error = () => new Error('no place is free')) {}

  /** Calls with a place, over every name. */
  get running(): number {
    return this.sum((n) => n.running);
  }

  /** Calls waiting for a place, over every name. */
  get waiting(): number {
    return this.sum((n) => n.queue.length);
  }

  /** Run `fn` with a place under `name`. */
  async run<R>(name: string, ask: PlaceAsk, fn: () => Promise<R>): Promise<R> {
    await this.take(name, ask);
    try {
      return await fn();
    } finally {
      this.leave(name, ask);
    }
  }

  /** Take a place now, or wait for one. */
  private async take(name: string, ask: PlaceAsk): Promise<void> {
    if (ask.signal?.aborted) throw new CallerGone();
    const named = this.names.get(name) ?? { places: 0, running: 0, byAsker: new Map(), queue: [] };
    this.names.set(name, named);
    named.places = ask.places;
    // Places there are more of than before go to the calls that wait. Any free after that is one none of them may take.
    fill(named);
    if (mayRun(named, ask)) {
      begin(named, ask);
      return;
    }
    if (ask.waits === false) throw this.full();
    await this.placeOf(named, ask);
  }

  /** Wait in the queue until a place comes free for the call, or leave it when its signal aborts first. */
  private placeOf(named: Named, ask: PlaceAsk): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        ask,
        start: () => {
          ask.signal?.removeEventListener('abort', leave);
          resolve();
        },
      };
      const leave = () => {
        const at = named.queue.indexOf(waiter);
        // Already given a place: the call runs, and checks its client itself.
        if (at < 0) return;
        named.queue.splice(at, 1);
        reject(new CallerGone());
      };
      ask.signal?.addEventListener('abort', leave, { once: true });
      named.queue.push(waiter);
    });
  }

  /** Give a place back, and to each call waiting that may take one its place. */
  private leave(name: string, ask: PlaceAsk): void {
    const named = this.names.get(name)!;
    named.running--;
    if (ask.asker !== undefined) {
      const left = named.byAsker.get(ask.asker)! - 1;
      if (left > 0) named.byAsker.set(ask.asker, left);
      else named.byAsker.delete(ask.asker);
    }
    fill(named);
    if (named.running === 0 && named.queue.length === 0) this.names.delete(name);
  }

  private sum(of: (named: Named) => number): number {
    let n = 0;
    for (const named of this.names.values()) n += of(named);
    return n;
  }
}

const runningOf = (named: Named, asker: string | undefined): number => (asker === undefined ? 0 : named.byAsker.get(asker) ?? 0);

function mayRun(named: Named, { asker, share }: PlaceAsk): boolean {
  return named.running < named.places && (asker === undefined || runningOf(named, asker) < (share ?? shareOf(named.places)));
}

function begin(named: Named, ask: PlaceAsk): void {
  named.running++;
  if (ask.asker !== undefined) named.byAsker.set(ask.asker, runningOf(named, ask.asker) + 1);
}

/** Give the places that are free to the calls waiting that may take them. */
function fill(named: Named): void {
  for (let next = nextOf(named); next; next = nextOf(named)) {
    named.queue.splice(named.queue.indexOf(next), 1);
    begin(named, next.ask);
    next.start();
  }
}

/** The call waiting that takes the place that came free: its asker has the fewest running, and it came first of those. */
function nextOf(named: Named): Waiter | undefined {
  let next: Waiter | undefined;
  for (const w of named.queue) {
    if (mayRun(named, w.ask) && (!next || runningOf(named, w.ask.asker) < runningOf(named, next.ask.asker))) next = w;
  }
  return next;
}
