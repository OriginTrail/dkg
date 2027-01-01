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
 *   B. taking it back failed too: a record with a hash stays held for chain proof;
 *   C. a write lands late: in a store that runs updates one at a time it finds another record than the one it
 *      replaces and changes nothing. In a store that runs them side by side the job is not repeated by itself,
 *      also not when only the read before the first record failed: the failure record can land late as well;
 *   D. a lost claim and a refused cancel are not a failed attempt of this worker.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { StoreOperationTimeoutError } from '@origintrail-official/dkg-storage';
import type { AsyncLiftChainProofResolution, LiftJobHex, PublishOptions } from '../src/index.js';
import { DEFAULT_WALLET_LOCK_GRAPH_URI } from '../src/async-lift-control-plane.js';
import { isHeldForChainProof } from '../src/async-lift-retry-disposition.js';
import { kaVmPublishRequest } from '../../../scripts/testing/ka-vm-publish.js';
import { confirmedPublishResult, createAsyncLift2270Harness, expectFailed, scheduledDelay } from './_helpers/async-lift-2270-harness.js';
import { seedLegacyRawLiftTestJob } from './_helpers/legacy-raw-lift.js';
import { interceptJobWrites } from './_helpers/lift-job-writes.js';
import { RETRY_LANE, adapterRewrap, createStoreRejectionFixtures, rawLiftRequest, schedulerBusy, type FlushableStore } from './_helpers/store-rejection-2940.js';

type Kind = 'create' | 'update' | 'raw lift';
type Verdict = Extract<AsyncLiftChainProofResolution, { status: 'not-found' | 'inconclusive' }>['status'];

