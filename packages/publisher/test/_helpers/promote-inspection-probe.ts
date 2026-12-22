// SPDX-License-Identifier: Apache-2.0
import type { PromoteRecordInspection } from '../../src/async-promote-queue-types.js';

/** Observe the real lock callback. Assertions belong outside the best-effort observer. */
export function probeInspections(queue: object, writeFailure?: Error) {
  type Internal = {
    withMutationLock<T>(op: string, fn: () => Promise<T>): Promise<T>;
    writeJob(): Promise<void>;
  };
  const target = queue as Internal;
  const lock = target.withMutationLock.bind(target);
  let held = false;
  let entered = false;
  const seen: { record: PromoteRecordInspection; held: boolean }[] = [];
  target.withMutationLock = (op, fn) => lock(op, async () => {
    held = entered = true;
    try { return await fn(); } finally { held = false; }
  });
  if (writeFailure) target.writeJob = async () => { throw writeFailure; };
  return {
    seen, get entered() { return entered; },
    observe(record: PromoteRecordInspection) { seen.push({ record, held }); },
  };
}
