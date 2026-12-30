// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { resolveStorageAckTiming, STORAGE_ACK_TIMING_SAFETY_MARGIN_MS } from '../src/storage-ack-timing.js';

describe('storage ACK timer resolution', () => {
  it('uses the environment, configured handler and legacy fallback in order, preserving zero', () => {
    const input = { handlerDeadlineMs: 600_000, maxConcurrentCollections: 3 };
    expect(resolveStorageAckTiming(input, 'ack', 500, ' 0 ').handlerDeadlineMs).toBe(0);
    const timing = resolveStorageAckTiming(input, 'ack', 500, ' ');
    expect(timing.handlerDeadlineMs).toBe(600_000);
    expect(timing.sendTimeoutMs).toBeGreaterThanOrEqual(600_000 + STORAGE_ACK_TIMING_SAFETY_MARGIN_MS);
    expect(timing.maxConcurrentCollections).toBe(3);
    expect(resolveStorageAckTiming({}, 'ack', 500).handlerDeadlineMs).toBe(500);
  });

  it('retains a resolved in-process copy and treats persisted configuration as raw input', () => {
    const timing = resolveStorageAckTiming({ handlerDeadlineMs: 400 });
    expect(resolveStorageAckTiming({ ...timing }, 'ack', 700, '0')).toEqual(timing);
    expect(resolveStorageAckTiming(JSON.parse(JSON.stringify(timing)), 'ack', 700, '0').handlerDeadlineMs).toBe(0);
    expect(() => resolveStorageAckTiming({ ...timing, sendTimeoutMs: undefined })).toThrow(/all resolved timing values/);
  });

  it('rejects invalid overrides, insufficient margins and timers that would overflow', () => {
    expect(() => resolveStorageAckTiming({}, 'ack', 500, '-1')).toThrow(/non-negative/);
    expect(() => resolveStorageAckTiming({ sendTimeoutMs: 100 }, 'ack', 100)).toThrow(/greater than/);
    expect(() => resolveStorageAckTiming({ handlerDeadlineMs: 2 ** 31 })).toThrow(/handlerDeadlineMs exceeds/);
    expect(() => resolveStorageAckTiming({ sendTimeoutMs: 2 ** 31 })).toThrow(/sendTimeoutMs exceeds/);
  });
});
