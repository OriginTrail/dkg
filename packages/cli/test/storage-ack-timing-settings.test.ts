import { describe, expect, it } from 'vitest';
import { resolveDaemonStorageAckTiming } from '../src/daemon/storage-ack-timing-settings.js';

const VARIABLE = 'DKG_STORAGE_ACK_HANDLER_DEADLINE_MS';

function resolve(config: Record<string, unknown>, env: Record<string, string | undefined> = {}) {
  const lines: string[] = [];
  const timing = resolveDaemonStorageAckTiming(config as any, env, line => { lines.push(line); });
  const { handlerDeadlineMs, sendTimeoutMs, maxConcurrentCollections } = timing;
  return { timing: { handlerDeadlineMs, sendTimeoutMs, maxConcurrentCollections }, lines };
}

describe('StorageACK timing settings of the daemon', () => {
  it.each([
    ['nothing', {}, {}],
    ['an empty variable', {}, { [VARIABLE]: ' ' }],
    ['an empty field', { storageAckHandlerDeadlineMs: null }, {}],
    ['only the key that counts', { storageAck: { handlerDeadlineMs: 15_000 } }, {}],
  ])('says nothing with %s set', (_name, config, env) => {
    expect(resolve(config, env)).toEqual({
      timing: { handlerDeadlineMs: 15_000, sendTimeoutMs: 20_000, maxConcurrentCollections: 1 }, lines: [],
    });
  });

  it.each(['60000', '0', '-1', '15 s', '99999999999999999999'])(
    'names the variable and keeps the timing whatever its value (%s)', (value) => {
      expect(resolve({}, { [VARIABLE]: value })).toEqual({
        timing: { handlerDeadlineMs: 15_000, sendTimeoutMs: 20_000, maxConcurrentCollections: 1 },
        lines: [`[storage-ack] ${VARIABLE} has no effect and can be removed. `
          + 'Only storageAck.handlerDeadlineMs in the config counts (in use: 15000 ms).'],
      });
    },
  );

  it.each([55_000, 0, -1, '20000'])(
    'names the old top-level field and keeps the timing whatever its value (%s)', (value) => {
      const storageAck = { sendTimeoutMs: 20_000 };
      expect(resolve({ storageAckHandlerDeadlineMs: value, storageAck })).toEqual({
        timing: { handlerDeadlineMs: 15_000, sendTimeoutMs: 20_000, maxConcurrentCollections: 1 },
        lines: ['[storage-ack] storageAckHandlerDeadlineMs has no effect and can be removed. '
          + 'Only storageAck.handlerDeadlineMs in the config counts (in use: 15000 ms).'],
      });
    },
  );

  it('names both in one line, with a configured handler that has no limit', () => {
    const { timing, lines } = resolve(
      { storageAckHandlerDeadlineMs: 55_000, storageAck: { handlerDeadlineMs: 0 } }, { [VARIABLE]: '60000' },
    );
    expect(timing.handlerDeadlineMs).toBe(0);
    expect(lines).toEqual([`[storage-ack] ${VARIABLE} and storageAckHandlerDeadlineMs have no effect and can be removed. `
      + 'Only storageAck.handlerDeadlineMs in the config counts (in use: 0, no limit).']);
  });

  it('still refuses a wrong storageAck, which the unused settings do not repair', () => {
    expect(() => resolve({ storageAckHandlerDeadlineMs: 15_000, storageAck: { handlerDeadlineMs: -1 } }, { [VARIABLE]: '15000' }))
      .toThrow(/storageAck\.handlerDeadlineMs must be a non-negative safe integer/);
    expect(() => resolve({ storageAck: { handlerDeadlineMs: 60_000, sendTimeoutMs: 30_000 } }, { [VARIABLE]: '15000' }))
      .toThrow(/storageAck\.sendTimeoutMs must be at least 5000ms greater/);
  });
});
