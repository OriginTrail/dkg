import { PriorityAdmissionQueue, type PriorityAdmissionAcquireOptions } from '../../src/sync/priority-admission-queue.js';

export const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

export function queueOptions(
  payload: string,
  priority: number,
  overrides: Partial<PriorityAdmissionAcquireOptions<string>> = {},
): PriorityAdmissionAcquireOptions<string> {
  return {
    payload,
    ownerKey: payload,
    lane: 'durable',
    priority,
    priorityClass: priority >= 2_000 ? 'elevated' : 'default',
    queueLimit: 8,
    agingThresholdMs: 10,
    createBusyError: (reason) => new Error(reason),
    createDisplacedError: () => new Error('displaced'),
    ...overrides,
  };
}

/** Mutable clock and one capacity owner for deterministic queue schedules. */
export function priorityAdmissionHarness(capacity = 1) {
  const state = { now: 0, running: 0, enabled: false, starts: [] as string[] };
  const queue = new PriorityAdmissionQueue<string>({
    now: () => state.now,
    canRun: () => state.enabled && state.running < capacity,
    claim: entry => {
      state.running += 1;
      state.starts.push(entry.payload);
      return () => { state.running -= 1; };
    },
  });
  return { state, queue };
}
