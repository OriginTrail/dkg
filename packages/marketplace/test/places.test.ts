// SPDX-License-Identifier: Apache-2.0
/**
 * Places: so many calls at once under a name, as its rule says each time one
 * comes free, and the rest in line, or refused where none may wait; places
 * apart for each kind of call, and calls that run alone or need no place; one
 * asker never holds the last of several places; a freed place goes to the
 * asker with the fewest running; a call whose client goes away leaves the
 * line; and a call that fails gives its place back.
 */
import { describe, expect, it } from 'vitest';
import { CallerGone, Places, shareOf, type PlaceAsk, type PlacesNow } from '../src/places.js';

class Full extends Error {}

/** Calls that run until they are ended, each by its label, in `started` in the order they began, under a rule the test may change. */
function harness(there: PlacesNow | Record<string, PlacesNow> = 1) {
  const rule = { there };
  const now = ({ kind }: PlaceAsk) => (rule.there !== null && typeof rule.there === 'object' ? rule.there[kind!]! : rule.there);
  const places = new Places(now, () => new Full());
  const started: string[] = [];
  /** What each call was told as it began. */
  const told = new Map<string, PlacesNow>();
  const ends = new Map<string, (failure?: Error) => void>();
  const run = (label: string, ask: PlaceAsk = {}, name = 'budget') => places.run(name, ask, (given) => new Promise<string>((resolve, reject) => {
    started.push(label);
    told.set(label, given);
    ends.set(label, (failure) => (failure ? reject(failure) : resolve(label)));
  }));
  /** Time for the calls with a place to begin. */
  const begun = () => new Promise((resolve) => setImmediate(resolve));
  /** End a call, and let those it makes room for begin. */
  const end = async (label: string, failure?: Error) => {
    ends.get(label)!(failure);
    await begun();
  };
  return { rule, places, started, told, run, begun, end };
}

