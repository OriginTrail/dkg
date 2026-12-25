import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startWriteAnswerDeadline, withWriteAnswerClock, writeAnswerTimeLeftMs } from '../src/write-answer-deadline.js';

describe('the one deadline of the waits inside a write request', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'] }); });
  afterEach(() => { vi.useRealTimers(); });

  it('says how much the waits before left, also deep in the request\'s async work', async () => {
    await withWriteAnswerClock(new EventEmitter(), async () => {
      expect(writeAnswerTimeLeftMs()).toBeUndefined();
      startWriteAnswerDeadline(25_000);
      await Promise.resolve();
      vi.advanceTimersByTime(20_000);
      // A second preflight of the same request does not start the clock again.
      startWriteAnswerDeadline(25_000);
      expect(await Promise.resolve().then(writeAnswerTimeLeftMs)).toBe(5_000);
      vi.advanceTimersByTime(6_000);
      expect(writeAnswerTimeLeftMs()).toBe(0);
    });
  });

  it('keeps the requests apart, and does nothing outside of one', async () => {
    startWriteAnswerDeadline(25_000);
    expect(writeAnswerTimeLeftMs()).toBeUndefined();
    const left = await Promise.all([10_000, 20_000].map((withinMs) => withWriteAnswerClock({}, async () => {
      startWriteAnswerDeadline(withinMs);
      await Promise.resolve();
      return writeAnswerTimeLeftMs();
    })));
    expect(left).toEqual([10_000, 20_000]);
  });

  it('no longer limits the work a request left behind once its response is closed', async () => {
    const response = new EventEmitter();
    await withWriteAnswerClock(response, async () => {
      startWriteAnswerDeadline(25_000);
      response.emit('close');
      expect(writeAnswerTimeLeftMs()).toBeUndefined();
    });
  });
});
