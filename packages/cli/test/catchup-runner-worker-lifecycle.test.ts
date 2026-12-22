// The daemon's subscribe job awaits `catchupRunner.run(...)` in a
// fire-and-forget async IIFE with no timeout of its own. `close()` terminates
// the Worker, and a terminated worker emits 'exit' — never 'error' — so before
// this fix a pending run promise was simply never settled and the job stayed
// `running` with no `finishedAt` for the rest of the process's life. Issue #2006
// makes that reachable routinely, because a walk can be in flight much longer.
//
// `node:worker_threads` is mocked with a minimal fake Worker rather than
// spawning a real thread: nesting a real worker inside vitest's multi-file pool
// does not boot reliably, and the contract under test is this file's own
// handler wiring, not Node's (documented) 'exit'-on-terminate behaviour.
import { describe, expect, it, vi } from 'vitest';
import type { DKGAgent } from '@origintrail-official/dkg-agent';
import { deferred, FakeWorker, WorkerMock, withWorker } from './_helpers/catchup-worker.js';

vi.mock('node:worker_threads', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:worker_threads')>()),
  Worker: WorkerMock,
}));

const { createCatchupRunner } = await import('../src/catchup-runner.js');

it('routes simultaneous invocation 1 replies to the originating workers', async () => {
  const a = new FakeWorker('a');
  const b = new FakeWorker('b');
  const both = Promise.all([a.invoke(1, 'a', []), b.invoke(1, 'b', [])]);
  for (const worker of [b, a]) {
    worker.postMessage({ type: 'invoke-result', invokeId: 1, result: worker === b ? 'b' : 'a' });
  }
  expect((await both).map(reply => reply.result)).toEqual(['a', 'b']);
});

const stubAgent = {} as unknown as DKGAgent;

/** Fail fast on a regression: an unsettled run must not burn the test timeout. */
function withinTick<T>(promise: Promise<T>): Promise<T | 'still-pending'> {
  return Promise.race([
    promise,
    new Promise<'still-pending'>((resolve) => { setTimeout(() => resolve('still-pending'), 500); }),
  ]);
}

describe('WorkerCatchupRunner lifecycle', () => {
  it('starts the worker with the environment that keeps the native addon out of the thread', async () => {
    const { runner, worker } = withWorker(() => createCatchupRunner(stubAgent));
    expect(worker.options?.env?.WS_NO_BUFFER_UTIL).toBe('1');
    await runner.close();
  });

  it('rejects active and new runs with the same cause before termination resolves', async () => {
    const { runner, worker } = withWorker(() => createCatchupRunner(stubAgent));
    const request = { contextGraphId: 'cg-hang', includeSharedMemory: false };
    const termination = deferred<void>();
    worker.termination = termination.promise;
    const active = runner.run(request).catch((error: Error) => error);
    const closing = runner.close();
    try {
      const next = runner.run(request).catch((error: Error) => error);
      const cause = await withinTick(active);
      expect(cause).toBeInstanceOf(Error);
      expect((cause as Error).message).toContain('close');
      expect(await withinTick(next)).toBe(cause);
      expect(worker.posted).toHaveLength(1);
    } finally {
      termination.resolve();
      await closing;
    }
  });

  it('rejects an in-flight run when the worker exits instead of leaving it pending forever', async () => {
    const { runner, worker } = withWorker(() => createCatchupRunner(stubAgent));
    const run = runner.run({ contextGraphId: 'cg-hang', includeSharedMemory: false });
    const settled = run.then(() => 'resolved' as const, (error: Error) => error);

    // The run was dispatched and is awaiting a `run-result` that will never come.
    expect(worker.posted).toHaveLength(1);
    expect(worker.posted[0]).toMatchObject({ type: 'run' });

    worker.emitEvent('exit', 17);

    const outcome = await withinTick(settled);
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toContain('exited (code 17)');
  });

  it('fails a run started after the worker died instead of posting into the void', async () => {
    // The pending-run case alone is not enough: the runner is constructed once
    // per daemon, and `postMessage` to a dead worker neither throws nor
    // delivers, so without the latch every LATER subscribe hung too.
    const { runner, worker } = withWorker(() => createCatchupRunner(stubAgent));
    worker.emitEvent('exit', 17);
    const postedBeforeLaterRun = worker.posted.length;

    const later = runner.run({ contextGraphId: 'cg-later', includeSharedMemory: false })
      .then(() => 'resolved' as const, (error: Error) => error);

    const outcome = await withinTick(later);
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toContain('exited (code 17)');
    // …and it must not have queued work onto the dead worker.
    expect(worker.posted).toHaveLength(postedBeforeLaterRun);
  });

  it('latches a worker `error` for the in-flight run AND every later one', async () => {
    // Node usually emits `exit` after `error`, so the exit tests cover many real
    // crashes indirectly — but the `error` handler moved from a one-off pending
    // rejection to the shared latch, and nothing pinned that. Restoring the old
    // behaviour would let a LATER subscribe post into a dead worker again, which
    // is the half of #2006's hang that made every subsequent job stick at
    // `running`.
    const { runner, worker } = withWorker(() => createCatchupRunner(stubAgent));
    const inFlight = runner.run({ contextGraphId: 'cg-crash', includeSharedMemory: false })
      .then(() => 'resolved' as const, (error: Error) => error);
    expect(worker.posted).toHaveLength(1);

    worker.emitEvent('error', new Error('boom'));

    const first = await withinTick(inFlight);
    expect(first).toBeInstanceOf(Error);
    expect((first as Error).message).toContain('boom');

    // The latch, not just this run: a later run must fail fast…
    const postedBeforeLater = worker.posted.length;
    const later = runner.run({ contextGraphId: 'cg-after-crash', includeSharedMemory: false })
      .then(() => 'resolved' as const, (error: Error) => error);
    const second = await withinTick(later);
    expect(second).toBeInstanceOf(Error);
    // …and must not have queued work onto the dead worker.
    expect(worker.posted).toHaveLength(postedBeforeLater);
  });

  it('rejects every pending run exactly once', async () => {
    const { runner } = withWorker(() => createCatchupRunner(stubAgent));
    const first = runner.run({ contextGraphId: 'cg-a', includeSharedMemory: false })
      .then(() => 'resolved' as const, () => 'rejected' as const);
    const second = runner.run({ contextGraphId: 'cg-b', includeSharedMemory: true })
      .then(() => 'resolved' as const, () => 'rejected' as const);

    await runner.close();
    // A second close (or a late 'error' after 'exit') must not double-settle.
    await runner.close();

    await expect(withinTick(Promise.all([first, second])))
      .resolves.toEqual(['rejected', 'rejected']);
  });
});

/**
 * The parent-side bridge (`WorkerCatchupRunner.invokeAgent`) is the boundary
 * every worker-impl test stubs out — those tests supply `authoritativePeerId`
 * and observe `source` themselves, so a regression HERE would leave them green
 * while production early-stopped on a stale bootstrap hint or reported
 * foreground catch-up as `unspecified` in scheduler diagnostics.
 *
 * NOTE on the authoritative cases below: they stub `resolveSyncPeerWithProvenance`
 * to return `provenance: 'metadata'`, which the real resolver no longer returns
 * for ANY input (`e7f46dca2`). They pin that the bridge PROPAGATES an authority
 * faithfully — that `authoritativeSyncPeerId` is the single definition of who
 * may end a walk, and that the bridge does not invent one from a bootstrap hint.
 * They are not evidence that an authority is ever produced. See #2018.
 */
