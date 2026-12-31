import { describe, it, expect, vi } from 'vitest';
import { ContextGraphSettlementCoordinator } from '../src/context-graph-settlement-coordinator.js';
import { BoundedRepeatLifecycle } from '../src/bounded-repeat-lifecycle.js';

const waitForTurn = async ({ settlement }: { settlement: Promise<unknown> }) => {
  await settlement.catch(() => undefined);
  return { joined: false } as const;
};
const project = () => ({ proven: false, retry: 'later' } as const);

describe('readiness work ownership', () => {
  it('serializes different callers and shares the projected proof without losing the catch-up value', async () => {
    const owner = new ContextGraphSettlementCoordinator();
    let finish!: () => void;
    const held = new Promise<void>(resolve => { finish = resolve; });
    const first = owner.run({ contextGraphId: 'cg', callerAgentAddress: 'alice',
      attempt: async () => { await held; return 42; }, project: () => ({ proven: true }), join: waitForTurn });
    const own = vi.fn(async () => 99);
    const joined = owner.run({ contextGraphId: 'cg', callerAgentAddress: 'bob', attempt: own, project,
      join: async ({ settlement }) => ({ joined: true, value: (await settlement).proven ? 7 : 0 }) });
    finish();
    expect(await first).toBe(42);
    expect(await joined).toBe(7);
    expect(own).not.toHaveBeenCalled();
    expect(await owner.run({ contextGraphId: 'cg', callerAgentAddress: 'bob', attempt: own, project, join: waitForTurn })).toBe(99);
  });
  it('releases a synchronously thrown attempt and lets the next caller make its own proof', async () => {
    const owner = new ContextGraphSettlementCoordinator();
    const first = owner.run({ contextGraphId: 'cg', callerAgentAddress: 'alice',
      attempt: () => { throw new Error('store unavailable'); }, project, join: waitForTurn });
    const next = owner.run({ contextGraphId: 'cg', callerAgentAddress: 'bob',
      attempt: async () => 'fresh', project, join: waitForTurn });
    await expect(first).rejects.toThrow('store unavailable');
    expect(await next).toBe('fresh');
  });
  it('does not let a retired timer start more work or retire its replacement twice', () => {
    const callbacks: Array<() => void> = [];
    const clear = vi.fn(), end = vi.fn(), work = vi.fn();
    const owner = new BoundedRepeatLifecycle([15, 30], { set: callback => { callbacks.push(callback); return callbacks.length; }, clear }, end);
    expect(owner.arm(work)).toBe(true);
    expect(owner.takeArmed()).toBe(true);
    owner.beginAttempt();
    expect(owner.arm(work)).toBe(true);
    owner.cancel(); owner.cancel();
    callbacks[1]!();
    expect(work).not.toHaveBeenCalled();
    expect(end).toHaveBeenCalledOnce();
    expect(clear).toHaveBeenCalledTimes(2);
    expect(owner.arm(work)).toBe(false);
  });
});
