import { describe, expect, it, vi } from 'vitest';
import { captureRpcActivityObserver, notifyRpcActivity, withRpcActivityObserver } from '../src/rpc-activity-observer.js';
import {
  activeRpcRequestContext, bindActiveRpcRequestScope, withDetachedRpcRequestContext,
  withOwnedRpcRequestContext, withRpcRequestContext, withRpcRequestTimeout,
} from '../src/rpc-request-transport.js';

describe('RPC activity belongs to its issuing operation', () => {
  it('survives nested deadlines without entering the request policy', async () => {
    const observer = vi.fn();
    await withRpcActivityObserver(observer, () => withRpcRequestContext({ requestClass: 'background' }, () =>
      withRpcRequestTimeout(1_000, 'outer', () => withRpcRequestTimeout(500, 'inner', async () => {
        await Promise.resolve();
        expect(captureRpcActivityObserver()).toBe(observer);
        expect(activeRpcRequestContext()).not.toHaveProperty('onProgress');
        expect(activeRpcRequestContext().requestClass).toBe('background');
      })),
    ));
    expect(captureRpcActivityObserver()).toBeUndefined();
  });

  it('keeps explicit clear through nested request and deadline scopes, then restores the parent', async () => {
    const observer = vi.fn();
    await withRpcActivityObserver(observer, async () => {
      await withRpcRequestContext({ onProgress: null }, () => withRpcRequestContext({}, () =>
        withRpcRequestTimeout(500, 'cleared', async () => {
          await Promise.resolve();
          expect(captureRpcActivityObserver()).toBeUndefined();
        }),
      ));
      expect(captureRpcActivityObserver()).toBe(observer);
    });
  });

  it.each(['owned', 'detached'] as const)('does not lend a caller observer to %s work', async (kind) => {
    const observer = vi.fn();
    await withRpcActivityObserver(observer, async () => {
      const work = async () => {
        await Promise.resolve();
        expect(captureRpcActivityObserver()).toBeUndefined();
        await withRpcRequestTimeout(500, 'owner deadline', async () => {
          expect(captureRpcActivityObserver()).toBeUndefined();
        });
      };
      if (kind === 'owned') await withOwnedRpcRequestContext({}, work);
      else await withDetachedRpcRequestContext('background', work);
      expect(captureRpcActivityObserver()).toBe(observer);
    });
  });

  it('binds delayed issuer work without taking the dispatcher caller observer', async () => {
    const issuer = vi.fn(), dispatcher = vi.fn();
    const queued = withRpcActivityObserver(issuer, () => bindActiveRpcRequestScope(async () => {
      await Promise.resolve();
      notifyRpcActivity(captureRpcActivityObserver(), activeRpcRequestContext().signal);
    }));
    await withRpcActivityObserver(dispatcher, queued);
    expect(issuer).toHaveBeenCalledOnce();
    expect(dispatcher).not.toHaveBeenCalled();
  });
});
