// SPDX-License-Identifier: Apache-2.0
/**
 * The gateway's turns: so many calls at once in the gateway and on a budget,
 * and at a seller as many as its quote says by then, or one of all the
 * subscription's when it does not say, which none of the others runs beside; a
 * bounded queue per budget; both bounds refused at once; and no one access key
 * with the last of several places.
 */
import { describe, expect, it, vi } from 'vitest';
import { CallerGone, type PlacesNow } from '../src/places.js';
import { Turns, TurnsFull, turnLimitsOf, type SellerAsk, type TurnLimits } from '../src/gateway-turns.js';

/** Calls that run until `end()`, and how many run now. */
function calls() {
  const ends: Array<() => void> = [];
  let running = 0;
  const run = async () => {
    running++;
    await new Promise<void>((resolve) => { ends.push(resolve); });
    running--;
    return 'done';
  };
  /** How many run, once those with a place had time to begin. */
  const now = async () => {
    await new Promise((resolve) => setImmediate(resolve));
    return running;
  };
  /** End the call that began first of those running. */
  const end = async () => {
    ends.shift()!();
    await now();
  };
  return { run, end, now };
}
const key = (keyId: string, signal?: AbortSignal) => ({ keyId, signal });
/** Turns whose sellers run one call at a time for each service, where it matters. */
const turnsWith = (limits: Partial<TurnLimits> = {}) => new Turns(limits, () => 1);

describe('the limits', () => {
  it('are four calls at once on a budget, five waiting and sixteen in the gateway, which grows with the first', () => {
    expect(turnLimitsOf()).toEqual({ parallelCalls: 4, waitingPerKey: 5, calls: 16 });
    expect(turnLimitsOf({ parallelCalls: 1 })).toEqual({ parallelCalls: 1, waitingPerKey: 5, calls: 16 });
    expect(turnLimitsOf({ parallelCalls: 16 })).toEqual({ parallelCalls: 16, waitingPerKey: 5, calls: 32 });
    expect(turnLimitsOf({ calls: 2, waitingPerKey: 0 })).toEqual({ parallelCalls: 4, waitingPerKey: 0, calls: 2 });
  });
});

describe('a place in the gateway', () => {
  it('is refused at once when every one is taken, or one key asks for the last', async () => {
    const turns = turnsWith({ calls: 3 });
    const { run, end, now } = calls();
    const mine = [turns.inGateway(key('mine'), run), turns.inGateway(key('mine'), run)];
    await expect(turns.inGateway(key('mine'), run)).rejects.toMatchObject({ scope: 'gateway' });
    const theirs = turns.inGateway(key('theirs'), run);
    await expect(turns.inGateway(key('third'), run)).rejects.toBeInstanceOf(TurnsFull);
    await now();
    expect(turns.size).toBe(3);
    for (let i = 0; i < 3; i++) await end();
    await Promise.all([...mine, theirs]);
    expect(turns.size).toBe(0);
  });
});

describe('a place on a budget', () => {
  /** A call as the gateway makes it: among its budget's calls, then with a place on it. */
  const send = (turns: Turns, budget: string, keyId: string, run: () => Promise<string>) =>
    turns.forBudget(budget, key(keyId), () => turns.onBudget(budget, key(keyId), run));

  it('is one of so many, with a bounded number waiting, and none of another budget', async () => {
    const turns = turnsWith({ parallelCalls: 2, waitingPerKey: 2 });
    const { run, end, now } = calls();
    const taken = ['a', 'b', 'c', 'd'].map((k) => send(turns, 'budget', k, run));
    expect([await now(), turns.waiting]).toEqual([2, 2]);
    await expect(send(turns, 'budget', 'e', run)).rejects.toMatchObject({ scope: 'budget' });
    taken.push(send(turns, 'other budget', 'a', run));
    expect(await now()).toBe(3);
    for (let i = 0; i < 5; i++) await end();
    expect(await Promise.all(taken)).toEqual(Array(5).fill('done'));
    expect(turns.waiting).toBe(0);
  });

  it('is never the last of four for one key: three of its calls run and four wait, and another key runs at once', async () => {
    const turns = turnsWith();
    const { run, end, now } = calls();
    const mine = Array.from({ length: 7 }, () => send(turns, 'budget', 'mine', run));
    expect([await now(), turns.waiting]).toEqual([3, 4]);
    await expect(send(turns, 'budget', 'mine', run)).rejects.toMatchObject({ scope: 'budget' });
    const theirs = send(turns, 'budget', 'theirs', run);
    expect(await now()).toBe(4);
    for (let i = 0; i < 8; i++) await end();
    await Promise.all([...mine, theirs]);
  });

  it.each([[4, 5, 7], [16, 5, 19], [2, 5, 5], [1, 5, 5], [1, 1, 1], [1, 0, 1], [2, 0, 1]])(
    'is with %i at once and %i waiting for %i calls of one key, and there is one more for another, unless there is one in all', async (parallelCalls, waitingPerKey, most) => {
      const turns = turnsWith({ parallelCalls, waitingPerKey });
      const { run, end, now } = calls();
      const mine = Array.from({ length: most }, () => send(turns, 'budget', 'mine', run));
      await expect(send(turns, 'budget', 'mine', run)).rejects.toMatchObject({ scope: 'budget' });
      if (parallelCalls + waitingPerKey > 1) mine.push(send(turns, 'budget', 'theirs', run));
      await now();
      for (let i = 0; i < mine.length; i++) await end();
      expect(await Promise.all(mine)).toEqual(mine.map(() => 'done'));
    });

  it('counts a call that waits for something else among those of its budget, and leaves the places to others', async () => {
    const turns = turnsWith({ parallelCalls: 1, waitingPerKey: 0 });
    const { run, end, now } = calls();
    const first = turns.forBudget('budget', key('mine'), run);
    // It is all the calls this budget may have, though its one place is free.
    await expect(send(turns, 'budget', 'theirs', run)).rejects.toMatchObject({ scope: 'budget' });
    const second = turns.onBudget('budget', key('theirs'), run);
    expect(await now()).toBe(2);
    await end();
    await end();
    await Promise.all([first, second]);
  });

  it('is left in line by a call whose client goes away', async () => {
    const turns = turnsWith({ parallelCalls: 1 });
    const { run, end, now } = calls();
    const first = turns.onBudget('budget', key('mine'), run);
    await now();
    const client = new AbortController();
    const leaving = turns.onBudget('budget', key('mine', client.signal), run);
    client.abort();
    await expect(leaving).rejects.toBeInstanceOf(CallerGone);
    expect(turns.waiting).toBe(0);
    await end();
    await first;
  });
});

