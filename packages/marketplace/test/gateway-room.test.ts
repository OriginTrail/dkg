// SPDX-License-Identifier: Apache-2.0
/**
 * Room for one more call in an amount that calls at once share: a call short
 * only of what the calls running hold waits for one of them to end and looks
 * again, with one that ended while it looked counted too; one that would not
 * fit without them is told so at once; and calls look one at a time.
 */
import { describe, expect, it } from 'vitest';
import { Room } from '../src/gateway-room.js';
import { CallerGone } from '../src/places.js';

const soon = () => new Promise((resolve) => setImmediate(resolve));

/** A budget of `left`, of which a call takes its most and gives back what it did not use. */
function budget(left: bigint) {
  const room = new Room();
  const state = { left, looks: 0 };
  const lacking = (most: bigint) => async () => {
    state.looks++;
    const lacks = most - state.left;
    await soon();
    return lacks;
  };
  return {
    room, state, lacking,
    has: (most: bigint, signal?: AbortSignal) => room.has('budget', signal, lacking(most)),
    /** A call that runs, at its most until it ends at `cost`. */
    take(most: bigint) {
      state.left -= most;
      const ends = room.hold('budget', most);
      return (cost: bigint) => {
        state.left += most - cost;
        ends();
      };
    },
  };
}

describe('room for a call', () => {
  it('is there when nothing is lacking, and not when more is than the calls running hold', async () => {
    const { has, take, state } = budget(100n);
    expect(await has(100n)).toBe(true);
    // None running: what is lacking is lacking for good.
    expect(await has(101n)).toBe(false);
    const end = take(60n);
    expect(await has(40n)).toBe(true);
    // Short of 61, of which the one running could give back 60 at most.
    expect(await has(101n)).toBe(false);
    expect(state.looks).toBe(4);
    end(0n);
  });

  it('comes when a call running ends, and is looked for again each time one does', async () => {
    const { has, take, state } = budget(100n);
    const [first, second] = [take(50n), take(50n)];
    let found: boolean | null | undefined;
    const waiting = has(60n).then((there) => { found = there; });
    await soon();
    await soon();
    expect([state.looks, found]).toEqual([1, undefined]);
    // The first cost 30: the 20 left are not enough, and the second may still give back 50.
    first(30n);
    await soon();
    await soon();
    expect([state.looks, found]).toEqual([2, undefined]);
    second(10n);
    await waiting;
    expect([state.looks, found, state.left]).toEqual([3, true, 60n]);
  });

  it('does not come when the last of them leaves too little', async () => {
    const { has, take, state } = budget(100n);
    const end = take(100n);
    const waiting = has(60n);
    await soon();
    await soon();
    end(50n);
    expect(await waiting).toBe(false);
    expect(state.looks).toBe(2);
  });

  it('is looked for again when a call ended while it looked, without waiting for another', async () => {
    const { room, take, state } = budget(100n);
    const end = take(100n);
    let looks = 0;
    const found = await room.has('budget', undefined, async () => {
      const lacks = 50n - state.left;
      // The only call running ends after the look read the balance, and before it answered.
      if (looks++ === 0) end(10n);
      await soon();
      return lacks;
    });
    expect([found, looks]).toEqual([true, 2]);
  });

  it('is no longer waited for, once a call ends, by one that wants none any more', async () => {
    const { room, take, lacking, state } = budget(100n);
    const [first, second] = [take(50n), take(50n)];
    let wants = true;
    const waiting = room.has('budget', undefined, async () => (wants ? lacking(60n)() : null));
    await soon();
    await soon();
    wants = false;
    // 40 more is lacking, which the second may still give back.
    first(30n);
    expect([await waiting, state.looks]).toEqual([null, 1]);
    second(0n);
  });

  it('is no longer waited for once the call\'s client goes away', async () => {
    const { has, take } = budget(100n);
    const end = take(100n);
    const client = new AbortController();
    const waiting = has(50n, client.signal);
    await soon();
    await soon();
    client.abort();
    await expect(waiting).rejects.toBeInstanceOf(CallerGone);
    // Gone before it waits: the same.
    await expect(has(50n, AbortSignal.abort())).rejects.toBeInstanceOf(CallerGone);
    end(0n);
    expect(await has(50n)).toBe(true);
  });

  it('is looked for by one call at a time, so two never count on the same', async () => {
    const { room, take, has } = budget(100n);
    const order: string[] = [];
    const letIn = (label: string, most: bigint) => room.alone('budget', undefined, async () => {
      if (!(await has(most))) return null;
      order.push(label);
      return take(most);
    });
    const [large, small] = [letIn('large', 90n), letIn('small', 20n)];
    const endLarge = (await large)!;
    await soon();
    await soon();
    expect(order).toEqual(['large']);
    endLarge(5n);
    (await small)!(20n);
    expect(order).toEqual(['large', 'small']);
  });
});
