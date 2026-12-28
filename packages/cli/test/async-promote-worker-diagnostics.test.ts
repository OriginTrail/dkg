/**
 * Async-promote diagnostic and hostile-logger coverage.
 *
 * These cases are kept separate from the queue orchestration matrix so the
 * privacy, ordering, and sink-isolation contract has one focused home.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('@origintrail-official/dkg-publisher', () => import('../../publisher/src/index.js'));
import {
  createPromotePostCommitFailure,
  createPromoteRetryableFailure,
  runPromoteCommittedFinalization,
  SnapshotStorageCapacityError,
  tagPromoteError,
  type AsyncPromoteQueue,
  type PromoteTerminalJobClearer,
} from '@origintrail-official/dkg-publisher';
import { GraphSetIndexStore, OxigraphStore, StoreOperationTimeoutError, StoreSchedulerBusyError } from '@origintrail-official/dkg-storage';
import {
  classifyExactSwmGraphReplaceFailure,
  classifyPromoteCompanionSettlementFailure,
} from '../../publisher/test/_helpers/promote-replay-safety.js';
import {
  normalizePromoteWorkerLogger,
  runPromoteJob,
  type PromoteWorkerLogger,
} from '../src/daemon/worker/async-promote-worker.js';
import { promoteJobToView } from '../src/daemon/routes/promote-job-view.js';
import {
  createAsyncPromoteWorkerFixture,
  deferred,
  promoteFailureDiagnostics,
  type AsyncPromoteWorkerFixture,
} from './_helpers/async-promote-worker-fixture.js';

describe('runPromoteJob diagnostics', () => {
  let fixture: AsyncPromoteWorkerFixture;
  let queue: AsyncPromoteQueue;
  let logs: string[];
  let enqueueAndClaim: AsyncPromoteWorkerFixture['enqueueAndClaim'];

  beforeEach(() => {
    fixture = createAsyncPromoteWorkerFixture();
    ({ queue, logs, enqueueAndClaim } = fixture);
  });

  it('persists one stage prefix on a retryable timeout without changing classification', async () => {
    const job = await enqueueAndClaim();
    const error = new Error('rate limit exceeded — request timed out');
    tagPromoteError('encodeWorkspaceGossipPayload', error);
    tagPromoteError('assertionScopedQuads', error);
    const result = await runPromoteJob({ job, queue, workerId: 'worker-test',
      runPromote: async () => { throw error; }, now: fixture.clock.now,
      heartbeatIntervalMs: 0, log: message => { logs.push(message); } });
    expect(result).toMatchObject({ outcome: 'failed_retrying', error: { classification: 'transient', retryable: true } });
    const stored = await queue.getStatus(job.jobId);
    expect(stored).toMatchObject({ state: 'failed_retrying', attempt: { lastError: {
      classification: 'transient', retryable: true,
      message: '[promote:encodeWorkspaceGossipPayload] rate limit exceeded — request timed out',
    } } });
    expect(error.message).toBe('rate limit exceeded — request timed out');
    expect(promoteFailureDiagnostics(logs)[0]).toMatchObject({ stage: 'encodeWorkspaceGossipPayload' });
  });

  it('logs bounded tagged failure evidence that survives terminal cleanup without leaking the message', async () => {
    const job = await enqueueAndClaim();
    const sensitiveMessage = 'query failed for secret-sentinel and https://rpc.example/private-key';
    const failure = Object.assign(
      tagPromoteError('assertionScopedQuads', new Error(sensitiveMessage)),
      { name: 'CuratorRejectedError', code: 'CURATOR_REJECTED' },
    );
    const order: string[] = [];
    let diagnosticPresentWhenFailBegan = false;
    const fail = queue.fail.bind(queue);
    queue.fail = async (jobId, claimToken, error) => {
      order.push('queue.fail.begin');
      diagnosticPresentWhenFailBegan = promoteFailureDiagnostics(logs).length === 1;
      const transition = await fail(jobId, claimToken, error);
      order.push('queue.fail.end');
      return transition;
    };

    const result = await runPromoteJob({
      job,
      queue,
      workerId: 'worker-test',
      runPromote: async (_request) => {

        throw failure;
      },
      now: fixture.clock.now,
      heartbeatIntervalMs: 0,
      log: (message) => {
        order.push('diagnostic');
        logs.push(message);
      },
    });

    expect(result.outcome).toBe('failed_terminal');
    expect(order).toEqual(['diagnostic', 'queue.fail.begin', 'queue.fail.end']);
    expect(diagnosticPresentWhenFailBegan).toBe(true);
    const diagnostics = promoteFailureDiagnostics(logs);
    expect(diagnostics).toEqual([
      {
        event: 'async_promote_attempt_failed',
        schemaVersion: 1,
        jobId: job.jobId,
        attempt: 1,
        maxAttempts: 3,
        promoteStartedMarkerPersisted: true,
        swmCommitObserved: false,
        stage: 'assertionScopedQuads',
        classification: 'fatal',
        retryable: false,
        errorName: 'CuratorRejectedError',
        errorCode: 'CURATOR_REJECTED',
      },
    ]);
    expect(diagnostics[0]).not.toHaveProperty('messageFingerprint');
    expect(logs.join('\n')).not.toContain('secret-sentinel');
    expect(logs.join('\n')).not.toContain('rpc.example');

    const clearer = queue as AsyncPromoteQueue & PromoteTerminalJobClearer;
    await expect(clearer.clearTerminalJob(job.jobId)).resolves.toEqual({ outcome: 'cleared' });
    await expect(queue.getStatus(job.jobId)).resolves.toBeNull();
    expect(promoteFailureDiagnostics(logs)).toEqual(diagnostics);
  });

  it('sanitizes caller-controlled error identity at the worker logging boundary', async () => {
    const job = await enqueueAndClaim();
    const secretToken = 'AKIAIOSFODNN7EXAMPLE';
    const failure = Object.assign(new Error('[promote:callerControlled] secret-sentinel failure'), {
      name: `Error${secretToken}`,
      code: secretToken,
    });
    const result = await runPromoteJob({
      job,
      queue,
      workerId: 'worker-test',
      runPromote: async (_request) => {

        throw failure;
      },
      now: fixture.clock.now,
      heartbeatIntervalMs: 0,
      log: (message) => logs.push(message),
    });

    expect(result.outcome).toBe('failed_terminal');
    expect(promoteFailureDiagnostics(logs)).toEqual([expect.objectContaining({
      stage: 'unknown', errorName: 'unknown', errorCode: 'unknown',
      classification: 'fatal', retryable: false,
    })]);
    expect(promoteFailureDiagnostics(logs)[0]).not.toHaveProperty('messageFingerprint');
    expect(logs.join('\n')).not.toContain(secretToken);
    expect(logs.join('\n')).not.toContain('secret-sentinel');
    expect(logs.join('\n')).not.toContain('callerControlled');
    expect((await queue.getStatus(job.jobId))?.state).toBe('failed');
  });

  it('keeps fail-closed queue bookkeeping intact when the diagnostic logger throws', async () => {
    const job = await enqueueAndClaim();

    const result = await runPromoteJob({
      job,
      queue,
      workerId: 'worker-test',
      runPromote: async (_request) => {

        throw tagPromoteError('assertionScopedQuads', new Error('unknown fatal failure'));
      },
      now: fixture.clock.now,
      heartbeatIntervalMs: 0,
      log: () => {
        throw new Error('logger unavailable');
      },
    });

    expect(result).toMatchObject({
      outcome: 'failed_terminal',
      error: { classification: 'fatal', retryable: false },
    });
    expect((await queue.getStatus(job.jobId))?.state).toBe('failed');
  });

  it('does not wait for an unresolved logger before queue.fail reaches terminal state', async () => {
    const job = await enqueueAndClaim();
    const pendingLog = deferred<void>();
    let loggerSettled = false;
    void pendingLog.promise.then(() => {
      loggerSettled = true;
    });

    const fail = queue.fail.bind(queue);
    let failCompleted = false;
    queue.fail = async (jobId, claimToken, error) => {
      const transition = await fail(jobId, claimToken, error);
      failCompleted = true;
      return transition;
    };

    const resultPromise = runPromoteJob({
      job,
      queue,
      workerId: 'worker-test',
      runPromote: async (_request) => {

        throw tagPromoteError('assertionScopedQuads', new Error('unknown fatal failure'));
      },
      now: fixture.clock.now,
      heartbeatIntervalMs: 0,
      log: () => pendingLog.promise,
    });
    let runSettled = false;
    void resultPromise.then(
      () => {
        runSettled = true;
      },
      () => {
        runSettled = true;
      },
    );

    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(loggerSettled).toBe(false);
      expect(failCompleted).toBe(true);
      expect(runSettled).toBe(true);
      expect((await queue.getStatus(job.jobId))?.state).toBe('failed');
    } finally {
      pendingLog.resolve();
    }

    await expect(resultPromise).resolves.toMatchObject({
      outcome: 'failed_terminal',
      error: { classification: 'fatal', retryable: false },
    });
  });

  it('does not await an async diagnostic logger and absorbs its rejection', async () => {
    const job = await enqueueAndClaim();
    const unhandledRejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown): void => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandledRejection);

    try {
      const result = await runPromoteJob({
        job,
        queue,
        workerId: 'worker-test',
        runPromote: async (_request) => {

          throw tagPromoteError('assertionScopedQuads', new Error('unknown fatal failure'));
        },
        now: fixture.clock.now,
        heartbeatIntervalMs: 0,
        log: async () => {
          throw new Error('async logger unavailable');
        },
      });

      expect(result).toMatchObject({
        outcome: 'failed_terminal',
        error: { classification: 'fatal', retryable: false },
      });
      expect((await queue.getStatus(job.jobId))?.state).toBe('failed');
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandledRejections).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandledRejection);
    }
  });

  it('logs a failing memoryGraphChanged emit and still reports the promote as succeeded', async () => {
    const job = await enqueueAndClaim();

    const result = await runPromoteJob({
      job,
      queue,
      workerId: 'worker-test',
      runPromote: async (_request) => {

        return { promotedCount: 2 };
      },
      now: fixture.clock.now,
      heartbeatIntervalMs: 0,
      log: (message) => { logs.push(message); },
      emitMemoryGraphChanged: () => {
        throw new Error('event stream closed');
      },
    });

    expect(result).toEqual({ outcome: 'succeeded', result: { promotedCount: 2 } });
    expect(logs).toContain(`memoryGraphChanged emit failed for ${job.jobId}: event stream closed`);
  });

  it('logs a heartbeat that fails for a reason other than a cleared lease', async () => {
    const job = await enqueueAndClaim();
    const heartbeatFailed = deferred();
    const failingQueue = Object.create(queue) as AsyncPromoteQueue;
    failingQueue.heartbeat = async () => {
      heartbeatFailed.resolve();
      throw new Error('store unavailable');
    };

    const result = await runPromoteJob({
      job,
      queue: failingQueue,
      workerId: 'worker-test',
      runPromote: async (_request) => {

        // Hold the promote open until one heartbeat has failed.
        await heartbeatFailed.promise;
        return { promotedCount: 1 };
      },
      now: fixture.clock.now,
      heartbeatIntervalMs: 1,
      log: (message) => { logs.push(message); },
    });

    expect(result).toEqual({ outcome: 'succeeded', result: { promotedCount: 1 } });
    expect(logs).toContain(`Heartbeat error for ${job.jobId}: store unavailable`);
  });

});

// GH#2713: these failures were logged as if nothing had been committed, without a cause.
describe('runPromoteJob diagnostics of a failure at or after the Shared Memory commit', () => {
  const SECRET = 'secret-sentinel https://store.example/private-key';
  let fixture: AsyncPromoteWorkerFixture;

  beforeEach(() => { fixture = createAsyncPromoteWorkerFixture(); });

  const storeTimeout = (outcome: 'indeterminate' | 'not_started', operation = 'insert') =>
    new StoreOperationTimeoutError({ backend: SECRET, operation, outcome, message: SECRET });
  const queueWait = () => new StoreSchedulerBusyError('queue_wait_timeout', 'normal', SECRET, { storeOperation: 'insert' });
  const afterCommit = (cause: unknown) => runPromoteCommittedFinalization(async () => { throw cause; })
    .catch((failure: unknown) => failure);

  async function logged(failure: unknown, assertionName = 'failing-share') {
    const { queue } = fixture;
    const logs: string[] = [];
    const job = await fixture.enqueueAndClaim(fixture.makeRequest({ assertionName }));
    const result = await runPromoteJob({ job, queue, workerId: 'worker-test',
      runPromote: async () => { throw failure; }, now: fixture.clock.now,
      heartbeatIntervalMs: 0, log: message => { logs.push(message); fixture.logs.push(message); } });
    const lines = promoteFailureDiagnostics(logs);
    expect(lines).toHaveLength(1);
    return { job, line: lines[0]!, result, lastError: (await queue.getStatus(job.jobId))?.attempt.lastError };
  }

  it('names the store timeout behind a failure after the commit, and nothing else about it', async () => {
    const { job, line, result, lastError } = await logged(await afterCommit(storeTimeout('indeterminate')));
    expect(line).toEqual({
      event: 'async_promote_attempt_failed',
      schemaVersion: 1,
      jobId: job.jobId,
      attempt: 1,
      maxAttempts: 3,
      promoteStartedMarkerPersisted: true,
      swmCommitObserved: true,
      stage: 'unknown',
      classification: 'fatal',
      retryable: false,
      errorName: 'PromotePostCommitFailureError',
      errorCode: 'PROMOTE_POST_COMMIT_FAILURE',
      storeFailure: 'store_timeout_indeterminate',
    });
    expect(fixture.logs.join('\n')).not.toContain('secret-sentinel');
    expect(fixture.logs.join('\n')).not.toContain('store.example');
    // The queue row and the disposition are the ones the recovery sweep already relies on.
    expect(result.outcome).toBe('failed_terminal');
    expect(lastError).toEqual({
      message: 'A promote post-commit step failed after Shared Memory was committed',
      retryable: false,
      classification: 'fatal',
      diagnosticCode: 'PROMOTE_POST_COMMIT_FAILURE',
      recordedAt: fixture.clock.now(),
    });
  });

  it('names an authority cause in the log line only: the queue row does not change', async () => {
    const { line, lastError } = await logged(await afterCommit(Object.assign(new Error(SECRET), {
      code: 'CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE', reason: 'chain-access-policy-timeout', site: 'revision-moved', detail: SECRET,
    })));
    expect(line).toMatchObject({ swmCommitObserved: true, errorCode: 'PROMOTE_POST_COMMIT_FAILURE',
      authorityReason: 'chain-access-policy-timeout', authoritySite: 'revision-moved' });
    expect(fixture.logs.join('\n')).not.toContain('secret-sentinel');
    expect(lastError).not.toHaveProperty('authorityReason');
  });

  it.each([
    ['below the reserve', () => new SnapshotStorageCapacityError(12, 34, 56), 'SNAPSHOT_STORAGE_CAPACITY',
      'the node has less free disk space than it keeps in reserve'],
    ['on a full disk', () => Object.assign(new Error(`ENOSPC: no space left on device, open '${SECRET}'`), { code: 'ENOSPC' }), 'DISK_FULL',
      "the node's disk is full"],
  ])('names the lack of room %s in the log line, the queue row and the job view', async (_state, cause, causeCode, words) => {
    // The commit tail of the agent can wrap the one of the publisher, so the cause may lie two levels down.
    const { line, job, lastError } = await logged(await afterCommit(await afterCommit(cause())));
    expect(line).toMatchObject({ swmCommitObserved: true, errorCode: 'PROMOTE_POST_COMMIT_FAILURE', causeCode });
    // Rows are recognized by the fixed text, so the reason stands beside it.
    expect(lastError).toMatchObject({ causeCode, diagnosticCode: 'PROMOTE_POST_COMMIT_FAILURE',
      message: 'A promote post-commit step failed after Shared Memory was committed' });
    expect(promoteJobToView((await fixture.queue.getStatus(job.jobId))!).lastError).toMatchObject({ causeCode,
      diagnosticCode: 'PROMOTE_POST_COMMIT_FAILURE',
      message: `A promote post-commit step failed after Shared Memory was committed: ${words}` });
    expect(fixture.logs.join('\n')).not.toContain('secret-sentinel');
  });

  it('shows no cause code from a stored job that it does not know', async () => {
    const { job, lastError } = await logged(new Error('promote refused'));
    const stored = (await fixture.queue.getStatus(job.jobId))!;
    const view = promoteJobToView({ ...stored, attempt: { ...stored.attempt, lastError: { ...lastError!, causeCode: 'toString' as never } } });
    expect(view.lastError).toMatchObject({ message: 'promote refused' });
    expect(view.lastError).not.toHaveProperty('causeCode');
  });

  it('names no cause it does not know', async () => {
    const { line } = await logged(await afterCommit(Object.assign(new Error(SECRET), { name: 'AKIAIOSFODNN7EXAMPLE', code: 'AKIAIOSFODNN7EXAMPLE' })));
    expect(line).toMatchObject({ swmCommitObserved: true, errorCode: 'PROMOTE_POST_COMMIT_FAILURE' });
    for (const field of ['storeFailure', 'causeCode', 'authorityReason', 'authoritySite', 'authorityOrigin']) {
      expect(line).not.toHaveProperty(field);
    }
    expect(fixture.logs.join('\n')).not.toMatch(/secret-sentinel|AKIAIOSFODNN7EXAMPLE/);
  });

  it('never claims a commit for a share that only met the same store error as a committed one', async () => {
    // The store runs one graph listing for every waiting caller and rejects them all with one object.
    const store = new OxigraphStore();
    const listing = vi.spyOn(store, 'listGraphs').mockImplementation(async () => { throw queueWait(); });
    const graphs = new GraphSetIndexStore(store);
    const [committed, reading] = await Promise.all([
      runPromoteCommittedFinalization(() => graphs.listGraphs()).catch((failure: unknown) => failure),
      graphs.listGraphs().catch((failure: unknown) => failure),
    ]);
    expect(listing).toHaveBeenCalledOnce();
    expect(reading).toBe(committed);
    for (const [name, failure] of [['committed', committed], ['reading', reading]] as const) {
      const { line, result } = await logged(failure, name);
      expect(line).toMatchObject({ swmCommitObserved: null, storeFailure: 'queue_wait', retryable: true });
      expect(result.outcome).toBe('failed_retrying');
    }
    // A failure that is wrapped after the commit belongs to that share alone, even when its cause is shared.
    const cause = storeTimeout('indeterminate');
    expect((await logged(await afterCommit(cause), 'wrapped')).line).toMatchObject({ swmCommitObserved: true });
    expect((await logged(cause, 'raw')).line).toMatchObject({ swmCommitObserved: null });
    await store.close();
  });

  it.each([
    ['a store queue wait after the commit', () => afterCommit(queueWait()),
      { swmCommitObserved: null, storeFailure: 'queue_wait', classification: 'transient', retryable: true }],
    ['a settlement failure after a known commit', () => classifyPromoteCompanionSettlementFailure(storeTimeout('not_started'), true),
      { swmCommitObserved: true, storeFailure: 'store_timeout_not_started', errorCode: 'PROMOTE_POST_COMMIT_FAILURE', retryable: false }],
    ['a settlement failure after a commit of unknown outcome', () => classifyPromoteCompanionSettlementFailure(storeTimeout('indeterminate'), undefined),
      { swmCommitObserved: null, storeFailure: 'store_timeout_indeterminate', errorCode: 'PROMOTE_POST_COMMIT_FAILURE', retryable: false }],
    ['a retryable settlement failure after a commit of unknown outcome', () => classifyPromoteCompanionSettlementFailure(queueWait(), undefined),
      { swmCommitObserved: null, storeFailure: 'queue_wait', errorCode: 'PROMOTE_RETRYABLE_FAILURE', retryable: true }],
    ['a store queue wait of a settlement that keeps its own error', () => classifyPromoteCompanionSettlementFailure(queueWait(), false),
      { swmCommitObserved: null, storeFailure: 'queue_wait', retryable: true }],
    ['a commit that timed out', () => classifyExactSwmGraphReplaceFailure(storeTimeout('indeterminate', 'replaceGraph')),
      { swmCommitObserved: null, storeFailure: 'store_timeout_indeterminate', errorCode: 'PROMOTE_REPLAY_SAFE_FAILURE', retryable: true }],
    ['a commit that never started', () => classifyExactSwmGraphReplaceFailure(storeTimeout('not_started', 'replaceGraph')),
      { swmCommitObserved: null, storeFailure: 'store_timeout_not_started', retryable: true }],
    ['a post-commit failure whose producer recorded nothing', () => createPromotePostCommitFailure(queueWait()),
      { swmCommitObserved: null, storeFailure: 'queue_wait', errorCode: 'PROMOTE_POST_COMMIT_FAILURE', retryable: false }],
    ['a prerequisite that was unavailable', () => createPromoteRetryableFailure(queueWait()),
      { swmCommitObserved: false, storeFailure: 'queue_wait', errorCode: 'PROMOTE_RETRYABLE_FAILURE', retryable: true }],
  ] as const)('says what is known about the commit for %s', async (_label, failure, expected) => {
    const { line, result } = await logged(await failure());
    expect(line).toMatchObject(expected);
    expect(result.outcome).toBe(expected.retryable ? 'failed_retrying' : 'failed_terminal');
    expect(fixture.logs.join('\n')).not.toContain('secret-sentinel');
  });
});

// Worker code calls the normalized logger directly, so this function is the
// one place a failing sink is contained.
describe('normalizePromoteWorkerLogger', () => {
  const hostileSinks: ReadonlyArray<{ failure: string; sink: PromoteWorkerLogger }> = [
    { failure: 'throws', sink: () => { throw new Error('sink down'); } },
    { failure: 'rejects', sink: async () => { throw new Error('sink down'); } },
    { failure: 'never settles', sink: () => new Promise<void>(() => {}) },
  ];

  it.each(hostileSinks)('contains a sink that $failure', async ({ sink }) => {
    const unhandledRejections: unknown[] = [];
    const onUnhandledRejection = (reason: unknown): void => {
      unhandledRejections.push(reason);
    };
    process.on('unhandledRejection', onUnhandledRejection);

    try {
      const log = normalizePromoteWorkerLogger(sink);

      expect(log('diagnostic')).toBeUndefined();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandledRejections).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandledRejection);
    }
  });

  it('writes to console.warn when no sink is configured', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      normalizePromoteWorkerLogger(undefined)('diagnostic');

      expect(warn).toHaveBeenCalledWith('[promote-worker] diagnostic');
    } finally {
      warn.mockRestore();
    }
  });

  it('passes each message to the configured sink', () => {
    const messages: string[] = [];
    const log = normalizePromoteWorkerLogger((message) => { messages.push(message); });

    log('first');
    log('second');

    expect(messages).toEqual(['first', 'second']);
  });
});
