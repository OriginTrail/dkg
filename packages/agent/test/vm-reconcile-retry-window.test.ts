// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it, vi } from 'vitest';
import { VmReconcileRetryWindow } from '../src/internal/vm-reconcile-retry-window.js';

afterEach(() => vi.useRealTimers());

describe('the window in which a graph is asked again', () => {
  function useClockAt(now: number): void {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
  }
  /** One pass of the graph that met an interruption: whether it is inside its window. */
  function interruptedPass(window: VmReconcileRetryWindow, graph: string, succeeded = false): boolean {
    const inside = window.interrupted(graph);
    window.passEnded(graph, succeeded);
    return inside;
  }

  it('opens with the first interrupted pass and runs out after its length', () => {
    useClockAt(1_000_000);
    const window = new VmReconcileRetryWindow(8, 10_000);
    expect(interruptedPass(window, 'graph')).toBe(true);
    vi.setSystemTime(1_000_000 + 9_999);
    expect(interruptedPass(window, 'graph')).toBe(true);
    vi.setSystemTime(1_000_000 + 10_000);
    expect(interruptedPass(window, 'graph')).toBe(false);
    // Run out, it stays so for as long as the graph's passes are interrupted.
    vi.setSystemTime(1_000_000 + 1_000_000);
    expect(interruptedPass(window, 'graph')).toBe(false);
  });

  it('closes with a pass that succeeded without meeting an interruption, and with no other', () => {
    useClockAt(1_000_000);
    const window = new VmReconcileRetryWindow(8, 10_000);
    expect(interruptedPass(window, 'graph')).toBe(true);
    vi.setSystemTime(1_000_000 + 60_000);
    expect(interruptedPass(window, 'graph')).toBe(false);

    // A pass that succeeded although it met one, and a pass that failed for
    // another reason: neither shows the node's RPC admission open again.
    expect(interruptedPass(window, 'graph', true)).toBe(false);
    window.passEnded('graph', false);
    expect(interruptedPass(window, 'graph')).toBe(false);

    window.passEnded('graph', true);
    expect(interruptedPass(window, 'graph')).toBe(true);
    vi.setSystemTime(1_000_000 + 60_000 + 9_999);
    expect(interruptedPass(window, 'graph')).toBe(true);
  });

  it('is kept per graph', () => {
    useClockAt(1_000_000);
    const window = new VmReconcileRetryWindow(8, 10_000);
    expect(interruptedPass(window, 'first')).toBe(true);
    vi.setSystemTime(1_000_000 + 10_000);
    expect(interruptedPass(window, 'second')).toBe(true);
    expect(interruptedPass(window, 'first')).toBe(false);
    // Another graph's pass that got through closes nothing of this one's.
    window.passEnded('second', true);
    expect(interruptedPass(window, 'first')).toBe(false);
  });

  it('remembers a bounded number of graphs and forgets the window that opened first', () => {
    useClockAt(1_000_000);
    const window = new VmReconcileRetryWindow(2, 10_000);
    expect(interruptedPass(window, 'first')).toBe(true);
    expect(interruptedPass(window, 'second')).toBe(true);
    vi.setSystemTime(1_000_000 + 10_000);
    expect(interruptedPass(window, 'second')).toBe(false);
    // A third graph takes the place of the first, which then starts anew.
    expect(interruptedPass(window, 'third')).toBe(true);
    expect(interruptedPass(window, 'second')).toBe(false);
    expect(interruptedPass(window, 'first')).toBe(true);
  });
});
