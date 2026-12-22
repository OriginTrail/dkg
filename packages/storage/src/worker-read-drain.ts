// SPDX-License-Identifier: Apache-2.0

/** Keep the caller's admission slot until each posted read replies or its worker exits. */
export type WorkerReadOptions = { trackWorkerRead?: (completion: Promise<void>) => void };

export async function withWorkerReadDrain<T>(read: (options: WorkerReadOptions) => Promise<T>): Promise<T> {
  const pending: Promise<void>[] = [];
  try {
    return await read({ trackWorkerRead: completion => { pending.push(completion); } });
  } finally {
    await Promise.all(pending);
  }
}
