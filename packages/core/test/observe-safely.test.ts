// SPDX-License-Identifier: Apache-2.0
/* oxlint-disable unicorn/no-thenable -- Exercise hostile PromiseLike observers at the isolation boundary. */
import { describe, expect, it, vi } from 'vitest';
import { observeSafely } from '../src/observe-safely.js';

describe('observeSafely', () => {
  it('calls immediately, accepts scalar results and does not await a pending observer', () => {
    const calls: string[] = [];
    observeSafely(() => { calls.push('called'); return new Promise(() => {}); });
    calls.push('returned');
    expect(calls).toEqual(['called', 'returned']);
    for (const value of [null, undefined, 0, false, 'text', {}, { then: 4 }]) {
      expect(() => observeSafely(() => value)).not.toThrow();
    }
    expect(() => observeSafely(undefined)).not.toThrow();
  });

  it('isolates synchronous failures including a throwing then accessor', () => {
    expect(() => observeSafely(() => { throw new Error('observer'); })).not.toThrow();
    expect(() => observeSafely(() => ({ get then() { throw new Error('accessor'); } }))).not.toThrow();
  });

  it('consumes rejected promises and both object and callable thenables', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      const error = new Error('rejected');
      observeSafely(() => Promise.reject(error));
      const then = (_resolve: unknown, reject: (reason: unknown) => void) => reject(error);
      observeSafely(() => ({ then }));
      observeSafely(() => Object.assign(() => undefined, { then }));
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });
});
