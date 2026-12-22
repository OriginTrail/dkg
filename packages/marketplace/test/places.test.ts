// SPDX-License-Identifier: Apache-2.0
/**
 * Places: so many calls at once under a name, as the newest call says, and the
 * rest in line, or refused where none may wait; one asker never holds the last
 * of several places; a freed place goes to the asker with the fewest running;
 * a call whose client goes away leaves the line; and a call that fails gives
 * its place back.
 */
import { describe, expect, it } from 'vitest';
import { CallerGone, Places, shareOf, type PlaceAsk } from '../src/places.js';

class Full extends Error {}

/** Calls on `places` that run until they are ended, each by its label, in `started` in the order they began. */
function harness(places = new Places(() => new Full())) {
  const started: string[] = [];
  const ends = new Map<string, (failure?: Error) => void>();
  const run = (label: string, ask: PlaceAsk, name = 'budget') => places.run(name, ask, () => new Promise<string>((resolve, reject) => {
    started.push(label);
    ends.set(label, (failure) => (failure ? reject(failure) : resolve(label)));
  }));
  /** Time for the calls with a place to begin. */
  const begun = () => new Promise((resolve) => setImmediate(resolve));
  /** End a call, and let those it makes room for begin. */
  const end = async (label: string, failure?: Error) => {
    ends.get(label)!(failure);
    await begun();
  };
  return { places, started, run, begun, end };
}

