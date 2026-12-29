/**
 * A write-ahead that fails: the job's record of a signed transaction (`broadcast` plus its hash)
 * could not be written, or not in time. The adapter awaits that hook before the send, so nothing was
 * sent, whatever the store answered. With both proofs (no durable write-ahead, and the persisted
 * record back at 'validated') the job is tried again by itself.
 *
 * A store deadline leaves the write itself open: it may be lost, may have landed, or may still land
 * later. Every row here goes through the public queue entry points, counts the sends, and reads the
 * persisted record back:
 *
 *   A. the record could be taken back: the same job is tried again, and one publication is sent;
 *   B. taking it back failed too: the job is not repeated by itself, and a record with a hash stays held
 *      for chain proof;
 *   C. a write lands late: the record, or the one that takes it back, also in a store that runs updates
 *      side by side;
 *   D. a lost claim and a refused cancel are not a failed attempt of this worker.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { StoreOperationTimeoutError } from '@origintrail-official/dkg-storage';
import type { AsyncLiftChainProofResolution, LiftJobHex } from '../src/index.js';
import { CONTROL_STATUS, DEFAULT_WALLET_LOCK_GRAPH_URI } from '../src/async-lift-control-plane.js';
import { isHeldForChainProof } from '../src/async-lift-retry-disposition.js';
import { kaVmPublishRequest } from '../../../scripts/testing/ka-vm-publish.js';
import { confirmedPublishResult, createAsyncLift2270Harness, expectFailed, scheduledDelay } from './_helpers/async-lift-2270-harness.js';
import { seedLegacyRawLiftTestJob } from './_helpers/legacy-raw-lift.js';
import { RETRY_LANE, adapterRewrap, createStoreRejectionFixtures, rawLiftRequest, schedulerBusy, type FlushableStore } from './_helpers/store-rejection-2940.js';

type Kind = 'create' | 'update';
type Verdict = Extract<AsyncLiftChainProofResolution, { status: 'not-found' | 'inconclusive' }>['status'];

/** The store gave up waiting for a write it had already started, so the outcome is unknown. */
const storeDeadline = () => new StoreOperationTimeoutError({
  backend: 'test-store', operation: 'replaceSubjectAndInsert', timeoutMs: 1_000, outcome: 'indeterminate',
});
/** Each attempt signs its own transaction. */
const attemptHash = (attempt: number) => `0x${attempt.toString(16).padStart(64, '0')}` as LiftJobHex;
const requestOf = (kind: Kind) =>
  kaVmPublishRequest(kind === 'update' ? { vmCurrentAssertion: 'aa'.repeat(32) } : {});

