import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LOOK_AGAIN_AFTER_MS,
  LOOK_AGAIN_MAX_WAITING,
  LOOK_AGAIN_MAX_WAITING_BYTES,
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
  function wait(key: string, visibleAfterMs: number, bytes = 1): Promise<boolean> {
    const start = Date.now();
    return looks.until({
      key, bytes, answer: true, notYet: (answer) => answer,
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
    await expect(looks.until({ key: 'a', bytes: 1, answer: false, notYet: (answer) => answer, look })).resolves.toBe(false);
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

  it('frees the place of a look that fails', async () => {
    const failing = looks.until({ key: 'a', bytes: 1, answer: true, notYet: (answer) => answer, look: async () => { throw new Error('no answer'); } });
    const outcome = expect(failing).rejects.toThrow('no answer');
    await vi.advanceTimersByTimeAsync(500);
    await outcome;
    expect(looks.size).toBe(0);
  });

  it('ends the waits at once when closed, and waits for a look that already runs', async () => {
    let answerLook!: () => void;
    const running = looks.until({
      key: 'running', bytes: 1, answer: true, notYet: (answer) => answer,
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
});
