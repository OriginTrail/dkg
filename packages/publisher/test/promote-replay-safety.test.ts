import { describe, expect, it } from 'vitest';
import {
  StoreOperationTimeoutError,
  StoreSchedulerBusyError,
  UnsupportedTripleStoreCapabilityError,
  isStoreOperationTimeoutError,
} from '@origintrail-official/dkg-storage';

import {
  classifyExactSwmGraphReplaceFailure,
  classifyPromoteCompanionSettlementFailure,
  createPromotePostCommitFailure,
  createPromoteRetryableFailure,
  getPromoteFailureDisposition,
  isPromoteReplaySafeError,
  isPromoteRetryableFailure,
  isStoreOperationProvenNotStarted,
  runPromoteCommittedFinalization,
} from '../src/promote-replay-safety.js';
import { getPromoteSwmCommit, recordPromoteSwmCommit } from '../src/promote-swm-commit-evidence.js';

function schedulerBusy(): StoreSchedulerBusyError {
  return new StoreSchedulerBusyError(
    'queue_wait_timeout', 'normal', 'publisher.promoteWmToSwm.finalize', { storeOperation: 'insert' },
  );
}

describe('promote replay safety', () => {
  it('gives the same storage failure phase-specific prerequisite, exact-commit, and finalization dispositions', async () => {
    const failure = new StoreOperationTimeoutError({
      backend: 'managed-oxigraph', operation: 'replaceGraph', outcome: 'indeterminate',
    });
    const prerequisite = createPromoteRetryableFailure(failure);
    expect(getPromoteFailureDisposition(prerequisite)).toMatchObject({
      classification: 'transient', diagnostic: { code: 'PROMOTE_RETRYABLE_FAILURE' },
    });
    const commit = classifyExactSwmGraphReplaceFailure(failure);
    expect(getPromoteFailureDisposition(commit)).toMatchObject({
      classification: 'transient', diagnostic: { code: 'PROMOTE_REPLAY_SAFE_FAILURE' },
    });
    const finalization = await runPromoteCommittedFinalization(async () => { throw failure; })
      .catch((error: unknown) => error);
    expect(getPromoteFailureDisposition(finalization)).toMatchObject({
      classification: 'fatal', diagnostic: { code: 'PROMOTE_POST_COMMIT_FAILURE' },
    });
    expect(finalization).toMatchObject({ cause: failure });
  });

  it('preserves a scheduler admission rejection from the durable tail as a proven non-started failure', async () => {
    // The saturated-store signature from the field: the scheduler refuses the
    // finalization write before dispatch, so nothing in the tail mutated.
    const busy = schedulerBusy();
    await expect(runPromoteCommittedFinalization(async () => { throw busy; })).rejects.toBe(busy);
    expect(isStoreOperationProvenNotStarted(busy)).toBe(true);
    // The raw storage error keeps its own contract; the worker's storage-aware
    // classifier (not a publisher marker) retries it.
    expect(getPromoteFailureDisposition(busy)).toBeUndefined();
  });

  it.each([
    ['an indeterminate timeout', new StoreOperationTimeoutError({
      backend: 'managed-oxigraph', operation: 'insert', outcome: 'indeterminate',
    })],
    ['an untyped timeout', new StoreOperationTimeoutError({
      backend: 'managed-oxigraph', operation: 'insert',
    })],
    ['a capability refusal', new UnsupportedTripleStoreCapabilityError('replaceSubject', 'managed-oxigraph')],
    ['scheduler prose without the typed contract', new Error('Store scheduler queue wait timeout')],
    ['a busy lookalike missing the outcome tag', Object.assign(new Error('busy'), {
      code: 'STORE_SCHEDULER_BUSY', retryable: true, outcome: 'not_started',
      reason: 'queue_full', priority: 'normal', operation: 'x',
    })],
  ])('does not certify %s as proven non-started', async (_label, failure) => {
    expect(isStoreOperationProvenNotStarted(failure)).toBe(false);
    const finalization = await runPromoteCommittedFinalization(async () => { throw failure; })
      .catch((error: unknown) => error);
    expect(getPromoteFailureDisposition(finalization)).toMatchObject({
      classification: 'fatal', diagnostic: { code: 'PROMOTE_POST_COMMIT_FAILURE' },
    });
  });

  it('preserves a proven non-started durable-tail failure, but not a later observer failure', async () => {
    const failure = new StoreOperationTimeoutError({
      backend: 'managed-oxigraph', operation: 'insert', outcome: 'not_started',
    });
    await expect(runPromoteCommittedFinalization(async () => { throw failure; })).rejects.toBe(failure);
    expect(getPromoteFailureDisposition(createPromotePostCommitFailure(failure)))
      .toMatchObject({ classification: 'fatal', retryable: false });
  });

  describe('root-companion settlement failures', () => {
    const notStartedTimeout = () => new StoreOperationTimeoutError({
      backend: 'managed-oxigraph', operation: 'insert', outcome: 'not_started',
    });

    it('propagates a proven non-commit untouched', () => {
      for (const failure of [new Error('before dispatch'), notStartedTimeout(), schedulerBusy()]) {
        expect(classifyPromoteCompanionSettlementFailure(failure, false)).toBe(failure);
      }
    });

    it.each([
      ['a not-started store timeout', notStartedTimeout()],
      ['a scheduler admission rejection', schedulerBusy()],
    ])('retries %s only while the compound outcome is unknown', (_label, failure) => {
      const classified = classifyPromoteCompanionSettlementFailure(failure, undefined);
      expect(classified).not.toBe(failure);
      expect(classified).toMatchObject({
        name: 'PromoteRetryableFailureError', code: 'PROMOTE_RETRYABLE_FAILURE', cause: failure,
      });
      expect(getPromoteFailureDisposition(classified)).toMatchObject({
        classification: 'transient', retryable: true,
      });
      // A known compound commit keeps the same failure post-commit fatal.
      expect(getPromoteFailureDisposition(classifyPromoteCompanionSettlementFailure(failure, true)))
        .toMatchObject({ classification: 'fatal', retryable: false });
    });

    it.each([
      ['an indeterminate store timeout', new StoreOperationTimeoutError({
        backend: 'managed-oxigraph', operation: 'insert', outcome: 'indeterminate',
      })],
      ['an indeterminate exact-replace timeout', new StoreOperationTimeoutError({
        backend: 'managed-oxigraph', operation: 'replaceGraphAndSubject', outcome: 'indeterminate',
      })],
      ['an untyped error', new Error('settlement failed')],
      ['a generic retry marker', createPromoteRetryableFailure(new Error('settlement timed out'))],
      ['a capability refusal', new UnsupportedTripleStoreCapabilityError('replaceSubject', 'managed-oxigraph')],
    ])('keeps %s post-commit fatal after dispatch', (_label, failure) => {
      for (const committed of [undefined, true] as const) {
        const classified = classifyPromoteCompanionSettlementFailure(failure, committed);
        expect(classified).toMatchObject({
          name: 'PromotePostCommitFailureError', code: 'PROMOTE_POST_COMMIT_FAILURE', cause: failure,
        });
        expect(getPromoteFailureDisposition(classified)).toMatchObject({
          classification: 'fatal', retryable: false,
        });
      }
    });
  });

  describe('Shared Memory commit evidence (GH#2713)', () => {
    const timeout = (operation: string, outcome: 'indeterminate' | 'not_started') =>
      new StoreOperationTimeoutError({ backend: 'managed-oxigraph', operation, outcome });
    const finalization = (failure: unknown) => runPromoteCommittedFinalization(async () => { throw failure; })
      .catch((error: unknown) => error);

    it('records what each producer boundary knows about the commit', async () => {
      expect(getPromoteSwmCommit(await finalization(timeout('insert', 'indeterminate')))).toBe('committed');
      expect(getPromoteSwmCommit(await finalization('primitive rejection'))).toBe('committed');
      for (const failure of [new Error('settlement failed'), schedulerBusy()]) {
        expect(getPromoteSwmCommit(classifyPromoteCompanionSettlementFailure(failure, true))).toBe('committed');
        expect(getPromoteSwmCommit(classifyPromoteCompanionSettlementFailure(failure, undefined))).toBe('unproven');
        expect(getPromoteSwmCommit(classifyPromoteCompanionSettlementFailure(failure, false))).toBeUndefined();
      }
      expect(getPromoteSwmCommit(createPromotePostCommitFailure(new Error('no evidence')))).toBeUndefined();
    });

    it('never records on an error it did not create: the store can give one object to several shares', async () => {
      const notStarted = schedulerBusy();
      expect(await finalization(notStarted)).toBe(notStarted);
      const indeterminate = timeout('insert', 'indeterminate');
      expect(await finalization(indeterminate)).not.toBe(indeterminate);
      const settlement = schedulerBusy();
      for (const committed of [true, undefined, false]) classifyPromoteCompanionSettlementFailure(settlement, committed);
      const replace = timeout('replaceGraph', 'indeterminate');
      expect(classifyExactSwmGraphReplaceFailure(replace)).toBe(replace);
      for (const caught of [notStarted, indeterminate, settlement, replace]) expect(getPromoteSwmCommit(caught)).toBeUndefined();
    });

    it('keeps the record beside the error: identity, serialized form and disposition do not change', () => {
      const plain = createPromotePostCommitFailure(new Error('tail failed'));
      const before = { json: JSON.stringify(plain), keys: Reflect.ownKeys(plain), disposition: getPromoteFailureDisposition(plain) };
      expect(recordPromoteSwmCommit(plain, 'committed')).toBe(plain);
      expect({ json: JSON.stringify(plain), keys: Reflect.ownKeys(plain), disposition: getPromoteFailureDisposition(plain) }).toEqual(before);
      for (const value of [undefined, null, 'text', 7]) expect(getPromoteSwmCommit(value)).toBeUndefined();
    });
  });

  it('makes post-commit failures terminal even when their cause carries a retry marker', () => {
    const retryableCause = createPromoteRetryableFailure(new Error('observer failed'));
    const failure = createPromotePostCommitFailure(retryableCause);

    expect(failure).toMatchObject({
      name: 'PromotePostCommitFailureError',
      code: 'PROMOTE_POST_COMMIT_FAILURE',
      cause: retryableCause,
    });
    expect(getPromoteFailureDisposition(failure)).toEqual({
      classification: 'fatal',
      retryable: false,
      diagnostic: {
        name: 'PromotePostCommitFailureError',
        code: 'PROMOTE_POST_COMMIT_FAILURE',
      },
    });
  });

  it('preserves the generic retry disposition across Error serialization', () => {
    const failure = createPromoteRetryableFailure(new Error('domain-specific secret'));

    expect(isPromoteRetryableFailure(failure)).toBe(true);
    expect(failure).toMatchObject({
      name: 'PromoteRetryableFailureError',
      code: 'PROMOTE_RETRYABLE_FAILURE',
      cause: expect.any(Error),
    });
    expect(getPromoteFailureDisposition(failure)).toEqual({
      classification: 'transient',
      retryable: true,
      diagnostic: {
        name: 'PromoteRetryableFailureError',
        code: 'PROMOTE_RETRYABLE_FAILURE',
      },
    });

    const serialized = JSON.parse(JSON.stringify(failure)) as unknown;
    expect(serialized).toEqual({
      name: 'PromoteRetryableFailureError',
      code: 'PROMOTE_RETRYABLE_FAILURE',
    });
    expect(isPromoteRetryableFailure(serialized)).toBe(true);
    expect(getPromoteFailureDisposition(serialized)).toEqual({
      classification: 'transient',
      retryable: true,
      diagnostic: {
        name: 'PromoteRetryableFailureError',
        code: 'PROMOTE_RETRYABLE_FAILURE',
      },
    });
  });

  it('fails closed for lookalike and hostile generic retry markers', () => {
    expect(isPromoteRetryableFailure({
      code: 'PROMOTE_RETRYABLE_FAILURE_LOOKALIKE',
    })).toBe(false);
    expect(isPromoteRetryableFailure(Object.defineProperty({}, 'code', {
      get: () => { throw new Error('hostile getter'); },
    }))).toBe(false);
  });

  it('certifies only an indeterminate exact SWM graph replacement at the producer boundary', () => {
    const replaceFailure = new StoreOperationTimeoutError({
      backend: 'managed-oxigraph',
      operation: 'replaceGraph',
      outcome: 'indeterminate',
    });

    expect(isPromoteReplaySafeError(replaceFailure)).toBe(false);
    const classified = classifyExactSwmGraphReplaceFailure(replaceFailure);
    expect(classified).toBe(replaceFailure);
    expect(isStoreOperationTimeoutError(classified)).toBe(true);
    expect(isPromoteReplaySafeError(classified)).toBe(true);
    expect(getPromoteFailureDisposition(classified)).toEqual({
      classification: 'transient',
      retryable: true,
      diagnostic: {
        name: 'PromoteReplaySafeError',
        code: 'PROMOTE_REPLAY_SAFE_FAILURE',
      },
    });
  });

  it.each([
    ['not-started replace', 'replaceGraph', 'not_started'],
    ['indeterminate insert', 'insert', 'indeterminate'],
    ['indeterminate read', 'query', 'indeterminate'],
  ] as const)('does not certify %s', (_label, operation, outcome) => {
    const failure = new StoreOperationTimeoutError({
      backend: 'managed-oxigraph',
      operation,
      outcome,
    });

    const classified = classifyExactSwmGraphReplaceFailure(failure);
    expect(classified).toBe(failure);
    expect(isPromoteReplaySafeError(classified)).toBe(false);
    expect(getPromoteFailureDisposition(classified)).toBeUndefined();
  });

  it('rejects a structurally identical marker that did not originate at the producer boundary', () => {
    const forgedShape = Object.freeze({
      code: 'STORE_OPERATION_TIMEOUT',
      retryable: true,
      backend: 'managed-oxigraph',
      operation: 'replaceGraph',
      storeOperation: 'replaceGraph',
      outcome: 'indeterminate',
    });

    expect(isStoreOperationTimeoutError(forgedShape)).toBe(true);
    expect(isPromoteReplaySafeError(forgedShape)).toBe(false);
    expect(getPromoteFailureDisposition(forgedShape)).toBeUndefined();
  });

  it.each([
    ['plain error', new Error('replace failed')],
    ['unclassified timeout', new StoreOperationTimeoutError({
      backend: 'managed-oxigraph',
      operation: 'replaceGraph',
      outcome: 'indeterminate',
    })],
    ['wrong operation', new StoreOperationTimeoutError({
      backend: 'managed-oxigraph',
      operation: 'insert',
      outcome: 'indeterminate',
    })],
  ])('fails closed for an untrusted marker with %s', (_label, malformed) => {
    expect(isPromoteReplaySafeError(malformed)).toBe(false);
  });
});