describe('places', () => {
  it('run as many calls at once as there are, and the rest in the order they came', async () => {
    const { places, started, run, begun, end } = harness(2);
    const calls = ['a', 'b', 'c', 'd'].map((label) => run(label));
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
    const calls = [run('here'), run('there', {}, 'other budget'), run('next')];
    await begun();
    expect([started, places.running, places.waiting]).toEqual([['here', 'there'], 2, 1]);
    for (const label of ['here', 'there', 'next']) await end(label);
    await Promise.all(calls);
    expect((places as unknown as { names: Map<string, unknown> }).names.size).toBe(0);
  });

  it('refuse a call that does not wait at once, when none is free for it', async () => {
    const { places, started, run, begun, end } = harness();
    const calls = [run('a', { waits: false }), run('b')];
    await begun();
    await expect(run('c', { waits: false })).rejects.toBeInstanceOf(Full);
    expect([started, places.waiting]).toEqual([['a'], 1]);
    await end('a');
    await end('b');
    await Promise.all(calls);
    expect(started).toEqual(['a', 'b']);
  });

  it('keep the last of several from one asker, or more of them where its share is less', async () => {
    const { places, started, run, begun, end } = harness(3);
    const mine = [1, 2, 3].map((n) => run(`mine ${n}`, { asker: 'mine' }));
    await begun();
    // Two of the three run, and the third waits, though its place is free. Another asker's call takes it at once.
    expect([started, places.waiting]).toEqual([['mine 1', 'mine 2'], 1]);
    const theirs = run('theirs', { asker: 'theirs' });
    await begun();
    expect(started.at(-1)).toBe('theirs');
    const less = { share: 1, asker: 'mine' };
    const others = [run('other 1', less, 'another budget'), run('other 2', less, 'another budget')];
    await begun();
    expect(started.at(-1)).toBe('other 1');
    for (const label of ['mine 1', 'mine 2', 'theirs', 'mine 3', 'other 1', 'other 2']) await end(label);
    await Promise.all([...mine, theirs, ...others]);
    expect(places.running).toBe(0);
  });

  it('are as many as the rule says when one comes free, for the calls that wait, whether another comes or not', async () => {
    const { rule, places, started, told, run, begun, end } = harness(2);
    const calls = ['a', 'b', 'c', 'd', 'e'].map((label) => run(label));
    await begun();
    expect([started, places.waiting]).toEqual([['a', 'b'], 3]);
    // More: no call comes, and the place `a` gives back lets every one go that now may.
    rule.there = 3;
    await end('a');
    expect([started, places.waiting]).toEqual([['a', 'b', 'c', 'd'], 1]);
    // One more place still: it goes to the call that waited, not to the one that comes.
    rule.there = 4;
    calls.push(run('f'));
    await begun();
    expect([started.at(-1), told.get('e'), places.waiting]).toEqual(['e', 4, 1]);
    // Fewer: those that run go on, and the next begins only once fewer than that do.
    rule.there = 1;
    for (const label of ['b', 'c', 'd']) await end(label);
    expect([started.length, places.waiting]).toEqual([5, 1]);
    await end('e');
    expect([started.at(-1), told.get('f')]).toEqual(['f', 1]);
    await end('f');
    await Promise.all(calls);
    expect([places.running, places.waiting]).toEqual([0, 0]);
  });

  it('let one asker have the only one', async () => {
    expect([shareOf(1), shareOf(2), shareOf(4), shareOf(16)]).toEqual([1, 1, 3, 15]);
    const { started, run, begun, end } = harness();
    const calls = [run('a', { asker: 'mine' }), run('b', { asker: 'mine' })];
    await begun();
    await end('a');
    await end('b');
    await Promise.all(calls);
    expect(started).toEqual(['a', 'b']);
  });

  it('go to the asker with the fewest running when one comes free, first come among equals', async () => {
    const { started, run, begun, end } = harness(4);
    const calls = ['mine 1', 'mine 2', 'mine 3', 'theirs 1', 'mine 4', 'theirs 2', 'third 1'].map((label) => run(label, { asker: label.split(' ')[0] }));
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
    const first = run('a');
    await begun();
    const leaving = run('b', { signal: client.signal });
    const last = run('c');
    client.abort();
    await expect(leaving).rejects.toBeInstanceOf(CallerGone);
    expect(places.waiting).toBe(1);
    await expect(run('gone', { signal: AbortSignal.abort() }, 'free budget')).rejects.toBeInstanceOf(CallerGone);
    await end('a');
    await end('c');
    await Promise.all([first, last]);
    expect([started, places.running]).toEqual([['a', 'c'], 0]);
  });

  it('are kept by a call whose client goes away once it runs, and given back by one that fails', async () => {
    const { started, run, begun, end } = harness();
    const client = new AbortController();
    const first = run('a');
    await begun();
    const second = run('b', { signal: client.signal });
    const third = run('c');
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

describe('places of several kinds', () => {
  const of = (kind: string) => ({ kind });

  it('are so many for each kind, whatever runs of another', async () => {
    const { started, run, begun, end } = harness({ a: 2, b: 1 });
    const calls = ['a1', 'a2', 'a3', 'b1', 'b2'].map((label) => run(label, of(label[0]!)));
    await begun();
    expect(started).toEqual(['a1', 'a2', 'b1']);
    await end('b1');
    expect(started.at(-1)).toBe('b2');
    await end('a1');
    expect(started.at(-1)).toBe('a3');
    for (const label of ['a2', 'a3', 'b2']) await end(label);
    await Promise.all(calls);
  });

  it('are left to a call that is to run alone once every other ended, and none passes it or runs beside it', async () => {
    const { places, started, told, run, begun, end } = harness({ a: 2, b: 2, x: 'alone' });
    const calls = ['a1', 'b1', 'x1', 'a2', 'x2', 'b2'].map((label) => run(label, of(label[0]!)));
    await begun();
    // There is a place for `a2` and one for `b2`, but they came after `x1`.
    expect([started, places.waiting]).toEqual([['a1', 'b1'], 4]);
    await end('a1');
    expect(started).toEqual(['a1', 'b1']);
    await end('b1');
    expect([started.at(-1), told.get('x1'), places.running]).toEqual(['x1', 'alone', 1]);
    await end('x1');
    // The next in line, and not `b2`, which came after another that is to run alone.
    expect([started.at(-1), places.running]).toEqual(['a2', 1]);
    await end('a2');
    expect([started.at(-1), places.running]).toEqual(['x2', 1]);
    await end('x2');
    expect(started.at(-1)).toBe('b2');
    await end('b2');
    await Promise.all(calls);
  });

  it('go to the calls behind one that was to run alone, once its client goes away', async () => {
    const { places, started, run, begun, end } = harness({ a: 2, x: 'alone' });
    const client = new AbortController();
    const first = run('a1', of('a'));
    const leaving = run('x1', { kind: 'x', signal: client.signal });
    const last = run('a2', of('a'));
    await begun();
    expect([started, places.waiting]).toEqual([['a1'], 2]);
    client.abort();
    await expect(leaving).rejects.toBeInstanceOf(CallerGone);
    await begun();
    expect([started, places.waiting]).toEqual([['a1', 'a2'], 0]);
    await end('a1');
    await end('a2');
    await Promise.all([first, last]);
  });

  it('are what the rule says by then for a call that waited while it said something else', async () => {
    const { rule, started, told, run, begun, end } = harness({ a: 1, x: 'alone' });
    const calls = ['a1', 'x1', 'x2', 'a2'].map((label) => run(label, of(label[0]!)));
    await begun();
    expect(started).toEqual(['a1']);
    // Both kinds have places now: no call waits for another kind's any more.
    rule.there = { a: 2, x: 2 };
    calls.push(run('a3', of('a')));
    await begun();
    expect(started).toEqual(['a1', 'x1', 'x2', 'a2']);
    expect([told.get('x1'), told.get('a2')]).toEqual([2, 2]);
    // And a call that waited for a place of its kind is to run alone.
    rule.there = { a: 'alone', x: 2 };
    for (const label of ['a1', 'a2', 'x1']) await end(label);
    expect(started).toHaveLength(4);
    await end('x2');
    expect([started.at(-1), told.get('a3')]).toEqual(['a3', 'alone']);
    await end('a3');
    await Promise.all(calls);
  });

  it('are not taken by a call that needs none: it goes at once, past any that wait, and is told so', async () => {
    const { rule, places, started, told, run, begun, end } = harness({ a: 1, x: 'alone', p: null });
    const calls = ['a1', 'x1', 'p1', 'a2'].map((label) => run(label, of(label[0]!)));
    await begun();
    expect([started, told.get('p1'), places.running, places.waiting]).toEqual([['a1', 'p1'], null, 1, 2]);
    // One that waited, and needs none by now, goes when a place comes free, before the call it waited behind.
    rule.there = { a: null, x: 'alone', p: null };
    await end('a1');
    expect(started).toEqual(['a1', 'p1', 'a2', 'x1']);
    expect([told.get('a2'), told.get('x1'), places.running]).toEqual([null, 'alone', 1]);
    for (const label of ['p1', 'a2', 'x1']) await end(label);
    await Promise.all(calls);
    expect((places as unknown as { names: Map<string, unknown> }).names.size).toBe(0);
  });

  it.each([1, 2, 3, 4, 5, 6])('are kept as the rule says, and none is left waiting with nothing running, whatever comes, ends, leaves or changes (%i)', async (seed) => {
    let state = seed;
    const random = (below: number) => {
      state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
      return Math.floor((state / 2_147_483_648) * below);
    };
    const KINDS = ['a', 'b', 'c'];
    const said = (): PlacesNow => ([1, 2, 3, 'alone', 'alone', null] as const)[random(6)]!;
    const now = (): Record<string, PlacesNow> => Object.fromEntries(KINDS.map((kind) => [kind, said()]));
    const { rule, places, started, told, run, begun, end } = harness(now());
    const [open, clients, done] = [new Set<string>(), new Map<string, AbortController>(), [] as Promise<unknown>[]];
    const running = () => started.filter((label) => open.has(label));
    let gone = 0;
    for (let step = 0; step < 300; step++) {
      const before = started.length;
      const what = random(10);
      if (what < 5 && open.size < 12) {
        const [label, client] = [`${KINDS[random(3)]!}${step}`, new AbortController()];
        open.add(label);
        clients.set(label, client);
        done.push(run(label, { kind: label[0], asker: `key ${random(3)}`, signal: client.signal }).catch((err: unknown) => {
          expect(err).toBeInstanceOf(CallerGone);
          gone++;
        }));
      } else if (what < 8 && running().length) {
        const label = running()[random(running().length)]!;
        open.delete(label);
        await end(label);
      } else if (what === 8) {
        const waiting = [...open].filter((label) => !started.includes(label));
        const label = waiting[random(waiting.length)];
        if (label) {
          open.delete(label);
          clients.get(label)!.abort();
        }
      } else {
        rule.there = now();
      }
      await begun();
      const placed = running().filter((label) => told.get(label) !== null);
      expect(places.running).toBe(placed.length);
      // Nothing waits for a place that nothing is there to give back.
      if (placed.length === 0) expect(places.waiting).toBe(0);
      if (placed.some((label) => told.get(label) === 'alone')) expect(placed).toHaveLength(1);
      for (const label of started.slice(before)) {
        const given = told.get(label)!;
        expect(given).toBe((rule.there as Record<string, PlacesNow>)[label[0]!]);
        if (typeof given === 'number') expect(placed.filter((other) => other[0] === label[0]).length).toBeLessThanOrEqual(given);
      }
    }
    // Every one that is left ends, and with it whatever waited for it.
    while (open.size) {
      const [label] = running();
      open.delete(label!);
      await end(label!);
    }
    await Promise.all(done);
    expect([places.running, places.waiting, started.length + gone]).toEqual([0, 0, done.length]);
  });
});