describe('a failed write-ahead before the publish transaction is sent', () => {
  const h = createAsyncLift2270Harness();
  const { stage, expectRecordedAsPreDispatchStoreRejection } = createStoreRejectionFixtures(h);

  beforeEach(() => h.reset());

  /**
   * Fail the FIRST write of a 'broadcast' record with an unknown outcome:
   *   lost        the write never reaches the store;
   *   landed      it is stored, but the caller sees the deadline;
   *   late        it is stored when the test calls the returned function;
   *   busy        the store's queue refuses it before it starts, so this outcome is known;
   *   lock-write  it is stored, and the renewal of the wallet lock after it meets the deadline.
   * `rollback` fails the write that takes the record back as well: `lost` or `late` at the deadline, or
   * `busy`, refused by the store's queue before it started.
   */
  function failFirstRecord(
    outcome: 'lost' | 'landed' | 'late' | 'busy' | 'lock-write',
    rollback?: 'lost' | 'late' | 'busy',
  ) {
    const { store } = h;
    const writeJob = store.replaceSubjectAndInsert.bind(store);
    const writeLock = store.replaceSubject.bind(store);
    let land: (() => Promise<void>) | undefined;
    let next: 'record' | 'lock' | 'rollback' | 'nothing' = 'record';
    const afterRecord = rollback ? 'rollback' : 'nothing';
    store.replaceSubjectAndInsert = async (...args) => {
      const status = args[2].find((quad) => quad.predicate === CONTROL_STATUS)?.object;
      if (next === 'record' && status === '"broadcast"') {
        next = outcome === 'lock-write' ? 'lock' : afterRecord;
        if (outcome === 'late') land = () => writeJob(...args);
        if (outcome === 'landed' || outcome === 'lock-write') await writeJob(...args);
        if (outcome === 'lock-write') return;
        throw outcome === 'busy' ? schedulerBusy() : storeDeadline();
      }
      if (next === 'rollback' && status === '"validated"') {
        next = 'nothing';
        if (rollback === 'late') land = () => writeJob(...args);
        throw rollback === 'busy' ? schedulerBusy() : storeDeadline();
      }
      return writeJob(...args);
    };
    store.replaceSubject = async (...args) => {
      if (next !== 'lock') return writeLock(...args);
      next = afterRecord;
      await writeLock(...args);
      throw storeDeadline();
    };
    return async () => {
      if (!land) throw new Error('no write is waiting');
      await land();
    };
  }

  /** A publisher whose adapter signs, awaits the write-ahead, and only then sends. */
  function publisherOf(kind: Kind, options: {
    verdict?: Verdict;
    beforeRecord?: (attempt: number) => Promise<void> | void;
    afterSend?: (attempt: number) => Promise<void> | void;
  } = {}) {
    const seen = { attempts: 0, sent: [] as LiftJobHex[] };
    const { verdict } = options;
    const publisher = h.createPublisher({
      ...RETRY_LANE,
      ...(verdict === undefined ? {} : {
        chainProofResolver: async () => ({ status: verdict }),
        knowledgeAssetVmPublishRecoveryResolver: async () => null,
      }),
      knowledgeAssetVmPublishHandler: {
        execute: async (input) => {
          const attempt = seen.attempts += 1;
          const txHash = attemptHash(attempt);
          await options.beforeRecord?.(attempt);
          try {
            await input.publishOptions.onBeforeBroadcast?.({ txHash, nonce: 7, operationKind: kind });
          } catch (hookError) {
            throw adapterRewrap(hookError);
          }
          seen.sent.push(txHash);
          await options.afterSend?.(attempt);
          const result = confirmedPublishResult();
          return { ...result, onChainResult: { ...result.onChainResult!, txHash } };
        },
        finalizeRecovered: async () => undefined,
      },
    });
    return { publisher, seen };
  }

  async function enqueue(publisher: ReturnType<typeof publisherOf>['publisher'], kind: Kind = 'create') {
    await stage();
    return publisher.enqueueKnowledgeAssetVmPublish(requestOf(kind));
  }

  describe('A. the record could be taken back', () => {
    it.each((['create', 'update'] as const).flatMap((kind) =>
      (['lost', 'landed', 'lock-write'] as const).map((outcome) => [kind, outcome] as const)))(
      'tries the same %s again and sends it once (first write: %s)',
      async (kind, outcome) => {
        failFirstRecord(outcome);
        const { publisher, seen } = publisherOf(kind);
        const jobId = await enqueue(publisher, kind);

        const failed = expectFailed(await publisher.processNext('wallet-1'));

        expectRecordedAsPreDispatchStoreRejection(failed, storeDeadline());
        expect(publisher.describeConfiguredRetryState(failed)).toMatchObject({ autoRetryEligible: true, waitingReason: 'backoff' });
        expect(scheduledDelay(failed)).toBe(100);
        expect(seen.sent).toEqual([]);

        h.advance(100);
        const finalized = await publisher.processNext('wallet-1');

        expect(finalized).toMatchObject({ jobId, status: 'finalized', retries: { retryCount: 1 } });
        expect(finalized?.broadcast).toMatchObject({ txHash: attemptHash(2), operationKind: kind });
        expect(seen).toEqual({ attempts: 2, sent: [attemptHash(2)] });
        h.advance(600_000);
        expect(await publisher.claimNext('wallet-1')).toBeNull();
      },
    );

    it('ends visibly after the default ten retries when the write-ahead can never succeed', async () => {
      (h.store as unknown as FlushableStore).flush = async () => {
        throw new Error('ENOSPC: no space left on device');
      };
      const { publisher, seen } = publisherOf('create');
      const jobId = await enqueue(publisher);

      let failed = expectFailed(await publisher.processNext('wallet-1'));
      for (let retry = 1; retry <= 10; retry += 1) {
        expect(failed.timestamps.nextRetryAt).toBeDefined();
        h.advance(RETRY_LANE.retryBackoffMaxMs);
        failed = expectFailed(await publisher.processNext('wallet-1'));
        expect(failed.retries.retryCount).toBe(retry);
      }

      expect(failed.jobId).toBe(jobId);
      expect(failed.failure.message).toContain('ENOSPC');
      expect(failed.timestamps.nextRetryAt).toBeUndefined();
      expect(publisher.describeConfiguredRetryState(failed)).toEqual({
        autoRetryEligible: false,
        waitingReason: 'exhausted',
        blocker: expect.objectContaining({ code: 'retry_budget_spent' }),
      });
      h.advance(600_000);
      expect(await publisher.claimNext('wallet-1')).toBeNull();
      expect(seen).toEqual({ attempts: 11, sent: [] });
    });
  });

  describe('B. taking the record back failed too', () => {
    /** Nothing in the record says that a transaction exists, and nothing is scheduled. */
    function expectStopped(publisher: ReturnType<typeof publisherOf>['publisher'], failed: ReturnType<typeof expectFailed>) {
      expect(failed.failure).toMatchObject({ failedFromState: 'broadcast', code: 'rpc_unavailable' });
      expect(failed.broadcast).toBeUndefined();
      expect(failed.timestamps.nextRetryAt).toBeUndefined();
      expect(publisher.describeConfiguredRetryState(failed)).toMatchObject({ autoRetryEligible: false, waitingReason: 'operator' });
    }

    it.each(['create', 'update'] as const)('stays stopped when the record of the %s never reached the store, until an operator retries it', async (kind) => {
      failFirstRecord('lost', 'lost');
      const { publisher, seen } = publisherOf(kind);
      const jobId = await enqueue(publisher, kind);

      expectStopped(publisher, expectFailed(await publisher.processNext('wallet-1')));

      h.advance(600_000);
      await publisher.recover();
      expect(await publisher.processNext('wallet-1')).toBeNull();
      expect(seen).toEqual({ attempts: 1, sent: [] });

      expect(await publisher.retry()).toBe(1);
      expect(await publisher.processNext('wallet-1')).toMatchObject({ jobId, status: 'finalized' });
      expect(seen.sent).toEqual([attemptHash(2)]);
    });

    it('stays stopped for a raw lift as well', async () => {
      failFirstRecord('lost', 'lost');
      let attempts = 0;
      const publisher = h.createPublisher({
        ...RETRY_LANE,
        publishExecutor: async (input) => {
          attempts += 1;
          try {
            await input.publishOptions.onBeforeBroadcast?.({ txHash: attemptHash(attempts), nonce: 7, operationKind: 'create' });
          } catch (hookError) {
            throw adapterRewrap(hookError);
          }
          return confirmedPublishResult();
        },
      });
      await stage();
      await seedLegacyRawLiftTestJob(h.store, rawLiftRequest(), { now: () => 1_000, idGenerator: () => 'raw-job-1' });

      expectStopped(publisher, expectFailed(await publisher.processNext('wallet-1')));

      h.advance(600_000);
      expect(await publisher.processNext('wallet-1')).toBeNull();
      expect(attempts).toBe(1);
    });

    // #2940: a write that provably never started can't land later, so this is not a new exception.
    it('tries again when taking the record back was refused before it started', async () => {
      failFirstRecord('lost', 'busy');
      const { publisher, seen } = publisherOf('create');
      const jobId = await enqueue(publisher);

      expectRecordedAsPreDispatchStoreRejection(expectFailed(await publisher.processNext('wallet-1')), schedulerBusy());

      h.advance(100);
      expect(await publisher.processNext('wallet-1')).toMatchObject({ jobId, status: 'finalized' });
      expect(seen.sent).toEqual([attemptHash(2)]);
    });

    it.each([
      // Only a create can be released by proven absence. An update stays held for an operator.
      ['create', 'inconclusive', 'failed'],
      ['create', 'not-found', 'accepted'],
      ['update', 'inconclusive', 'failed'],
      ['update', 'not-found', 'failed'],
    ] as const)('holds the %s when the record is in the store (chain proof: %s -> %s)', async (kind, verdict, end) => {
      failFirstRecord('landed', 'lost');
      const { publisher, seen } = publisherOf(kind, { verdict });
      const jobId = await enqueue(publisher, kind);

      const failed = expectFailed(await publisher.processNext('wallet-1'));

      expect(failed.failure).toMatchObject({ failedFromState: 'broadcast', code: 'rpc_unavailable' });
      expect(failed.broadcast?.txHash).toBe(attemptHash(1));
      expect(failed.timestamps.nextRetryAt).toBeUndefined();
      expect(isHeldForChainProof(failed)).toBe(true);
      expect(publisher.describeConfiguredRetryState(failed).autoRetryEligible).toBe(false);
      // The wallet stays bound to the hash, so its next job waits. Another wallet is free.
      const other = await publisher.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest({
        name: 'album-2', shareOperationId: 'share-op-2', intentKey: `sha256:${'2'.repeat(64)}`,
      }));
      h.advance(600_000);
      expect(await publisher.claimNext('wallet-1')).toBeNull();
      expect((await publisher.claimNext('wallet-2'))?.jobId).toBe(other);

      await publisher.recover();

      expect((await publisher.getStatus(jobId))?.status).toBe(end);
      expect(seen.sent).toEqual([]);
    });
  });

  describe('C. a write lands late', () => {
    // Over the record of a second transaction, the write that takes the first record back would remove its
    // hash. The job would read as unsent and be sent once more, and nobody would ask the chain. So there is
    // no second attempt.
    it.each(['create', 'update'] as const)('the roll-back (%s): no second attempt starts while it is open', async (kind) => {
      failFirstRecord('lost', 'late');
      const { publisher, seen } = publisherOf(kind, { verdict: 'inconclusive' });
      const jobId = await enqueue(publisher, kind);

      for (let round = 0; round < 3; round += 1) {
        await publisher.processNext('wallet-1');
        h.advance(100);
        await publisher.recover();
      }

      expect(seen).toEqual({ attempts: 1, sent: [] });
      const job = expectFailed(await publisher.getStatus(jobId));
      expect(publisher.describeConfiguredRetryState(job)).toMatchObject({ autoRetryEligible: false, waitingReason: 'operator' });
    });

    it('the roll-back, after the failure was recorded: the unsent job goes back to the queue and is sent once', async () => {
      const land = failFirstRecord('lost', 'late');
      const { publisher, seen } = publisherOf('create', { verdict: 'inconclusive' });
      const jobId = await enqueue(publisher);
      expectFailed(await publisher.processNext('wallet-1'));

      await land();
      h.advance(600_000);
      await publisher.recover();

      expect(await publisher.processNext('wallet-1')).toMatchObject({ jobId, status: 'finalized' });
      expect(seen.sent).toEqual([attemptHash(2)]);
    });

    it('the record, after the failure was recorded: the record has a hash again, so the job is not repeated', async () => {
      const land = failFirstRecord('late');
      const { publisher, seen } = publisherOf('create', { verdict: 'inconclusive' });
      const jobId = await enqueue(publisher);
      expectFailed(await publisher.processNext('wallet-1'));

      await land();
      h.advance(600_000);
      expect(await publisher.processNext('wallet-2')).toBeNull();
      await publisher.recover();

      expect(await publisher.getStatus(jobId)).toMatchObject({ status: 'broadcast', broadcast: { txHash: attemptHash(1) } });
      expect(seen).toEqual({ attempts: 1, sent: [] });
    });

    it('the record, during the second attempt and before its own: the claim fence stops the send', async () => {
      const land = failFirstRecord('late');
      const { publisher, seen } = publisherOf('create', {
        verdict: 'inconclusive',
        beforeRecord: async (attempt) => { if (attempt === 2) await land(); },
      });
      const jobId = await enqueue(publisher);
      expectFailed(await publisher.processNext('wallet-1'));
      h.advance(100);

      await publisher.processNext('wallet-2');

      expect(await publisher.getStatus(jobId)).toMatchObject({ status: 'broadcast', broadcast: { txHash: attemptHash(1) } });
      expect(seen).toEqual({ attempts: 2, sent: [] });
    });

    // The write that takes the record back can overtake it at the store's door. The failure record is sent
    // after that one was answered, so the first record lands before it and no second hash is there yet.
    it.each([
      ['before the job is read again: its hash is seen and the job is held', 'after "validated"', 0],
      ['before the failure is recorded, which replaces it: the job is tried again', 'before "failed"', 1],
    ] as const)('the record, overtaken by the write that takes it back, %s', async (_name, moment, sends) => {
      const land = failFirstRecord('late');
      const { store } = h;
      const writeJob = store.replaceSubjectAndInsert.bind(store);
      let open = false;
      store.replaceSubjectAndInsert = async (...args) => {
        const status = args[2].find((quad) => quad.predicate === CONTROL_STATUS)?.object;
        if (open && moment === `before ${status}`) { open = false; await land(); }
        if (status === '"broadcast"' && seen.attempts === 1) open = true;
        await writeJob(...args);
        if (open && moment === `after ${status}`) { open = false; await land(); }
      };
      const { publisher, seen } = publisherOf('create', { verdict: 'inconclusive' });
      const jobId = await enqueue(publisher);

      const failed = expectFailed(await publisher.processNext('wallet-1'));
      expect(open).toBe(false);
      expect(isHeldForChainProof(failed)).toBe(sends === 0);
      h.advance(600_000);
      await publisher.recover();
      await publisher.processNext('wallet-2');

      expect(await publisher.getStatus(jobId)).toMatchObject({ broadcast: { txHash: attemptHash(sends + 1) } });
      expect(seen.sent).toEqual(sends === 0 ? [] : [attemptHash(2)]);
    });

    describe('in a store that runs updates side by side', () => {
      // The first record can be finished after the write that took it back, and after everything the next
      // attempt writes. Over the record of a transaction that was sent it would put a hash that never was.
      beforeEach(() => {
        Object.defineProperty(h.store, 'readGraphCapabilities', { value: { ...h.store.readGraphCapabilities, serialUpdates: false } });
      });

      it.each([
        ['create', 'inconclusive', 'broadcast', 0, 'stored'],
        ['create', 'not-found', 'finalized', 1, 'stored'],
        ['update', 'not-found', 'broadcast', 0, 'stored'],
        // That the store never started the roll-back says nothing about the record.
        ['create', 'not-found', 'finalized', 1, 'refused'],
      ] as const)('the record of a %s, chain proof %s: no second attempt before it lands, ends as %s after %i send(s) (roll-back %s)', async (kind, verdict, end, sends, rollback) => {
        const land = failFirstRecord('late', rollback === 'refused' ? 'busy' : undefined);
        const { publisher, seen } = publisherOf(kind, { verdict });
        const jobId = await enqueue(publisher, kind);

        const failed = expectFailed(await publisher.processNext('wallet-1'));
        expect(failed.timestamps.nextRetryAt).toBeUndefined();
        h.advance(600_000);
        await publisher.recover();
        expect(await publisher.processNext('wallet-2')).toBeNull();
        expect(seen).toEqual({ attempts: 1, sent: [] });

        await land();
        await publisher.recover();
        await publisher.processNext('wallet-3');
        expect((await publisher.getStatus(jobId))?.status).toBe(end);
        expect(seen.sent).toHaveLength(sends);
      });

      it('holds the job as well when the store does not say how it runs updates', async () => {
        Object.defineProperty(h.store, 'readGraphCapabilities', { value: undefined });
        failFirstRecord('late');
        const { publisher, seen } = publisherOf('create');
        await enqueue(publisher);

        const failed = expectFailed(await publisher.processNext('wallet-1'));

        expect(publisher.describeConfiguredRetryState(failed)).toMatchObject({ autoRetryEligible: false, waitingReason: 'operator' });
        h.advance(600_000);
        expect(await publisher.processNext('wallet-1')).toBeNull();
        expect(seen).toEqual({ attempts: 1, sent: [] });
      });

      it('tries again when the store refused the record before it started, as since #2940', async () => {
        failFirstRecord('busy');
        const { publisher, seen } = publisherOf('create');
        const jobId = await enqueue(publisher);

        expectRecordedAsPreDispatchStoreRejection(expectFailed(await publisher.processNext('wallet-1')), schedulerBusy());

        h.advance(100);
        expect(await publisher.processNext('wallet-1')).toMatchObject({ jobId, status: 'finalized' });
        expect(seen.sent).toEqual([attemptHash(2)]);
      });
    });
  });

  describe('D. a lost claim or a cancel during the write-ahead', () => {
    it('leaves the job to its new owner when another worker has claimed it', async () => {
      const second = publisherOf('create');
      let takenOver: string | undefined;
      const first = publisherOf('create', {
        beforeRecord: async () => {
          h.advance(301_000); // the claim lease has run out
          await second.publisher.recover();
          takenOver = (await second.publisher.claimNext('wallet-2'))?.jobId;
        },
      });
      const jobId = await enqueue(first.publisher);

      await first.publisher.processNext('wallet-1');

      expect(takenOver).toBe(jobId);
      const job = await first.publisher.getStatus(jobId);
      expect(job).toMatchObject({ status: 'claimed', claim: { walletId: 'wallet-2' }, retries: { retryCount: 0 } });
      expect(job?.failure).toBeUndefined();
      expect(first.seen.sent).toEqual([]);
    });

    it('records no failed attempt when the wallet lock is gone', async () => {
      const { publisher, seen } = publisherOf('create', {
        beforeRecord: async (attempt) => {
          if (attempt === 1) await h.store.dropGraph(DEFAULT_WALLET_LOCK_GRAPH_URI);
        },
      });
      const jobId = await enqueue(publisher);

      await publisher.processNext('wallet-1');

      const job = await publisher.getStatus(jobId);
      expect(job?.failure).toBeUndefined();
      expect(job?.timestamps.nextRetryAt).toBeUndefined();
      expect(job?.retries.retryCount).toBe(0);
      expect(seen.sent).toEqual([]);
    });

    it('gives the job back uncounted when the lease runs out while the record is written', async () => {
      failFirstRecord('lost');
      const { store } = h;
      const writeJob = store.replaceSubjectAndInsert.bind(store);
      let waited = false;
      store.replaceSubjectAndInsert = async (...args) => {
        const isRecord = args[2].some((quad) => quad.predicate === CONTROL_STATUS && quad.object === '"broadcast"');
        if (isRecord && !waited) {
          waited = true;
          h.advance(301_000);
        }
        return writeJob(...args);
      };
      const { publisher, seen } = publisherOf('create');
      const jobId = await enqueue(publisher);

      await publisher.processNext('wallet-1');

      const job = await publisher.getStatus(jobId);
      expect(job).toMatchObject({ status: 'accepted', retries: { retryCount: 0 } });
      expect(job?.failure).toBeUndefined();

      expect(await publisher.processNext('wallet-2')).toMatchObject({ jobId, status: 'finalized' });
      expect(seen.sent).toEqual([attemptHash(2)]);
    });

    it('refuses a cancel once the job is claimed, also while the record is written', async () => {
      failFirstRecord('landed');
      let cancelled: Promise<unknown> | undefined;
      const { publisher, seen } = publisherOf('create', {
        // Not awaited: the cancel waits for the same job lock that the write-ahead takes.
        beforeRecord: (attempt) => {
          if (attempt === 1) cancelled = publisher.cancel(jobId).then(() => 'removed', (error: Error) => error.message);
        },
      });
      const jobId = await enqueue(publisher);

      expectFailed(await publisher.processNext('wallet-1'));

      expect(await cancelled).toMatch(/^Only accepted LiftJobs can be cancelled/);
      expect(seen.sent).toEqual([]);
    });

    it('sends nothing for a job that was cancelled before its next attempt', async () => {
      failFirstRecord('landed');
      const { publisher, seen } = publisherOf('create');
      const jobId = await enqueue(publisher);
      expectFailed(await publisher.processNext('wallet-1'));

      expect(await publisher.retry()).toBe(1);
      await publisher.cancel(jobId);
      h.advance(600_000);

      expect(await publisher.processNext('wallet-1')).toBeNull();
      expect(await publisher.getStatus(jobId)).toBeNull();
      expect(seen).toEqual({ attempts: 1, sent: [] });
    });
  });
});
