// SPDX-License-Identifier: Apache-2.0

/**
 * Places (OT-RFC-27): how many calls run at once under a name, such as a
 * budget, a seller or the gateway itself. A call takes a place before it runs
 * and leaves it after, whatever became of it. One that finds none free waits,
 * or is refused at once where none may wait. One whose client goes away while
 * it waits leaves the queue, so it never takes a place.
 *
 * How many there are is for one rule to say, given with the places and read
 * again each time one may be taken (`PlaceRule`). So what it says by then
 * stands for every call that waits, and no call brings a number of its own.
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
  /** What the call is for, where a name has places apart for each: at a seller, the service. */
  kind?: string;
  /** Who asks. Without one, first come first served. */
  asker?: string;
  /** The most places one asker holds: all but one, or the only one, when not given. */
  share?: number;
  /** `false` for a call that is refused at once when no place is free for it, and does not wait for one. */
  waits?: false;
  /** Aborted when the call's client goes away. */
  signal?: AbortSignal;
}

/**
 * What a rule says of a call now: how many calls of its kind run at once under its name; `'alone'`, that it runs while
 * no other call of its name does, of any kind; or `null`, that it goes on at once and takes no place.
 */
export type PlacesNow = number | 'alone' | null;
export type PlaceRule<Ask extends PlaceAsk> = (ask: Ask) => PlacesNow;

/** A call that waits for its place, or has it: what the rule said when it got it. */
interface Call<Ask> {
  readonly ask: Ask;
  places: PlacesNow;
  go(): void;
}

interface Named<Ask> {
  readonly running: Set<Call<Ask>>;
  /** In the order they came. */
  readonly waiting: Call<Ask>[];
}

/** The most of `places` that one of several askers holds: all but one, or the only one. */
export function shareOf(places: number): number {
  return Math.max(1, places - 1);
}

export class Places<Ask extends PlaceAsk = PlaceAsk> {
  private readonly names = new Map<string, Named<Ask>>();

  /** @param full the error a call that does not wait is refused with */
  constructor(private readonly rule: PlaceRule<Ask>, private readonly full: () => Error = () => new Error('no place is free')) {}

  /** Calls with a place, over every name. */
  get running(): number {
    return this.sum((n) => n.running.size);
  }

  /** Calls waiting for a place, over every name. */
  get waiting(): number {
    return this.sum((n) => n.waiting.length);
  }

  /** Run `fn` with a place under `name`, telling it what the rule said as it got it: `null` for a call that needed none. */
  async run<R>(name: string, ask: Ask, fn: (places: PlacesNow) => Promise<R>): Promise<R> {
    const call = await this.take(name, ask);
    try {
      return await fn(call.places);
    } finally {
      this.leave(name, call);
    }
  }

  /** Take a place: now, or once one comes free for the call. It leaves the queue when its signal aborts first. */
  private take(name: string, ask: Ask): Promise<Call<Ask>> {
    if (ask.signal?.aborted) return Promise.reject(new CallerGone());
    const named: Named<Ask> = this.names.get(name) ?? { running: new Set(), waiting: [] };
    this.names.set(name, named);
    return new Promise((resolve, reject) => {
      const call: Call<Ask> = {
        ask,
        places: null,
        go: () => {
          ask.signal?.removeEventListener('abort', gone);
          resolve(call);
        },
      };
      // With its place already, a call runs, and checks its client itself.
      const gone = () => {
        if (this.withdraw(name, named, call)) reject(new CallerGone());
      };
      ask.signal?.addEventListener('abort', gone, { once: true });
      // In line behind the calls that came before it, which take any place the rule has for them by now.
      named.waiting.push(call);
      this.fill(name, named);
      if (ask.waits === false && this.withdraw(name, named, call)) reject(this.full());
    });
  }

  /** Take a call that waits out of the line, `false` when it does not: those behind it may have waited for it alone. */
  private withdraw(name: string, named: Named<Ask>, call: Call<Ask>): boolean {
    const at = named.waiting.indexOf(call);
    if (at < 0) return false;
    named.waiting.splice(at, 1);
    this.fill(name, named);
    return true;
  }

  /** Give a call's place back. */
  private leave(name: string, call: Call<Ask>): void {
    const named = this.names.get(name);
    if (named?.running.delete(call)) this.fill(name, named);
  }

  /** Let every call that waits go which may, one after the other. */
  private fill(name: string, named: Named<Ask>): void {
    for (let next = this.next(named); next; next = this.next(named)) {
      const { call, places } = next;
      named.waiting.splice(named.waiting.indexOf(call), 1);
      call.places = places;
      if (places !== null) named.running.add(call);
      call.go();
    }
    if (named.running.size === 0 && named.waiting.length === 0) this.names.delete(name);
  }

  /**
   * The call waiting that goes next, if any may, and what the rule says of it: one that takes no place, else the one
   * whose asker has the fewest running, and that came first of those. None goes before one that came earlier and is to
   * run alone: calls that keep coming would keep it waiting. With nothing running, the first in line always may.
   */
  private next({ running, waiting }: Named<Ask>): { call: Call<Ask>; places: PlacesNow } | undefined {
    const asked = waiting.map((call) => ({ call, places: this.rule(call.ask) }));
    const passing = asked.find(({ places }) => places === null);
    if (passing) return passing;
    let next: { call: Call<Ask>; places: PlacesNow; own: number } | undefined;
    for (const { call, places } of asked) {
      const own = ownOf(running, call.ask);
      if (mayRun(running, call.ask, places) && (!next || own < next.own)) next = { call, places, own };
      if (places === 'alone') break;
    }
    return next;
  }

  private sum(of: (named: Named<Ask>) => number): number {
    let n = 0;
    for (const named of this.names.values()) n += of(named);
    return n;
  }
}

const alike = <Ask extends PlaceAsk>(running: ReadonlySet<Call<Ask>>, ask: Ask) => [...running].filter((other) => other.ask.kind === ask.kind);

/** How many of the calls running, of the kind asked for, are the asker's: none without a name. */
function ownOf<Ask extends PlaceAsk>(running: ReadonlySet<Call<Ask>>, ask: Ask): number {
  return ask.asker === undefined ? 0 : alike(running, ask).filter((other) => other.ask.asker === ask.asker).length;
}

/** Whether a call may take one of its `places` beside those that run. */
function mayRun<Ask extends PlaceAsk>(running: ReadonlySet<Call<Ask>>, ask: Ask, places: PlacesNow): boolean {
  if (places === null) return true;
  if (places === 'alone' || [...running].some((other) => other.places === 'alone')) return running.size === 0;
  return alike(running, ask).length < places && (ask.asker === undefined || ownOf(running, ask) < (ask.share ?? shareOf(places)));
}
