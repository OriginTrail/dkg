import { sharedMemoryExecutionFromTestConvenienceMethods } from './_helpers/shared-memory-execution.js';
import { catchupReadinessResult } from './_helpers/catchup-readiness-fixtures.js';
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

const workerControl = await vi.hoisted(async () => {
  const { createCatchupWorkerMock } = await import('./_helpers/catchup-worker-mock.js');
  return createCatchupWorkerMock();
});

vi.mock('node:worker_threads', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:worker_threads')>()),
  Worker: workerControl.FakeWorker,
}));

const { createCatchupRunner } = await import('../src/catchup-runner.js');
const { DKGAgent: RealDKGAgent } = await import('@origintrail-official/dkg-agent');

const stubAgent = { createSharedMemoryCatchupSession: RealDKGAgent.prototype.createSharedMemoryCatchupSession,
      resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => ({ active: true, lane: 'selected-public' }),
      canUseLegacySharedMemorySyncForContextGraphV1: async () => false,
      syncSharedMemoryFromPeerDetailedExecution: sharedMemoryExecutionFromTestConvenienceMethods, prepareContextGraphCatchupMetadata: async () => 'already-confirmed' } as unknown as DKGAgent;

/** Fail fast on a regression: an unsettled run must not burn the test timeout. */
function withinTick<T>(promise: Promise<T>): Promise<T | 'still-pending'> {
  return Promise.race([
    promise,
    new Promise<'still-pending'>((resolve) => { setTimeout(() => resolve('still-pending'), 500); }),
  ]);
}

