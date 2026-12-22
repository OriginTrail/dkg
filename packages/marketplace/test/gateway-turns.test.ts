// SPDX-License-Identifier: Apache-2.0
/**
 * The gateway's turns: so many calls at once in the gateway and on a budget,
 * and at a seller as many as its quote says, or one of all the subscription's
 * when it does not say; a bounded queue per budget; both bounds refused at
 * once; and no one access key with the last of several places.
 */
import { describe, expect, it } from 'vitest';
import { CallerGone } from '../src/places.js';
import { Turns, TurnsFull, turnLimitsOf } from '../src/gateway-turns.js';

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

describe('the limits', () => {
  it('are four calls at once on a budget, five waiting and sixteen in the gateway, which grows with the first', () => {
    expect(turnLimitsOf()).toEqual({ parallelCalls: 4, waitingPerBudget: 5, calls: 16 });
    expect(turnLimitsOf({ parallelCalls: 1 })).toEqual({ parallelCalls: 1, waitingPerBudget: 5, calls: 16 });
    expect(turnLimitsOf({ parallelCalls: 16 })).toEqual({ parallelCalls: 16, waitingPerBudget: 5, calls: 32 });
    expect(turnLimitsOf({ calls: 2, waitingPerBudget: 0 })).toEqual({ parallelCalls: 4, waitingPerBudget: 0, calls: 2 });
  });
});

describe('a place in the gateway', () => {
  it('is refused at once when every one is taken, or one key asks for the last', async () => {
    const turns = new Turns({ calls: 3 });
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
    const turns = new Turns({ parallelCalls: 2, waitingPerBudget: 2 });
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
    const turns = new Turns();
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
    'is with %i at once and %i waiting for %i calls of one key, and there is one more for another, unless there is one in all', async (parallelCalls, waitingPerBudget, most) => {
      const turns = new Turns({ parallelCalls, waitingPerBudget });
      const { run, end, now } = calls();
      const mine = Array.from({ length: most }, () => send(turns, 'budget', 'mine', run));
      await expect(send(turns, 'budget', 'mine', run)).rejects.toMatchObject({ scope: 'budget' });
      if (parallelCalls + waitingPerBudget > 1) mine.push(send(turns, 'budget', 'theirs', run));
      await now();
      for (let i = 0; i < mine.length; i++) await end();
      expect(await Promise.all(mine)).toEqual(mine.map(() => 'done'));
    });

  it('counts a call that waits for something else among those of its budget, and leaves the places to others', async () => {
    const turns = new Turns({ parallelCalls: 1, waitingPerBudget: 0 });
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
    const turns = new Turns({ parallelCalls: 1 });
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
  const route = (parallelCalls?: number, seller = 7n) => ({ seller, peerId: 'peer', pricePerUnit: 1n, ...(parallelCalls === undefined ? {} : { parallelCalls }) });
  /** One call a key, so only the seller's places bound them. */
  const send = (turns: Turns, run: () => Promise<string>, services: string[], parallelCalls?: number, seller?: bigint) =>
    services.map((service, i) => turns.atSeller(route(parallelCalls, seller), 'subscription', service, key(`key ${i}`), run));

  it('is one of as many as its quote says, for each service', async () => {
    const turns = new Turns();
    const { run, end, now } = calls();
    const sent = [...send(turns, run, ['a', 'a', 'a', 'a'], 3), ...send(turns, run, ['b'], 3)];
    expect([await now(), turns.waiting]).toEqual([4, 1]);
    for (let i = 0; i < 5; i++) await end();
    await Promise.all(sent);
  });

  it('is the only one, over every service, when its quote does not say; another seller has its own', async () => {
    const turns = new Turns();
    const { run, end, now } = calls();
    const sent = [...send(turns, run, ['a', 'b', 'a']), ...send(turns, run, ['a'], undefined, 8n)];
    expect([await now(), turns.waiting]).toEqual([2, 2]);
    for (let i = 0; i < 4; i++) await end();
    await Promise.all(sent);
  });
});
