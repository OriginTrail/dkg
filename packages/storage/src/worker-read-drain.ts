// SPDX-License-Identifier: Apache-2.0
/** Explicit parent-thread ownership. Only queries passed this tracker hold the caller's slot. */
export type WorkerReadDrain = () => () => void;

export async function withWorkerReadDrain<T>(read: (track: WorkerReadDrain) => Promise<T>): Promise<T> {
  const pending: Promise<void>[] = [];
  let open = true;
  try {
    return await read(() => {
      if (!open) throw new Error('Worker read drain is closed');
      let retire!: () => void;
      pending.push(new Promise<void>(resolve => { retire = resolve; }));
      return retire;
    });
  } finally {
    open = false;
    await Promise.all(pending);
  }
}