describe('a place at a seller', () => {
  /** Turns at sellers whose quotes say this of each service now: `'alone'` where one does not say. */
  function setUp(quoted: Record<string, PlacesNow>) {
    const placesAt = vi.fn(({ serviceId }: SellerAsk) => quoted[serviceId]!);
    const turns = new Turns(undefined, placesAt);
    /** Which services' calls run, in the order they began. */
    const running: string[] = [];
    const ends: Array<() => void> = [];
    let keys = 0;
    /** One call a key, so only the seller's places bound them. */
    const send = (serviceId: string, { seller = 7n, subscriptionId = 'subscription' } = {}) => turns.atSeller({
      route: { seller, peerId: 'peer', pricePerUnit: 1n }, subscriptionId, serviceId, epoch: 1, needs: {}, ...key(`key ${keys++}`),
    }, async (places) => {
      running.push(serviceId);
      await new Promise<void>((resolve) => { ends.push(resolve); });
      return places;
    });
    /** Which run once those with a place had time to begin, by their services. */
    const now = async () => {
      await new Promise((resolve) => setImmediate(resolve));
      return running.join('');
    };
    /** End the call that began first of those running. */
    const end = () => {
      running.shift();
      ends.shift()!();
      return now();
    };
    return { turns, quoted, placesAt, send, now, end };
  }

  it('is one of as many as its quote says, for each service', async () => {
    const { turns, send, now, end } = setUp({ a: 3, b: 3 });
    const sent = ['a', 'a', 'a', 'a', 'b'].map((service) => send(service));
    expect([await now(), turns.waiting]).toEqual(['aaab', 1]);
    for (let i = 0; i < 5; i++) await end();
    expect(await Promise.all(sent)).toEqual([3, 3, 3, 3, 3]);
  });

  it('is the only one, over every service, when its quote does not say; another seller, and another subscription, has its own', async () => {
    const { turns, send, now, end } = setUp({ a: 'alone', b: 'alone' });
    const sent = [send('a'), send('b'), send('a'), send('a', { seller: 8n }), send('b', { subscriptionId: 'the next' })];
    expect([await now(), turns.waiting]).toEqual(['aab', 2]);
    for (let i = 0; i < 5; i++) await end();
    await Promise.all(sent);
  });

  it("is waited for until the seller's calls of every service ended, when its own quote does not say and theirs do", async () => {
    // As while a seller changes release: the quote kept for one service is from before, the other's from after.
    const { turns, send, now, end } = setUp({ a: 3, b: 'alone' });
    const sent = [send('a'), send('a'), send('b')];
    expect([await now(), turns.waiting]).toEqual(['aa', 1]);
    // Another seller's go out meanwhile. One that comes later for the same seller does not pass the one that waits.
    sent.push(send('b', { seller: 8n }), send('a'));
    expect([await now(), turns.waiting]).toEqual(['aab', 2]);
    expect(await end()).toBe('ab');
    expect(await end()).toBe('bb');
    expect(turns.waiting).toBe(1);
    // Nothing goes beside it either.
    expect(await end()).toBe('b');
    expect(await end()).toBe('a');
    await end();
    expect(await Promise.all(sent)).toEqual([3, 3, 'alone', 'alone', 3]);
  });

  it('is given by what the quote says then, for calls that waited under another, though no other call comes', async () => {
    const { turns, quoted, placesAt, send, now, end } = setUp({ a: 3 });
    const sent = Array.from({ length: 6 }, () => send('a'));
    expect([await now(), turns.waiting]).toEqual(['aaa', 3]);
    // The seller takes fewer now: the calls that waited for one of three wait until one runs, and then for none.
    quoted.a = 1;
    expect(await end()).toBe('aa');
    expect(await end()).toBe('a');
    expect([await end(), turns.waiting]).toEqual(['a', 2]);
    quoted.a = 2;
    expect([await end(), turns.waiting]).toEqual(['aa', 0]);
    await end();
    await end();
    expect(await Promise.all(sent)).toEqual([3, 3, 3, 1, 2, 2]);
    // It is asked of the call that waits: its route, service, epoch and needs.
    expect(placesAt).toHaveBeenLastCalledWith(expect.objectContaining({
      route: { seller: 7n, peerId: 'peer', pricePerUnit: 1n }, serviceId: 'a', epoch: 1, needs: {}, keyId: 'key 5',
    }));
  });

  it('is not taken by a call whose route no longer stands, which is told so at once', async () => {
    const { turns, quoted, send, now, end } = setUp({ a: 1, b: null });
    const sent = [send('a'), send('a'), send('b')];
    expect([await now(), turns.waiting]).toEqual(['ab', 1]);
    quoted.a = null;
    expect([await end(), turns.waiting]).toEqual(['ba', 0]);
    await end();
    await end();
    expect(await Promise.all(sent)).toEqual([1, null, null]);
  });
});
