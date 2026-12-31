// SPDX-License-Identifier: Apache-2.0
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';

// Only the build gate uses this bootstrap. Import the actual compiled worker in
// the thread so module resolution, evaluation and the first RPC are all tested.
if (!isMainThread && workerData?.catchupPackageCheck) {
  await import(workerData.catchupPackageCheck);
  parentPort.postMessage({ type: 'package-loaded' });
}

// #3094 observed up to 14.2 s before the first invocation even with an online
// thread. Allow a cold module graph twice that time. A stuck thread and a
// loaded worker that never asks for its input each retain a short deadline.
export async function checkCatchupWorker(entry, { onlineMs = 10_000, importMs = 30_000, rpcMs = 10_000 } = {}) {
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  const worker = new Worker(new URL(import.meta.url), { workerData: { catchupPackageCheck: entry.href } });
  let timer;
  try {
    return await new Promise((resolve, reject) => {
      let stage = 'startup';
      let online;
      let loaded;
      const arm = (phase, limit) => {
        stage = phase;
        clearTimeout(timer);
        timer = setTimeout(() => reject(new Error(
          `Packaged catch-up worker timed out during ${stage} after ${elapsed()} ms (phase limit ${limit} ms)`,
        )), limit);
      };
      arm('startup', onlineMs);
      worker.once('error', reject);
      worker.once('exit', code => reject(new Error(
        `Packaged catch-up worker exited during ${stage} before prepareCatchup (code ${code})`,
      )));
      worker.once('online', () => {
        online = elapsed();
        arm('module import', importMs);
      });
      worker.on('message', message => {
        if (stage === 'module import' && message?.type === 'package-loaded') {
          loaded = elapsed();
          arm('first invocation', rpcMs);
          worker.postMessage({
            type: 'run', runId: 1,
            request: { contextGraphId: 'package-boundary-smoke', includeSharedMemory: true },
          });
          return;
        }
        if (stage !== 'first invocation' || message?.type !== 'invoke' || message.method !== 'prepareCatchup') {
          reject(new Error(`Packaged catch-up worker sent an unexpected message during ${stage}`));
          return;
        }
        resolve({ onlineMs: online, importMs: loaded - online, firstInvocationMs: elapsed() - loaded });
      });
    });
  } finally {
    clearTimeout(timer);
    await worker.terminate();
  }
}