describe('WorkerCatchupRunner lifecycle', () => {
  it('prepares on the host before dispatch and never clones its admission evidence into the worker', async () => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const prepare = vi.fn(async () => { await held; return 'already-confirmed' as const; });
    const runner = createCatchupRunner({ ...stubAgent, prepareContextGraphCatchupMetadata: prepare });
    const authority = { outcome: 'allowed', grantScope: 'public', source: 'system', reason: 'test', metadataBootstrap: 'eligible' } as const;
    const run = runner.run({ contextGraphId: 'cg-preparation', includeSharedMemory: false, admissionAuthority: authority });
    expect(prepare).toHaveBeenCalledWith('cg-preparation', authority, expect.any(AbortSignal));
    expect(workerControl.state.posted).toEqual([]);
    release(); await new Promise(resolve => setImmediate(resolve));
    const message = workerControl.state.posted[0] as { runId: number; request: Record<string, unknown> };
    expect(message.request.contextGraphId).toBe('cg-preparation');
    expect(message.request).not.toHaveProperty('admissionAuthority');
    workerControl.FakeWorker.emitToRunner({ type: 'run-result', runId: message.runId, result: catchupReadinessResult() });
    await run; await runner.close();
  });

  it('owns a separate session for concurrent jobs and closes only the completed job', async () => {
    const sessions: Array<{ begin: ReturnType<typeof vi.fn>; run: ReturnType<typeof vi.fn>; close: ReturnType<typeof vi.fn> }> = [];
    const create = vi.fn(() => {
      const session = { begin: vi.fn(), run: vi.fn(async () => ({ kind: 'ordinary-shared-memory', shared: {} })), close: vi.fn() };
      sessions.push(session); return session;
    });
    const runner = createCatchupRunner({ ...stubAgent, createSharedMemoryCatchupSession: create } as unknown as DKGAgent);
    const first = runner.run({ contextGraphId: 'same-cg', includeSharedMemory: true });
    const second = runner.run({ contextGraphId: 'same-cg', includeSharedMemory: true });
    await new Promise(resolve => setImmediate(resolve));
    expect(sessions).toHaveLength(2);
    for (const runId of [1, 0]) workerControl.FakeWorker.emitToRunner({
      type: 'invoke', runId, invokeId: runId, method: 'syncSharedMemory', args: ['peer', 'same-cg', 2000, 'catchup-foreground'],
    });
    await new Promise(resolve => setImmediate(resolve));
    expect(sessions[0].run).toHaveBeenCalledOnce(); expect(sessions[1].run).toHaveBeenCalledOnce();
    workerControl.FakeWorker.emitToRunner({ type: 'run-result', runId: 1, result: catchupReadinessResult() });
    await second;
    expect(sessions[1].close).toHaveBeenCalledOnce(); expect(sessions[0].close).not.toHaveBeenCalled();
    workerControl.FakeWorker.emitToRunner({ type: 'invoke', runId: 1, invokeId: 3, method: 'syncSharedMemory', args: [] });
    await new Promise(resolve => setImmediate(resolve));
    expect(workerControl.state.posted).toContainEqual(expect.objectContaining({ invokeId: 3, error: 'Catch-up invocation has no active run' }));
    const failed = first.catch(error => error); await runner.close();
    expect(await failed).toBeInstanceOf(Error); expect(sessions[0].close).toHaveBeenCalled();
  });

  it('starts the worker with the environment that keeps the native addon out of the thread', async () => {
    const runner = createCatchupRunner(stubAgent);
    expect(workerControl.state.options?.env?.WS_NO_BUFFER_UTIL).toBe('1');
    await runner.close();
  });

  it('rejects an in-flight run when the worker exits instead of leaving it pending forever', async () => {
    const runner = createCatchupRunner(stubAgent);
    const run = runner.run({ contextGraphId: 'cg-hang', includeSharedMemory: false });
    await new Promise(resolve => setImmediate(resolve));
    const settled = run.then(() => 'resolved' as const, (error: Error) => error);

    // The run was dispatched and is awaiting a `run-result` that will never come.
    expect(workerControl.state.posted).toHaveLength(1);
    expect(workerControl.state.posted[0]).toMatchObject({ type: 'run' });

    await runner.close();

    const outcome = await withinTick(settled);
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toContain('exited');
  });

  it('fails a run started after the worker died instead of posting into the void', async () => {
    // The pending-run case alone is not enough: the runner is constructed once
    // per daemon, and `postMessage` to a dead worker neither throws nor
    // delivers, so without the latch every LATER subscribe hung too.
    const runner = createCatchupRunner(stubAgent);
    workerControl.FakeWorker.emitEvent('exit', 1);
    const postedBeforeLaterRun = workerControl.state.posted.length;

    const later = runner.run({ contextGraphId: 'cg-later', includeSharedMemory: false })
      .then(() => 'resolved' as const, (error: Error) => error);

    const outcome = await withinTick(later);
    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toContain('exited');
    // …and it must not have queued work onto the dead worker.
    expect(workerControl.state.posted).toHaveLength(postedBeforeLaterRun);
    await runner.close();
  });

  it('latches a worker `error` for the in-flight run AND every later one', async () => {
    // Node usually emits `exit` after `error`, so the exit tests cover many real
    // crashes indirectly — but the `error` handler moved from a one-off pending
    // rejection to the shared latch, and nothing pinned that. Restoring the old
    // behaviour would let a LATER subscribe post into a dead worker again, which
    // is the half of #2006's hang that made every subsequent job stick at
    // `running`.
    const runner = createCatchupRunner(stubAgent);
    const inFlight = runner.run({ contextGraphId: 'cg-crash', includeSharedMemory: false })
      .then(() => 'resolved' as const, (error: Error) => error);
    await new Promise(resolve => setImmediate(resolve));
    expect(workerControl.state.posted).toHaveLength(1);

    workerControl.FakeWorker.emitEvent('error', new Error('boom'));

    const first = await withinTick(inFlight);
    expect(first).toBeInstanceOf(Error);
    expect((first as Error).message).toContain('boom');

    // The latch, not just this run: a later run must fail fast…
    const postedBeforeLater = workerControl.state.posted.length;
    const later = runner.run({ contextGraphId: 'cg-after-crash', includeSharedMemory: false })
      .then(() => 'resolved' as const, (error: Error) => error);
    const second = await withinTick(later);
    expect(second).toBeInstanceOf(Error);
    // …and must not have queued work onto the dead worker.
    expect(workerControl.state.posted).toHaveLength(postedBeforeLater);
  });

  it('rejects every pending run exactly once', async () => {
    const runner = createCatchupRunner(stubAgent);
    const first = runner.run({ contextGraphId: 'cg-a', includeSharedMemory: false })
      .then(() => 'resolved' as const, (error: Error) => error);
    const second = runner.run({ contextGraphId: 'cg-b', includeSharedMemory: true })
      .then(() => 'resolved' as const, (error: Error) => error);

    await vi.waitFor(() => expect(workerControl.state.posted).toHaveLength(2));
    expect(workerControl.state.posted).toEqual([expect.objectContaining({ type: 'run' }), expect.objectContaining({ type: 'run' })]);
    await runner.close();
    // A second close (or a late 'error' after 'exit') must not double-settle.
    await runner.close();

    await expect(withinTick(Promise.all([first, second])))
      .resolves.toEqual([expect.objectContaining({ message: expect.stringContaining('exited') }), expect.objectContaining({ message: expect.stringContaining('exited') })]);
  });
});
