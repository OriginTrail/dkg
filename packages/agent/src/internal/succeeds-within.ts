// SPDX-License-Identifier: Apache-2.0

/** Did `work` succeed within this time? It is not stopped when it did not. */
export async function succeedsWithin(work: Promise<unknown>, limitMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<boolean>((resolve) => { timer = setTimeout(resolve, limitMs, false); });
  try {
    return await Promise.race([work.then(() => true, () => false), limit]);
  } finally {
    clearTimeout(timer);
  }
}
