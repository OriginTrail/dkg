import { afterEach, beforeEach, vi } from 'vitest';
import type { Server } from 'node:http';
import type { CatchupRunner } from '../../src/catchup-runner.js';
import { daemonState } from '../../src/daemon/state.js';
import { cancelContextGraphReadinessRepeats, readinessRepeatTimers } from '../../src/daemon/context-graph-readiness-repeat.js';

interface ArmedTimer { readonly callback: () => void; readonly delayMs: number; cleared: boolean; fired: boolean }

/** Owned timers, daemon state, runners and HTTP servers for one readiness-repeat suite. */
export function readinessRepeatHarness() {
  const previousRunner = daemonState.catchupRunner;
  const originalTimers = { set: readinessRepeatTimers.set, clear: readinessRepeatTimers.clear };
  const timers: ArmedTimer[] = [];
  const servers: Server[] = [];
  const runners: CatchupRunner[] = [];
  const stops: Array<() => void> = [];
  beforeEach(() => {
    readinessRepeatTimers.set = (callback, delayMs) => {
      const timer: ArmedTimer = { callback, delayMs, cleared: false, fired: false };
      timers.push(timer);
      return timer;
    };
    readinessRepeatTimers.clear = handle => { (handle as ArmedTimer).cleared = true; };
  });
  afterEach(async () => {
    for (const stop of stops.splice(0)) stop();
    cancelContextGraphReadinessRepeats();
    readinessRepeatTimers.set = originalTimers.set;
    readinessRepeatTimers.clear = originalTimers.clear;
    timers.length = 0;
    daemonState.catchupRunner = previousRunner;
    daemonState.catchupAcceptingJobs = true;
    vi.restoreAllMocks();
    for (const runner of runners.splice(0)) await runner.close();
    for (const server of servers.splice(0)) await new Promise<void>(resolve => server.close(() => resolve()));
  });
  return { timers, servers, runners, stops,
    armed: () => timers.filter(timer => !timer.cleared && !timer.fired),
    fire(timer: ArmedTimer | undefined) {
      if (!timer) throw new Error('no repeat armed');
      timer.fired = true;
      timer.callback();
    },
  };
}
