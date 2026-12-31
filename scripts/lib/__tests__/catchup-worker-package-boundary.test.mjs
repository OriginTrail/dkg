// SPDX-License-Identifier: Apache-2.0
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkCatchupWorker } from '../../../packages/cli/scripts/catchup-worker-readiness.mjs';

function fixture(source) {
  const code = "import { parentPort as port } from 'node:worker_threads';\n" + source;
  return new URL('data:text/javascript,' + encodeURIComponent(code));
}

test('an evaluated worker must respond to the expected run request', async () => {
  const timing = await checkCatchupWorker(fixture(`
    await new Promise(resolve => setTimeout(resolve, 100));
    port.on('message', message => {
      if (message.type === 'run' && message.request.includeSharedMemory && message.runId === 1) {
        port.postMessage({ type: 'invoke', method: 'prepareCatchup' });
      }
    });
  `));
  assert.ok(timing.importMs >= 80);
  assert.ok(timing.onlineMs >= 0 && timing.firstInvocationMs >= 0);
});

test('a stuck import cannot consume the RPC budget', async () => {
  await assert.rejects(checkCatchupWorker(fixture('await new Promise(() => setInterval(() => {}, 1000));'),
    { importMs: 100 }), /timed out during module import/);
});

test('a loaded worker that never invokes is terminated', async () => {
  await assert.rejects(checkCatchupWorker(fixture("port.on('message', () => {});"), { rpcMs: 100 }),
    /timed out during first invocation/);
});

test('missing imports, early exit, wrong first RPC and early run results fail directly', async () => {
  await assert.rejects(checkCatchupWorker(fixture("throw new Error('cannot evaluate');")), /cannot evaluate/);
  await assert.rejects(checkCatchupWorker(new URL('./missing-worker-entry.mjs', import.meta.url)),
    { code: 'ERR_MODULE_NOT_FOUND' });
  await assert.rejects(checkCatchupWorker(fixture('process.exit(0);')), /exited during module import/);
  for (const message of [{ type: 'invoke', method: 'other' }, { type: 'run-result' }]) {
    await assert.rejects(checkCatchupWorker(fixture(
      `port.on('message', () => port.postMessage(${JSON.stringify(message)}));`)), /unexpected message/);
  }
});