describe('places', () => {
  it('run as many calls at once as there are, and the rest in the order they came', async () => {
    const { places, started, run, begun, end } = harness();
    const calls = ['a', 'b', 'c', 'd'].map((label) => run(label, { places: 2 }));
    await begun();
    expect([started, places.running, places.waiting]).toEqual([['a', 'b'], 2, 2]);
    await end('b');
    expect([started, places.running, places.waiting]).toEqual([['a', 'b', 'c'], 2, 1]);
    await end('a');
    expect(started).toEqual(['a', 'b', 'c', 'd']);
    await end('c');
    await end('d');
    expect(await Promise.all(calls)).toEqual(['a', 'b', 'c', 'd']);
    expect([places.running, places.waiting]).toEqual([0, 0]);
  });

  it('are counted by name, and a name nobody uses is forgotten', async () => {
    const { places, started, run, begun, end } = harness();
    const calls = [run('here', { places: 1 }), run('there', { places: 1 }, 'other budget'), run('next', { places: 1 })];
    await begun();
    expect([started, places.running, places.waiting]).toEqual([['here', 'there'], 2, 1]);
    for (const label of ['here', 'there', 'next']) await end(label);
    await Promise.all(calls);
    expect((places as unknown as { names: Map<string, unknown> }).names.size).toBe(0);
  });

  it('refuse a call that does not wait at once, when none is free for it', async () => {
    const { places, started, run, begun, end } = harness();
    const calls = [run('a', { places: 1, waits: false }), run('b', { places: 1 })];
    await begun();
    await expect(run('c', { places: 1, waits: false })).rejects.toBeInstanceOf(Full);
    expect([started, places.waiting]).toEqual([['a'], 1]);
    await end('a');
    await end('b');
    await Promise.all(calls);
    expect(started).toEqual(['a', 'b']);
  });

  it('keep the last of several from one asker, or more of them where its share is less', async () => {
    const { places, started, run, begun, end } = harness();
    const ask = (asker: string) => ({ places: 3, asker });
    const mine = [1, 2, 3].map((n) => run(`mine ${n}`, ask('mine')));
    await begun();
    // Two of the three run, and the third waits, though its place is free. Another asker's call takes it at once.
    expect([started, places.waiting]).toEqual([['mine 1', 'mine 2'], 1]);
    const theirs = run('theirs', ask('theirs'));
    await begun();
    expect(started.at(-1)).toBe('theirs');
    const less = { places: 3, share: 1, asker: 'mine' };
    const others = [run('other 1', less, 'another budget'), run('other 2', less, 'another budget')];
    await begun();
    expect(started.at(-1)).toBe('other 1');
    for (const label of ['mine 1', 'mine 2', 'theirs', 'mine 3', 'other 1', 'other 2']) await end(label);
    await Promise.all([...mine, theirs, ...others]);
    expect(places.running).toBe(0);
  });

  it("are as many as the newest call says, for the calls that wait too: they go first when there are more, and wait on when there are fewer", async () => {
    const { places, started, run, begun, end } = harness();
    const calls = [run('a', { places: 2 }), run('b', { places: 2 }), run('waits', { places: 2 })];
    await begun();
    expect(started).toEqual(['a', 'b']);
    calls.push(run('c', { places: 3 }));
    await begun();
    // The third place goes to the call that waited for one of two, and the one that said there are three waits.
    expect([started, places.waiting]).toEqual([['a', 'b', 'waits'], 1]);
    calls.push(run('d', { places: 1 }));
    await end('a');
    await end('b');
    expect([started.length, places.waiting]).toEqual([3, 2]);
    await end('waits');
    expect(started.at(-1)).toBe('c');
    await end('c');
    await end('d');
    await Promise.all(calls);
    expect([places.running, places.waiting]).toEqual([0, 0]);
  });

  it('let one asker have the only one', async () => {
    expect([shareOf(1), shareOf(2), shareOf(4), shareOf(16)]).toEqual([1, 1, 3, 15]);
    const { started, run, begun, end } = harness();
    const calls = [run('a', { places: 1, asker: 'mine' }), run('b', { places: 1, asker: 'mine' })];
    await begun();
    await end('a');
    await end('b');
    await Promise.all(calls);
    expect(started).toEqual(['a', 'b']);
  });

  it('go to the asker with the fewest running when one comes free, first come among equals', async () => {
    const { started, run, begun, end } = harness();
    const ask = (asker: string) => ({ places: 4, asker });
    const calls = [
      run('mine 1', ask('mine')), run('mine 2', ask('mine')), run('mine 3', ask('mine')), run('theirs 1', ask('theirs')),
      run('mine 4', ask('mine')), run('theirs 2', ask('theirs')), run('third 1', ask('third')),
    ];
    await begun();
    expect(started).toEqual(['mine 1', 'mine 2', 'mine 3', 'theirs 1']);
    // Of those waiting, the third asker has none running, though it came last.
    await end('mine 1');
    expect(started.at(-1)).toBe('third 1');
    await end('mine 2');
    // One each now but for theirs, which came later than mine's fourth.
    expect(started.at(-1)).toBe('mine 4');
    await end('mine 3');
    expect(started.at(-1)).toBe('theirs 2');
    for (const label of ['theirs 1', 'third 1', 'mine 4', 'theirs 2']) await end(label);
    await Promise.all(calls);
  });

  it('are left in line by a call whose client goes away, and never taken by one whose client had gone', async () => {
    const { places, started, run, begun, end } = harness();
    const client = new AbortController();
    const first = run('a', { places: 1 });
    await begun();
    const leaving = run('b', { places: 1, signal: client.signal });
    const last = run('c', { places: 1 });
    client.abort();
    await expect(leaving).rejects.toBeInstanceOf(CallerGone);
    expect(places.waiting).toBe(1);
    await expect(run('gone', { places: 9, signal: AbortSignal.abort() })).rejects.toBeInstanceOf(CallerGone);
    await end('a');
    await end('c');
    await Promise.all([first, last]);
    expect([started, places.running]).toEqual([['a', 'c'], 0]);
  });

  it('are kept by a call whose client goes away once it runs, and given back by one that fails', async () => {
    const { started, run, begun, end } = harness();
    const client = new AbortController();
    const first = run('a', { places: 1 });
    await begun();
    const second = run('b', { places: 1, signal: client.signal });
    const third = run('c', { places: 1 });
    await end('a');
    client.abort();
    await first;
    expect(started).toEqual(['a', 'b']);
    const failed = expect(second).rejects.toThrow('the seller went away');
    await end('b', new Error('the seller went away'));
    await failed;
    await end('c');
    expect(await third).toBe('c');
  });
});
