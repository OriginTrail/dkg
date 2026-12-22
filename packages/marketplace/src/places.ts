// SPDX-License-Identifier: Apache-2.0

/**
 * Places (OT-RFC-27): how many calls run at once under a name, such as a
 * budget, a seller or the gateway itself. A call takes a place before it runs
 * and leaves it after, whatever became of it. One that finds none free waits,
 * or is refused at once when as many wait as may. One whose client goes away
 * while it waits leaves the queue, so it never takes a place.
 *
 * Where askers are named, as the gateway names its access keys, one asker
 * never holds the last of several places, nor the last of several that wait
 * for one: another asker's call always finds room. A place that comes free
 * goes to the asker with the fewest calls running, first come first served
 * among those with as many.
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
  /** How many places the name has. */
  places: number;
  /** Who asks. Without one, first come first served. */
  asker?: string;
  /** How many calls may wait for a place; any number when not given. */
  waiting?: number;
  /** Aborted when the call's client goes away. */
  signal?: AbortSignal;
}

interface Waiter {
  ask: PlaceAsk;
  start(): void;
}

interface Named {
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

  /** @param full the error a call is refused with when as many wait as may */
  constructor(private readonly full: () => Error = () => new Error('no place, and no room to wait for one')) {}

  /** Calls with a place, over every name. */
  get running(): number {
    return this.sum((n) => n.running);
  }

  /** Calls waiting for a place, over every name. */
  get waiting(): number {
    return this.sum((n) => n.queue.length);
  }

  /** Run `fn` with a place under `name`, telling it whether the call waited for the place. */
  async run<R>(name: string, ask: PlaceAsk, fn: (waited: boolean) => Promise<R>): Promise<R> {
    const waited = await this.take(name, ask);
    try {
      return await fn(waited);
    } finally {
      this.leave(name, ask);
    }
  }

  /** Take a place now, or wait for one: whether it waited. */
  private async take(name: string, ask: PlaceAsk): Promise<boolean> {
    if (ask.signal?.aborted) throw new CallerGone();
    const named = this.names.get(name) ?? { running: 0, byAsker: new Map(), queue: [] };
    this.names.set(name, named);
    // A place is free only while no call that waits may take it, so one that may now takes it from nobody.
    if (mayRun(named, ask)) {
      begin(named, ask);
      return false;
    }
    const most = ask.waiting ?? Infinity;
    const own = named.queue.filter((w) => w.ask.asker === ask.asker).length;
    if (named.queue.length >= most || (ask.asker !== undefined && own >= shareOf(most))) throw this.full();
    await this.placeOf(named, ask);
    return true;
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
    for (let next = nextOf(named); next; next = nextOf(named)) {
      named.queue.splice(named.queue.indexOf(next), 1);
      begin(named, next.ask);
      next.start();
    }
    if (named.running === 0 && named.queue.length === 0) this.names.delete(name);
  }

  private sum(of: (named: Named) => number): number {
    let n = 0;
    for (const named of this.names.values()) n += of(named);
    return n;
  }
}

const runningOf = (named: Named, asker: string | undefined): number => (asker === undefined ? 0 : named.byAsker.get(asker) ?? 0);

function mayRun(named: Named, ask: PlaceAsk): boolean {
  return named.running < ask.places && (ask.asker === undefined || runningOf(named, ask.asker) < shareOf(ask.places));
}

function begin(named: Named, ask: PlaceAsk): void {
  named.running++;
  if (ask.asker !== undefined) named.byAsker.set(ask.asker, runningOf(named, ask.asker) + 1);
}

/** The call waiting that takes the place that came free: its asker has the fewest running, and it came first of those. */
function nextOf(named: Named): Waiter | undefined {
  let next: Waiter | undefined;
  for (const w of named.queue) {
    if (mayRun(named, w.ask) && (!next || runningOf(named, w.ask.asker) < runningOf(named, next.ask.asker))) next = w;
  }
  return next;
}
