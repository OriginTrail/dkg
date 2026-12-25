// SPDX-License-Identifier: Apache-2.0

/** Per publisher of a node: how many publishes of each asset run now. */
const running = new WeakMap<object, Map<string, number>>();

/**
 * Run a publish that leaves no job while it waits for its transaction. It
 * takes the lifecycle lock of the asset only to record the result, so this is
 * how others can tell that the result is still to come.
 */
export async function whileVmPublishRuns<T>(publisher: object, lifecycleKey: string, publish: () => Promise<T>): Promise<T> {
  const counts = running.get(publisher) ?? new Map<string, number>();
  running.set(publisher, counts);
  counts.set(lifecycleKey, (counts.get(lifecycleKey) ?? 0) + 1);
  try {
    return await publish();
  } finally {
    const left = counts.get(lifecycleKey)! - 1;
    if (left > 0) counts.set(lifecycleKey, left);
    else counts.delete(lifecycleKey);
  }
}

export function isVmPublishRunning(publisher: object, lifecycleKey: string): boolean {
  return running.get(publisher)?.has(lifecycleKey) ?? false;
}
