import { describe, expect, it, vi } from 'vitest';
import { settleWorkspaceSenderKeyReceive } from '../src/workspace-sender-key-receive.js';

describe('SWM Sender Key settlement', () => {
  const failed = (error: unknown) => ({ applied: false as const, retryable: true, reason: String(error) });
  it.each([true, false])('settles an encrypted apply with accepted=%s', async applied => {
    const plaintext = new Uint8Array([1, 2]);
    const settle = vi.fn(async () => {});
    const outcome = applied ? { applied: true as const } : { applied: false as const, retryable: false, reason: 'refused' };
    expect(await settleWorkspaceSenderKeyReceive(async register => {
      expect(register({ plaintext, settle })).toBe(plaintext);
      return outcome;
    }, failed)).toBe(outcome);
    expect(settle).toHaveBeenCalledExactlyOnceWith(applied);
  });
  it('keeps legacy byte-only decryptors and plaintext paths compatible', async () => {
    const plaintext = new Uint8Array([1]);
    expect(await settleWorkspaceSenderKeyReceive(async register => {
      expect(register(plaintext)).toBe(plaintext);
      return { applied: true };
    }, failed)).toEqual({ applied: true });
    expect(await settleWorkspaceSenderKeyReceive(async () => ({ applied: true }), failed))
      .toEqual({ applied: true });
  });
  it('releases a decrypted message on an unexpected apply exception', async () => {
    const settle = vi.fn(async () => {});
    expect(await settleWorkspaceSenderKeyReceive(async register => {
      register({ plaintext: new Uint8Array(), settle });
      throw new Error('apply failed');
    }, failed)).toMatchObject({ applied: false, retryable: true, reason: 'Error: apply failed' });
    expect(settle).toHaveBeenCalledExactlyOnceWith(false);
  });
  it('does not report successful delivery when receive-state persistence fails', async () => {
    const settle = vi.fn(async () => { throw new Error('disk failed'); });
    expect(await settleWorkspaceSenderKeyReceive(async register => {
      register({ plaintext: new Uint8Array(), settle });
      return { applied: true };
    }, failed)).toMatchObject({ applied: false, retryable: true, reason: 'Error: disk failed' });
    expect(settle).toHaveBeenCalledExactlyOnceWith(true);
  });
});
