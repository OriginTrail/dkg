// SPDX-License-Identifier: Apache-2.0
import { describe, expect, it } from 'vitest';
import { resolveStorageAckTiming, STORAGE_ACK_TIMING_SAFETY_MARGIN_MS } from '../src/storage-ack-timing.js';

describe('storage ACK timer resolution', () => {
  it('uses the environment, configured handler and legacy fallback in order, preserving zero', () => {
    const input = { handlerDeadlineMs: 600_000, maxConcurrentCollections: 3 };
    expect(resolveStorageAckTiming(input, 'ack', { fallbackHandlerDeadlineMs: 500, environmentDeadline: ' 0 ' }).handlerDeadlineMs).toBe(0);
    const timing = resolveStorageAckTiming(input, 'ack', { fallbackHandlerDeadlineMs: 500, environmentDeadline: ' ' });
    expect(timing.handlerDeadlineMs).toBe(600_000);
    expect(timing.sendTimeoutMs).toBeGreaterThanOrEqual(600_000 + STORAGE_ACK_TIMING_SAFETY_MARGIN_MS);
    expect(timing.maxConcurrentCollections).toBe(3);
    expect(resolveStorageAckTiming({}, 'ack', { fallbackHandlerDeadlineMs: 500 }).handlerDeadlineMs).toBe(500);
  });

  it('retains a resolved in-process copy and treats persisted configuration as raw input', () => {
    const timing = resolveStorageAckTiming({ handlerDeadlineMs: 400 });
    expect(resolveStorageAckTiming({ ...timing }, 'ack', { environmentDeadline: '0' })).toEqual(timing);
    const persisted = JSON.parse(JSON.stringify(timing));
    expect(resolveStorageAckTiming(persisted, 'ack', { fallbackHandlerDeadlineMs: 700, environmentDeadline: '0' }).handlerDeadlineMs).toBe(0);
    expect(() => resolveStorageAckTiming({ ...timing, sendTimeoutMs: 1 })).toThrow(/sendTimeoutMs/);
  });

  it.each(['handlerDeadlineMs', 'sendTimeoutMs', 'maxConcurrentCollections'] as const)(
    'rejects an incomplete resolved handoff missing %s before applying the environment', (field) => {
      const timing = { ...resolveStorageAckTiming() };
      Reflect.deleteProperty(timing, field);
      expect(() => resolveStorageAckTiming(timing, 'ack', { environmentDeadline: '0' }))
        .toThrow(/requires all resolved timing values/);
    },
  );

  it('validates the sender against the environment before accepting a fallback', () => {
    expect(() => resolveStorageAckTiming({ sendTimeoutMs: 20_000 }, 'storageAck', { fallbackHandlerDeadlineMs: 0, environmentDeadline: '65000' })).toThrow(/sendTimeoutMs/);
    expect(() => resolveStorageAckTiming(undefined, 'storageAck', { fallbackHandlerDeadlineMs: 0, environmentDeadline: '-1' })).toThrow(/DKG_STORAGE_ACK_HANDLER_DEADLINE_MS/);
  });

  it('rejects a timer overflow including the derived safety margin', () => {
    const max = 2_147_483_647;
    expect(() => resolveStorageAckTiming(undefined, 'storageAck', { fallbackHandlerDeadlineMs: 0, environmentDeadline: String(max + 1) })).toThrow(/handlerDeadlineMs exceeds the timer limit/);
    expect(() => resolveStorageAckTiming(undefined, 'storageAck', { fallbackHandlerDeadlineMs: max - 4999 })).toThrow(/sendTimeoutMs exceeds the timer limit/);
    expect(() => resolveStorageAckTiming({ sendTimeoutMs: max + 1, handlerDeadlineMs: 0 })).toThrow(/sendTimeoutMs exceeds the timer limit/);
    expect(resolveStorageAckTiming(undefined, 'storageAck', { fallbackHandlerDeadlineMs: max - 5000 }).sendTimeoutMs).toBe(max);
  });

  it('returns the stock 15s handler deadline and 20s send timeout when unset', () => {
    expect(resolveStorageAckTiming()).toMatchObject({
      handlerDeadlineMs: 15_000,
      sendTimeoutMs: 20_000,
      maxConcurrentCollections: 1,
    });
  });

  it('validates the top-level fallback with the configured sender and concurrency', () => {
    expect(resolveStorageAckTiming({ maxConcurrentCollections: 3 }, 'storageAck', { fallbackHandlerDeadlineMs: 55_000 })).toMatchObject({
      handlerDeadlineMs: 55_000, sendTimeoutMs: 60_000, maxConcurrentCollections: 3,
    });
    expect(() => resolveStorageAckTiming({ sendTimeoutMs: 20_000 }, 'storageAck', { fallbackHandlerDeadlineMs: 55_000 })).toThrow(/sendTimeoutMs/);
    expect(() => resolveStorageAckTiming(undefined, 'storageAck', { fallbackHandlerDeadlineMs: -1 })).toThrow(/handlerDeadlineMs/);
    expect(resolveStorageAckTiming({ handlerDeadlineMs: 0 }, 'storageAck', { fallbackHandlerDeadlineMs: 40_000 }).handlerDeadlineMs).toBe(0);
  });

  it('normalizes a raised handler-only deadline by preserving the 5s send margin', () => {
    expect(resolveStorageAckTiming({ handlerDeadlineMs: 55_000 })).toMatchObject({
      handlerDeadlineMs: 55_000,
      sendTimeoutMs: 60_000,
      maxConcurrentCollections: 1,
    });
  });

  it('allows handlerDeadlineMs: 0 to disable the handler deadline', () => {
    expect(resolveStorageAckTiming({ handlerDeadlineMs: 0 })).toMatchObject({
      handlerDeadlineMs: 0,
      sendTimeoutMs: 20_000,
      maxConcurrentCollections: 1,
    });
    expect(resolveStorageAckTiming({ handlerDeadlineMs: 0, sendTimeoutMs: 10_000 })).toMatchObject({
      handlerDeadlineMs: 0,
      sendTimeoutMs: 10_000,
      maxConcurrentCollections: 1,
    });
  });

  it('defaults ACK collection concurrency to one and accepts an explicit positive limit', () => {
    expect(resolveStorageAckTiming({ maxConcurrentCollections: 4 }).maxConcurrentCollections).toBe(4);
    expect(() => resolveStorageAckTiming({ maxConcurrentCollections: 0 })).toThrow(
      /storageAck\.maxConcurrentCollections must be a positive safe integer/,
    );
  });

  it('rejects explicitly misaligned handler/send pairs', () => {
    expect(() => resolveStorageAckTiming({
      handlerDeadlineMs: 60_000,
      sendTimeoutMs: 30_000,
    })).toThrow(/storageAck\.sendTimeoutMs must be at least 5000ms greater/);
  });

  it('rejects negative handler deadline disables', () => {
    expect(() => resolveStorageAckTiming({
      handlerDeadlineMs: -1,
    })).toThrow(/storageAck\.handlerDeadlineMs must be a non-negative safe integer/);
  });

  it('rejects malformed storageAck blocks instead of silently defaulting', () => {
    expect(() => resolveStorageAckTiming('60000' as any)).toThrow(/storageAck must be an object/);
  });
});
