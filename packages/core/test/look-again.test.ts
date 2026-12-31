import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LOOK_AGAIN_AFTER_MS,
  LOOK_AGAIN_MAX_WAITING,
  LOOK_AGAIN_MAX_WAITING_BYTES,
  LOOK_AGAIN_MAX_WAITING_PER_SENDER,
  LookAgain,
} from '../src/index.js';

describe('LookAgain', () => {
  let looks: LookAgain;
  let askedAt: number[];

  beforeEach(() => {
    vi.useFakeTimers();
    looks = new LookAgain();
    askedAt = [];
  });
  afterEach(() => { vi.useRealTimers(); });

  /** A look that says `true` ("not yet") until `visibleAfterMs` have passed. */
  function wait(key: string, visibleAfterMs: number, bytes = 1, sender = key): Promise<boolean> {
    const start = Date.now();
    return looks.until({
      key, sender, bytes, answer: true, notYet: (answer) => answer,
      look: async () => {
        askedAt.push(Date.now() - start);
        return Date.now() - start < visibleAfterMs;
      },
    });
  }

  it.each([[300, [500]], [900, [500, 1_000]], [1_900, [500, 1_000, 2_000]]])(
    'finds what becomes visible after %i ms and then stops', async (visibleAfterMs, expected) => {
      const done = wait('a', visibleAfterMs);
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(done).resolves.toBe(false);
      expect(askedAt).toEqual(expected);
      expect(looks.size).toBe(0);
    });

  it('gives up after the last look', async () => {
    const done = wait('a', Infinity);
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(done).resolves.toBe(true);
    expect(askedAt).toEqual(LOOK_AGAIN_AFTER_MS);
  });

  it('does not ask at all about an answer that is final', async () => {
    const look = vi.fn(async () => true);
    await expect(looks.until({ key: 'a', sender: 'a', bytes: 1, answer: false, notYet: (answer) => answer, look })).resolves.toBe(false);
    expect(look).not.toHaveBeenCalled();
  });

  it('takes a message once, and no more than there is room for', async () => {
    const waiting = Array.from({ length: LOOK_AGAIN_MAX_WAITING }, (_, i) => wait(`k${i}`, Infinity));
    expect(looks.has('k0')).toBe(true);
    await expect(wait('k0', 0)).resolves.toBe(true);
    await expect(wait('one more', 0)).resolves.toBe(true);
    expect(askedAt).toEqual([]);
    await vi.advanceTimersByTimeAsync(2_000);
    await Promise.all(waiting);
    expect(askedAt).toHaveLength(3 * LOOK_AGAIN_MAX_WAITING);

    const large = wait('large', Infinity, LOOK_AGAIN_MAX_WAITING_BYTES);
    await expect(wait('small', 0)).resolves.toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    await large;
    expect(looks.size).toBe(0);
  });

  it('leaves places for others when one sender announces a lot', async () => {
    const many = Array.from({ length: LOOK_AGAIN_MAX_WAITING }, (_, i) => wait(`k${i}`, Infinity, 1, 'one'));
    expect(looks.size).toBe(LOOK_AGAIN_MAX_WAITING_PER_SENDER);
    const other = wait('other', 300, 1, 'another');
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(other).resolves.toBe(false);
    await Promise.all(many);
    // Its places are free again afterwards.
    const later = wait('later', 300, 1, 'one');
    await vi.advanceTimersByTimeAsync(500);
    await expect(later).resolves.toBe(false);
  });

  it('counts messages without a sender as those of one', async () => {
    const until = (key: string) => looks.until({ key, sender: undefined, bytes: 1, answer: true, notYet: (answer) => answer, look: async () => true });
    const many = Array.from({ length: LOOK_AGAIN_MAX_WAITING }, (_, i) => until(`k${i}`));
    expect(looks.size).toBe(LOOK_AGAIN_MAX_WAITING_PER_SENDER);
    await vi.advanceTimersByTimeAsync(2_000);
    await Promise.all(many);
  });

  it('frees the place of a look that fails', async () => {
    const failing = looks.until({ key: 'a', sender: 'a', bytes: 1, answer: true, notYet: (answer) => answer, look: async () => { throw new Error('no answer'); } });
    const outcome = expect(failing).rejects.toThrow('no answer');
    await vi.advanceTimersByTimeAsync(500);
    await outcome;
    expect(looks.size).toBe(0);
  });

  it('ends the waits at once when closed, and waits for a look that already runs', async () => {
    let answerLook!: () => void;
    const running = looks.until({
      key: 'running', sender: 'a', bytes: 1, answer: true, notYet: (answer) => answer,
      look: () => new Promise<boolean>((resolve) => { answerLook = () => resolve(true); }),
    });
    await vi.advanceTimersByTimeAsync(500);
    const pausing = wait('pausing', 0);
    let closed = false;
    const closing = looks.close().then(() => { closed = true; });
    await expect(pausing).resolves.toBe(true);
    expect(closed).toBe(false);
    answerLook();
    await closing;
    await expect(running).resolves.toBe(true);
    await expect(wait('later', 0)).resolves.toBe(true);
    expect(askedAt).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('tells a look that runs at closing to end, and keeps the last answer', async () => {
    const running = looks.until({
      key: 'running', sender: 'a', bytes: 1, answer: 'not yet', notYet: (answer) => answer === 'not yet',
      // Like a request that waits for its turn: it ends only by the signal.
      look: (signal) => new Promise<string>((_resolve, reject) => { signal.addEventListener('abort', () => reject(signal.reason)); }),
    });
    await vi.advanceTimersByTimeAsync(500);
    await looks.close();
    await expect(running).resolves.toBe('not yet');
  });
});