/** The store gave up waiting for a write (or a read) it had already started, so the outcome is unknown. */
const storeDeadline = (operation = 'replaceSubjectAndInsert') => new StoreOperationTimeoutError({
  backend: 'test-store', operation, timeoutMs: 1_000, outcome: 'indeterminate',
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
    const writeLock = store.replaceSubject.bind(store);
    let land: (() => Promise<void>) | undefined;
    let next: 'record' | 'lock' | 'rollback' | 'nothing' = 'record';
    const afterRecord = rollback ? 'rollback' : 'nothing';
    interceptJobWrites(store, async (status, write) => {
      if (next === 'record' && status === 'broadcast') {
        next = outcome === 'lock-write' ? 'lock' : afterRecord;
        if (outcome === 'late') land = write;
        if (outcome === 'landed' || outcome === 'lock-write') await write();
        if (outcome === 'lock-write') return;
        throw outcome === 'busy' ? schedulerBusy() : storeDeadline();
      }
      if (next === 'rollback' && status === 'validated') {
        next = 'nothing';
        if (rollback === 'late') land = write;
        throw rollback === 'busy' ? schedulerBusy() : storeDeadline();
      }
      await write();
    });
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

  /** Before the first attempt's record the write-ahead reads the job. That read meets the deadline. */
  function failFirstRead(attempt: number) {
    if (attempt !== 1) return;
    const { store } = h;
    const { query } = store;
    store.query = async () => {
      store.query = query;
      throw storeDeadline('query');
    };
  }

  /** From here on the store runs updates side by side, so it cannot check which record a write replaces. */
  function runUpdatesSideBySide() {
    Object.defineProperty(h.store, 'readGraphCapabilities', { value: { ...h.store.readGraphCapabilities, serialUpdates: false } });
  }

  /** A publisher whose adapter signs, awaits the write-ahead, and only then sends. */
  function publisherOf(kind: Kind, options: {
    verdict?: Verdict;
    beforeRecord?: (attempt: number) => Promise<void> | void;
    afterSend?: (attempt: number) => Promise<void> | void;
  } = {}) {
    const seen = { attempts: 0, sent: [] as LiftJobHex[] };
    const { verdict } = options;
    const execute = async ({ publishOptions }: { publishOptions: Pick<PublishOptions, 'onBeforeBroadcast'> }) => {
      const attempt = seen.attempts += 1;
      const txHash = attemptHash(attempt);
      await options.beforeRecord?.(attempt);
      try {
        await publishOptions.onBeforeBroadcast?.({ txHash, nonce: 7, operationKind: kind === 'update' ? 'update' : 'create' });
      } catch (hookError) {
        throw adapterRewrap(hookError);
      }
      seen.sent.push(txHash);
      await options.afterSend?.(attempt);
      const result = confirmedPublishResult();
      return { ...result, onChainResult: { ...result.onChainResult!, txHash } };
    };
    const publisher = h.createPublisher({
      ...RETRY_LANE,
      ...(verdict === undefined ? {} : {
        chainProofResolver: async () => ({ status: verdict }),
        knowledgeAssetVmPublishRecoveryResolver: async () => null,
      }),
      publishExecutor: execute,
      knowledgeAssetVmPublishHandler: { execute, finalizeRecovered: async () => undefined },
    });
    return { publisher, seen };
  }

  async function enqueue(publisher: ReturnType<typeof publisherOf>['publisher'], kind: Kind = 'create') {
    await stage();
    return kind === 'raw lift'
      ? seedLegacyRawLiftTestJob(h.store, rawLiftRequest(), { now: () => 1_000, idGenerator: () => 'raw-job-1' })
      : publisher.enqueueKnowledgeAssetVmPublish(requestOf(kind));
  }

  /** Another job, to see whether the wallet is free. */
  const enqueueAnother = (publisher: ReturnType<typeof publisherOf>['publisher']) =>
    publisher.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest({
      name: 'album-2', shareOperationId: 'share-op-2', intentKey: `sha256:${'2'.repeat(64)}`,
    }));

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

    it.each(['create', 'update', 'raw lift'] as const)('tries the same %s again when the job could not be read before its first record', async (kind) => {
      const { publisher, seen } = publisherOf(kind, { beforeRecord: failFirstRead });
      const jobId = await enqueue(publisher, kind);

      expectRecordedAsPreDispatchStoreRejection(expectFailed(await publisher.processNext('wallet-1')), storeDeadline('query'));

      h.advance(100);
      expect(await publisher.processNext('wallet-1')).toMatchObject({ jobId, status: 'finalized' });
      expect(seen).toEqual({ attempts: 2, sent: [attemptHash(2)] });
    });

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

    it.each(['create', 'update', 'raw lift'] as const)('stays stopped when the record of the %s never reached a store that runs updates side by side, until an operator retries it', async (kind) => {
      runUpdatesSideBySide();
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

    it.each(['lost', 'busy'] as const)('tries again when the record never reached a store that checks what a write replaces (roll-back: %s)', async (rollback) => {
      failFirstRecord('lost', rollback);
      const { publisher, seen } = publisherOf('create');
      const jobId = await enqueue(publisher);

      expectRecordedAsPreDispatchStoreRejection(expectFailed(await publisher.processNext('wallet-1')), storeDeadline());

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
      const other = await enqueueAnother(publisher);
      h.advance(600_000);
      expect(await publisher.claimNext('wallet-1')).toBeNull();
      expect((await publisher.claimNext('wallet-2'))?.jobId).toBe(other);

      await publisher.recover();

      expect((await publisher.getStatus(jobId))?.status).toBe(end);
      expect(seen.sent).toEqual([]);
    });
  });

  describe('C. a write lands late', () => {
    /** Fail the first write of a failure record at its deadline too, and let it land when the returned function is called. */
    function failFirstFailureRecord() {
      let land: (() => Promise<void>) | undefined;
      interceptJobWrites(h.store, async (status, write) => {
        if (status !== 'failed' || land) return write();
        land = write;
        throw storeDeadline();
      });
      return async () => land!();
    }

    it('leaves the lease intact when the store runs updates side by side', async () => {
      runUpdatesSideBySide();
      const land = failFirstFailureRecord();
      const { publisher, seen } = publisherOf('create', { verdict: 'not-found', beforeRecord: failFirstRead });
      const id = await enqueue(publisher, 'create');
      await expect(publisher.processNext('wallet-1')).rejects.toThrow();
      const previous = await publisher.getStatus(id);
      expect(previous?.claim).toBeDefined();
      expect(await publisher.processNext('wallet-1')).toBeNull();
      expect(await publisher.getStatus(id)).toEqual(previous);
      expect(seen).toEqual({ attempts: 1, sent: [] });
      await land();
    });

    it.each(['wallet-1', 'wallet-2'])('leaves a newer claim to %s after a local fault', async wallet => {
      const land = failFirstFailureRecord();
      const first = publisherOf('create', { verdict: 'not-found', beforeRecord: failFirstRead });
      const second = publisherOf('create');
      const id = await enqueue(first.publisher, 'create');
      await expect(first.publisher.processNext('wallet-1')).rejects.toThrow();
      const previous = await first.publisher.getStatus(id);
      expect(previous?.claim).toBeDefined();
      h.advance(600_000);
      await second.publisher.recover();
      const fresh = await second.publisher.claimNext(wallet);
      expect(fresh?.claim.claimToken).not.toEqual(previous?.claim?.claimToken);
      expect(fresh?.jobId).toBe(id);
      expect(await first.publisher.processNext('wallet-1')).toBeNull();
      expect((await first.publisher.getStatus(id))?.claim).toEqual(fresh?.claim);
      await land();
      expect((await first.publisher.getStatus(id))?.claim).toEqual(fresh?.claim);
      expect(first.seen.sent).toEqual([]);
    });

    it('reclaims a failed local pre-send read once the store responds, without advancing time', async () => {
      const land = failFirstFailureRecord();
      const { publisher, seen } = publisherOf('create', { verdict: 'not-found', beforeRecord: failFirstRead });
      const jobId = await enqueue(publisher, 'create');
      await expect(publisher.processNext('wallet-1')).rejects.toThrow(storeDeadline().message);
      expect(await publisher.processNext('wallet-1')).toMatchObject({ jobId, status: 'finalized' });
      await land();
      expect((await publisher.getStatus(jobId))?.status).toBe('finalized');
      expect(seen.sent).toEqual([attemptHash(2)]);
    });

    // Each of these would replace or remove the hash of the transaction that the second attempt sent. The job would
    // then name another one, or look unsent and be sent again.
    it.each((['create', 'update'] as const).flatMap((kind) =>
      (['record', 'roll-back', 'failure record'] as const).flatMap((late) =>
        (['during', 'after'] as const).map((moment) => [late, kind, moment] as const))))(
      'the %s of the first attempt (%s), %s the second one, which has sent: its hash stays, and nothing is sent again',
      async (late, kind, moment) => {
        const land = late === 'failure record' ? failFirstFailureRecord() : undefined;
        const landWriteAhead = failFirstRecord(late === 'record' ? 'late' : 'lost', late === 'roll-back' ? 'late' : undefined);
        let afterLanding: Awaited<ReturnType<typeof publisher.getStatus>> | undefined;
        const { publisher, seen } = publisherOf(kind, {
          verdict: 'not-found',
          afterSend: async (attempt) => {
            if (attempt !== 2 || moment !== 'during') return;
            await (land ?? landWriteAhead)();
            afterLanding = await publisher.getStatus(jobId);
          },
        });
        const jobId = await enqueue(publisher, kind);
        const first = publisher.processNext('wallet-1');
        if (late === 'failure record') {
          await expect(first).rejects.toThrow();
          // The original worker has unwound. Its next turn can recover
          // exactly this local claim without a lease expiry or a sweep.
          expect(await publisher.processNext('wallet-2')).toBeNull();
        } else {
          expectFailed(await first);
          h.advance(100);
        }

        await publisher.processNext('wallet-1');
        if (moment === 'after') {
          await (land ?? landWriteAhead)();
          afterLanding = await publisher.getStatus(jobId);
        }

        expect(afterLanding).toMatchObject({ status: moment === 'during' ? 'broadcast' : 'finalized', broadcast: { txHash: attemptHash(2) } });
        for (let round = 0; round < 3; round += 1) {
          h.advance(600_000);
          await publisher.recover();
          await publisher.processNext('wallet-1');
        }
        expect(await publisher.getStatus(jobId)).toMatchObject({ status: 'finalized', broadcast: { txHash: attemptHash(2) } });
        expect(seen).toEqual({ attempts: 2, sent: [attemptHash(2)] });
      },
    );

    it.each(['record', 'roll-back'] as const)('the %s, before the second attempt starts: it changes nothing, and the job is sent once', async (late) => {
      const land = late === 'record' ? failFirstRecord('late') : failFirstRecord('lost', 'late');
      const { publisher, seen } = publisherOf('create', { verdict: 'inconclusive' });
      const jobId = await enqueue(publisher);
      const failed = expectFailed(await publisher.processNext('wallet-1'));

      await land();

      expect(await publisher.getStatus(jobId)).toEqual(failed);
      h.advance(100);
      expect(await publisher.processNext('wallet-1')).toMatchObject({ jobId, status: 'finalized' });
      expect(seen.sent).toEqual([attemptHash(2)]);
    });

    // The second attempt is `validated` as well, so its status alone would let the late record in.
    it.each(['create', 'update'] as const)('the record of the %s, while the second attempt is about to write its own: only the claim tells them apart, and the second hash is sent', async (kind) => {
      const land = failFirstRecord('late');
      let afterLanding: Awaited<ReturnType<typeof publisher.getStatus>> | undefined;
      const { publisher, seen } = publisherOf(kind, {
        verdict: 'inconclusive',
        beforeRecord: async (attempt) => {
          if (attempt !== 2) return;
          await land();
          afterLanding = await publisher.getStatus(jobId);
        },
      });
      const jobId = await enqueue(publisher, kind);
      expectFailed(await publisher.processNext('wallet-1'));
      h.advance(100);

      const done = await publisher.processNext('wallet-1');

      expect(afterLanding?.status).toBe('validated');
      expect(afterLanding?.broadcast).toBeUndefined();
      expect(done).toMatchObject({ jobId, status: 'finalized', broadcast: { txHash: attemptHash(2) } });
      expect(seen).toEqual({ attempts: 2, sent: [attemptHash(2)] });
    });

    // The first record can also be overtaken by the write that takes it back, and land right after it.
    it('the record, before the job is read again: its hash is seen and asked for on chain', async () => {
      const land = failFirstRecord('late');
      let open = false;
      interceptJobWrites(h.store, async (status, write) => {
        if (status === 'broadcast' && seen.attempts === 1) open = true;
        await write();
        if (open && status === 'validated') { open = false; await land(); }
      });
      const { publisher, seen } = publisherOf('create', { verdict: 'not-found' });
      const jobId = await enqueue(publisher);

      const failed = expectFailed(await publisher.processNext('wallet-1'));

      expect(open).toBe(false);
      expect(failed.broadcast?.txHash).toBe(attemptHash(1));
      expect(isHeldForChainProof(failed)).toBe(true);
      expect(await publisher.processNext('wallet-2')).toBeNull();
      h.advance(600_000);
      await publisher.recover();
      expect(await publisher.processNext('wallet-2')).toMatchObject({ jobId, status: 'finalized' });
      expect(seen).toEqual({ attempts: 2, sent: [attemptHash(2)] });
    });

    // Or it lands after that read. Nobody may be left with a live job that names a transaction nobody sent.
    it.each([
      ['create', 'inconclusive'],
      ['create', 'not-found'],
      ['update', 'not-found'],
      ['raw lift', 'inconclusive'],
      ['raw lift', undefined],
    ] as const)('the record of a %s, just before the failure is recorded (chain proof: %s): the failure replaces it, and the wallet is free', async (kind, verdict) => {
      const land = failFirstRecord('late');
      let landed: Awaited<ReturnType<typeof publisher.getStatus>> | undefined;
      interceptJobWrites(h.store, async (status, write) => {
        if (status === 'failed' && !landed) {
          await land();
          landed = await publisher.getStatus(jobId);
        }
        await write();
      });
      const { publisher, seen } = publisherOf(kind, { verdict });
      const jobId = await enqueue(publisher, kind);

      const failed = expectFailed(await publisher.processNext('wallet-1'));

      expect(landed).toMatchObject({ status: 'broadcast', broadcast: { txHash: attemptHash(1) } });
      expectRecordedAsPreDispatchStoreRejection(failed, storeDeadline());
      expect(failed.broadcast).toBeUndefined();
      expect(await publisher.getStatus(jobId)).toEqual(failed);
      const other = await enqueueAnother(publisher);
      expect((await publisher.claimNext('wallet-1'))?.jobId).toBe(other);
      h.advance(100);
      expect(await publisher.processNext('wallet-2')).toMatchObject({ jobId, status: 'finalized' });
      expect(seen).toEqual({ attempts: 2, sent: [attemptHash(2)] });
    });

    it('sends nothing when the store answered the record but changed nothing', async () => {
      let ignored = false;
      interceptJobWrites(h.store, async (status, write) => {
        // What a store answers when the record that the update replaces is not there: no error.
        if (status === 'broadcast' && !ignored) { ignored = true; return; }
        await write();
      });
      const { publisher, seen } = publisherOf('create');
      const jobId = await enqueue(publisher);

      const failed = expectFailed(await publisher.processNext('wallet-1'));

      expect(ignored).toBe(true);
      expect(seen.sent).toEqual([]);
      expect(failed.failure).toMatchObject({ failedFromState: 'validated', code: 'workspace_unavailable' });
      expect(failed.failure.message).toContain('was not written');
      h.advance(100);
      expect(await publisher.processNext('wallet-1')).toMatchObject({ jobId, status: 'finalized' });
      expect(seen.sent).toEqual([attemptHash(2)]);
    });

    describe('in a store that runs updates side by side', () => {
      // The first record can be finished after the write that took it back, and after everything the next
      // attempt writes. Over the record of a transaction that was sent it would put a hash that never was.
      beforeEach(() => runUpdatesSideBySide());

      it.each([
        ['create', 'lost'],
        ['update', 'lost'],
        // The store never started the record, so the roll-back alone is open.
        ['create', 'busy'],
        ['update', 'busy'],
      ] as const)('the roll-back (%s, record %s): no second attempt starts while it is open', async (kind, record) => {
        failFirstRecord(record, 'late');
        const { publisher, seen } = publisherOf(kind, { verdict: 'inconclusive' });
        const jobId = await enqueue(publisher, kind);

        for (let round = 0; round < 3; round += 1) {
          await publisher.processNext('wallet-1');
          h.advance(600_000); // past the pause before a retry, and past the lease
          await publisher.recover();
        }

        expect(seen).toEqual({ attempts: 1, sent: [] });
        const job = expectFailed(await publisher.getStatus(jobId));
        expect(job.timestamps.nextRetryAt).toBeUndefined();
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

      it.each(['create', 'update', 'raw lift'] as const)('the read before the first record (%s): no second attempt starts by itself', async (kind) => {
        const { publisher, seen } = publisherOf(kind, { beforeRecord: failFirstRead });
        const jobId = await enqueue(publisher, kind);

        const failed = expectFailed(await publisher.processNext('wallet-1'));

        expect(failed.failure).toMatchObject({ failedFromState: 'broadcast', code: 'rpc_unavailable' });
        expect(failed.failure.message).toContain(storeDeadline('query').message);
        expect(publisher.describeConfiguredRetryState(failed)).toMatchObject({ autoRetryEligible: false, waitingReason: 'operator' });
        h.advance(600_000);
        await publisher.recover();
        expect(await publisher.processNext('wallet-1')).toBeNull();
        expect(seen).toEqual({ attempts: 1, sent: [] });

        expect(await publisher.retry()).toBe(1);
        expect(await publisher.processNext('wallet-1')).toMatchObject({ jobId, status: 'finalized' });
        expect(seen.sent).toEqual([attemptHash(2)]);
      });

      // Why it waits: the late failure record hides the hash that was sent, so an attempt by itself would send again.
      it.each(['create', 'update'] as const)('the failure record of that read (%s), after the next attempt has sent: nothing is sent again', async (kind) => {
        const land = failFirstFailureRecord();
        const { publisher, seen } = publisherOf(kind, { verdict: 'not-found', beforeRecord: failFirstRead });
        await enqueue(publisher, kind);
        await expect(publisher.processNext('wallet-1')).rejects.toThrow(storeDeadline().message);
        h.advance(301_000); // nobody recorded a failure, so the claim has to run out
        await publisher.recover();
        await publisher.processNext('wallet-1');

        await land();
        for (let round = 0; round < 3; round += 1) {
          h.advance(600_000);
          await publisher.recover();
          await publisher.processNext('wallet-1');
        }

        expect(seen).toEqual({ attempts: 2, sent: [attemptHash(2)] });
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
      let waited = false;
      interceptJobWrites(h.store, async (status, write) => {
        if (status === 'broadcast' && !waited) {
          waited = true;
          h.advance(301_000);
        }
        await write();
      });
      const { publisher, seen } = publisherOf('create');
      const jobId = await enqueue(publisher);

      await publisher.processNext('wallet-1');

      const job = await publisher.getStatus(jobId);
      expect(job).toMatchObject({ status: 'accepted', retries: { retryCount: 0 } });
      expect(job?.failure).toBeUndefined();

      expect(await publisher.processNext('wallet-2')).toMatchObject({ jobId, status: 'finalized' });
      expect(seen.sent).toEqual([attemptHash(2)]);
    });

    it('makes a cancel wait for the record that is being written, and then refuses it', async () => {
      failFirstRecord('landed');
      const gate = { entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() };
      interceptJobWrites(h.store, async (status, write) => {
        if (status === 'broadcast') {
          gate.entered.resolve();
          await gate.release.promise;
        }
        await write();
      });
      const { publisher, seen } = publisherOf('create');
      const jobId = await enqueue(publisher);

      const attempt = publisher.processNext('wallet-1');
      await gate.entered.promise;
      let answer: string | undefined;
      const cancelled = publisher.cancel(jobId).then(() => 'removed', (error: Error) => error.message).then((text) => { answer = text; });
      // Without the job lock a cancel is refused within this time: the job already reads as claimed.
      await new Promise((resolve) => { setTimeout(resolve, 50); });
      expect(answer).toBeUndefined();
      gate.release.resolve();

      expectFailed(await attempt);
      await cancelled;
      expect(answer).toMatch(/^Only accepted LiftJobs can be cancelled/);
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
