import { describe, expect, it } from 'vitest';
import { MAX_UINT72_DECIMAL } from '@origintrail-official/dkg-core';
import { AsyncLiftJobConflictError, LiftJobPendingChainProofError, type KnowledgeAssetVmPublishRequest } from '@origintrail-official/dkg-publisher';
import { StoreOperationTimeoutError, StoreSchedulerBusyError } from '@origintrail-official/dkg-storage';
import { createKnowledgeAssetRouteHarness, CG_ID, ASSERTION_NAME, UINT72_OVERFLOW_DECIMAL, ROOTLESS_AUTHOR, rootlessIntent } from './_helpers/knowledge-asset-route.js';

describe('knowledge asset publish-errors', () => {
  const harness = createKnowledgeAssetRouteHarness();
  const { startWith, post } = harness;

  it('vm/publish-async rejects a pending predecessor before creating a job', async () => {
    await startWith({}, {
      resolveFinalizedAssertionVmPublishIntent: async () => {
        throw Object.assign(new Error('pending'), { code: 'KA_VM_CONFIRMATION_PENDING' });
      },
    }, {}, { enqueueKnowledgeAssetVmPublish: async () => { throw new Error('unexpected enqueue'); } });
    const res = await post('vm/publish-async', { contextGraphId: CG_ID });
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ code: 'KA_VM_CONFIRMATION_PENDING', retryable: true, jobCreated: false });
  });

  it('vm/publish-async preflights the immutable share snapshot before enqueue', async () => {
    let enqueueCalls = 0;
    await startWith({}, {
      resolveFinalizedAssertionVmPublishIntent: async () => ({
        contextGraphId: CG_ID,
        name: ASSERTION_NAME,
        shareOperationId: 'missing-share-op',
        roots: ['urn:test:root'],
        seal: {
          merkleRoot: `0x${'12'.repeat(32)}`,
          authorAddress: '0x1111111111111111111111111111111111111111',
          signature: {
            r: `0x${'34'.repeat(32)}`,
            vs: `0x${'56'.repeat(32)}`,
          },
          schemeVersion: 1,
        },
        sealChainId: '31337',
        sealKav10Address: '0x2222222222222222222222222222222222222222',
        sealFinalizedAtIso: '2026-01-01T00:00:00.000Z',
        sealMerkleRoot: `0x${'12'.repeat(32)}`,
        intentKey: `sha256:${'ab'.repeat(32)}`,
      }),
      preflightKnowledgeAssetVmPublishSnapshot: async () => {
        throw Object.assign(
          new Error('share snapshot missing; re-share before enqueue'),
          { code: 'PUBLISH_INTENT_STALE' },
        );
      },
    }, {}, {
      enqueueKnowledgeAssetVmPublish: async () => {
        enqueueCalls += 1;
        return 'job-should-not-exist';
      },
    });

    const res = await post('vm/publish-async', { contextGraphId: CG_ID });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('PUBLISH_INTENT_STALE');
    expect(String(res.body.error)).toContain('re-share');
    expect(res.body.jobCreated).toBe(false);
    expect(enqueueCalls).toBe(0);
  });

  it.each([
    ['queue full', () => new StoreSchedulerBusyError('queue_full', 'normal', 'query'), 'not_started'],
    ['queue wait', () => new StoreSchedulerBusyError('queue_wait_timeout', 'normal', 'query'), 'not_started'],
    ['structural busy', () => ({ ...new StoreSchedulerBusyError('queue_full', 'normal', 'query') }), 'not_started'],
    ['managed recovery', () => new StoreOperationTimeoutError({
      backend: 'oxigraph-server', operation: 'query', outcome: 'not_started',
      message: 'Store recovery in progress; query must be retried',
    }), 'not_started'],
    ['dispatched read timeout', () => new StoreOperationTimeoutError({
      backend: 'oxigraph-server', operation: 'query', timeoutMs: 30_000,
      message: 'Invalid store response: read deadline exceeded',
    }), 'indeterminate'],
  ] as const)('vm/publish-async retries the unchanged intent after preflight reports %s', async (_label, makeError, outcome) => {
    const failure = makeError();
    let pressured = true;
    const preflighted: KnowledgeAssetVmPublishRequest[] = [];
    const enqueued: KnowledgeAssetVmPublishRequest[] = [];
    const intent = rootlessIntent({
      shareOperationId: 'unchanged-share-2824',
      kaUal: `did:dkg:31337/${ROOTLESS_AUTHOR}/7`, kaNumber: '7', publicTripleCount: 1,
    });
    const originalIntent = structuredClone(intent);
    // Real snapshot resolution belongs to the focused agent operation tests.
    // Here the package boundary supplies failures to the HTTP admission policy.
    await startWith({}, {
      resolveFinalizedAssertionVmPublishIntent: async () => intent,
      preflightKnowledgeAssetVmPublishSnapshot: async (request: KnowledgeAssetVmPublishRequest) => {
        preflighted.push(request);
        if (pressured) throw failure;
      },
    }, {}, {
      enqueueKnowledgeAssetVmPublish: async (request: KnowledgeAssetVmPublishRequest) => {
        enqueued.push(request);
        return 'job-after-pressure';
      },
    });
    const rejected = await post('vm/publish-async', { contextGraphId: CG_ID });
    expect(preflighted).toEqual([originalIntent]);
    expect(rejected.status).toBe(503);
    expect(rejected.headers.get('Retry-After')).toBe('1');
    expect(rejected.body).toMatchObject({
      code: failure.code, retryable: true, outcome, jobCreated: false,
    });
    expect(rejected.body).not.toHaveProperty('jobId');
    expect(String(rejected.body.error)).not.toMatch(/re-share|stale/i);
    expect(enqueued).toEqual([]);

    pressured = false;
    const accepted = await post('vm/publish-async', { contextGraphId: CG_ID });
    expect(accepted.status).toBe(202);
    expect(accepted.body).toMatchObject({ jobId: 'job-after-pressure', shareOperationId: intent.shareOperationId });
    expect(accepted.body).not.toHaveProperty('jobCreated');
    expect(preflighted).toEqual([originalIntent, originalIntent]);
    expect(enqueued).toEqual([originalIntent]);
    expect(enqueued[0]).toBe(intent);
  });

  it('vm/publish-async makes no no-job claim if enqueue persists and then throws', async () => {
    const jobs: string[] = [];
    await startWith({}, {
      resolveFinalizedAssertionVmPublishIntent: async () => ({ shareOperationId: 'enqueue-boundary' }),
      preflightKnowledgeAssetVmPublishSnapshot: async () => {},
    }, {}, {
      enqueueKnowledgeAssetVmPublish: async () => {
        jobs.push('persisted-job');
        throw new StoreOperationTimeoutError({ backend: 'oxigraph-server', operation: 'insert' });
      },
    });
    const response = await post('vm/publish-async', { contextGraphId: CG_ID });
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('1');
    expect(response.body).toMatchObject({ code: 'STORE_OPERATION_TIMEOUT', outcome: 'indeterminate' });
    expect(response.body).not.toHaveProperty('jobCreated');
    expect(jobs).toEqual(['persisted-job']);
  });

  it('vm/publish-async: KA_WORKSPACE_HEAD_CORRUPT → 503 { code, error, retryable }', async () => {
    // GH#2273 — a multi-valued SWM head now fails closed in the resolver during the
    // enqueue-time intent resolution. That is transient SERVER-side corruption the sync
    // repair heals, not a stale client intent: a 409 would tell the caller to re-share
    // for nothing, and pre-fix the code matched no catch branch and surfaced as a
    // generic 500. The 503 + retryable tells the caller to retry the SAME enqueue after
    // catch-up converges the head.
    let enqueueCalls = 0;
    await startWith({}, {
      resolveFinalizedAssertionVmPublishIntent: async () => {
        throw Object.assign(
          new Error('Corrupt graph-scoped SWM head for did:dkg:test/1: head carries 2 shareOperationId values (op-a, storage-ack-b)'),
          { code: 'KA_WORKSPACE_HEAD_CORRUPT' },
        );
      },
    }, {}, {
      enqueueKnowledgeAssetVmPublish: async () => {
        enqueueCalls += 1;
        return 'job-should-not-exist';
      },
    });

    const res = await post('vm/publish-async', { contextGraphId: CG_ID });
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('KA_WORKSPACE_HEAD_CORRUPT');
    expect(res.body.retryable).toBe(true);
    expect(String(res.body.error)).toContain('shareOperationId');
    expect(enqueueCalls).toBe(0);
  });

  it('vm/publish-async: LIFT_JOB_PENDING_CHAIN_PROOF → 503 { code, error, retryable: true, existingJobId }', async () => {
    // GH#2270 — a re-submit of a job that failed after a transaction may have been sent is
    // refused by admission: republishing it could double-publish. That is neither a client
    // mistake (the 409 conflict above would tell them to re-share for nothing) nor a node
    // bug — pre-fix this code matched no catch branch and surfaced as a generic 500.
    //
    // `retryable: false` is the honest half: NO lane in this build clears the hold by itself
    // (the chain-recovery loop never re-checks a failed KA-VM publish job), so a client that
    // kept retrying this enqueue would loop forever. The body says who can end it instead.
    await startWith({}, {
      resolveFinalizedAssertionVmPublishIntent: async () => ({
        contextGraphId: CG_ID,
        name: ASSERTION_NAME,
        shareOperationId: 'pending-proof-op',
        roots: ['urn:test:root'],
        seal: {
          merkleRoot: `0x${'12'.repeat(32)}`,
          authorAddress: '0x1111111111111111111111111111111111111111',
          signature: { r: `0x${'34'.repeat(32)}`, vs: `0x${'56'.repeat(32)}` },
          schemeVersion: 1,
        },
        sealChainId: '31337',
        sealKav10Address: '0x2222222222222222222222222222222222222222',
        sealFinalizedAtIso: '2026-01-01T00:00:00.000Z',
        sealMerkleRoot: `0x${'12'.repeat(32)}`,
        intentKey: `sha256:${'ab'.repeat(32)}`,
      }),
      preflightKnowledgeAssetVmPublishSnapshot: async () => {},
    }, {}, {
      enqueueKnowledgeAssetVmPublish: async () => {
        throw new LiftJobPendingChainProofError(
          'LiftJob job-7 failed as rpc_unavailable after a transaction may have been submitted; '
            + 'it cannot be republished until chain recovery proves the transaction absent',
          'job-7',
          // PR #2300 r1 — retryable is JOB-SPECIFIC, computed at the publisher's throw site from
          // hasAutomaticRecoveryExit; the route forwards whatever the error carries.
          true,
        );
      },
    });

    const res = await post('vm/publish-async', { contextGraphId: CG_ID });
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('LIFT_JOB_PENDING_CHAIN_PROOF');
    // GH#2270 PR-3 — TRUE when the proof-first dispatcher has a lane for this job (it re-checks
    // it every recover() tick and releases it on a proven verdict). Retrying this enqueue then
    // converges without an operator, which is exactly what `retryable` promises.
    expect(res.body.retryable).toBe(true);
    expect(res.body.retryable).not.toBe(false);
    expect(res.body.existingJobId).toBe('job-7');
    // GH#2942 - a thrower that carries no blocker adds no key: the body is exactly what it was.
    expect(res.body).not.toHaveProperty('blocker');
    // The message names the automatic lane FIRST and the by-id clear as the impatient-operator
    // exit, with the exact job to act on.
    expect(String(res.body.error)).toContain('Chain recovery re-checks this job');
    expect(String(res.body.error)).toContain('/api/publisher/clear-job');
    expect(String(res.body.error)).toContain('job-7');
    // The pre-PR-3 wording promised nobody was coming.
    expect(String(res.body.error)).not.toContain('No automatic lane resolves this');
    // GH#2270 follow-up (🔴 3824098486, 🔴 3824353564, 🔴 3824484756) — the command handed
    // back must be one that WORKS. A held job's clear needs the explicit override, and
    // retryability does not decide that: a recoverable job can still be `retry_recovery`. This is
    // asserted on the EMITTED body rather than the source, so an override left in dead source
    // cannot pass for a usable instruction.
    expect(String(res.body.error)).toContain('{"jobId":"job-7","allowPendingTransaction":true}');
  });

  it('vm/publish-async: LIFT_JOB_PENDING_CHAIN_PROOF forwards retryable: FALSE for an operator-only record [PR#2300 r1]', async () => {
    // The other polarity, so the route cannot pass by hardcoding `true`: a record with no
    // automatic exit (legacy no-nonce create, an update with no formable recognition) carries
    // false from the throw site, and the body stops promising convergence and points straight at
    // the by-id clear.
    await startWith({}, {
      resolveFinalizedAssertionVmPublishIntent: async () => ({
        contextGraphId: CG_ID,
        name: ASSERTION_NAME,
        shareOperationId: 'pending-proof-op-false',
        roots: ['urn:test:root'],
        seal: {
          merkleRoot: `0x${'12'.repeat(32)}`,
          authorAddress: '0x1111111111111111111111111111111111111111',
          signature: { r: `0x${'34'.repeat(32)}`, vs: `0x${'56'.repeat(32)}` },
          schemeVersion: 1,
        },
        sealChainId: '31337',
        sealKav10Address: '0x2222222222222222222222222222222222222222',
        sealFinalizedAtIso: '2026-01-01T00:00:00.000Z',
        sealMerkleRoot: `0x${'12'.repeat(32)}`,
        intentKey: `sha256:${'ab'.repeat(32)}`,
      }),
      preflightKnowledgeAssetVmPublishSnapshot: async () => {},
    }, {}, {
      enqueueKnowledgeAssetVmPublish: async () => {
        throw new LiftJobPendingChainProofError(
          'LiftJob job-8 failed as rpc_unavailable after a transaction may have been submitted; '
            + 'it cannot be republished until chain recovery proves the transaction absent',
          'job-8',
          false,
        );
      },
    });

    const res = await post('vm/publish-async', { contextGraphId: CG_ID });
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('LIFT_JOB_PENDING_CHAIN_PROOF');
    expect(res.body.retryable).toBe(false);
    expect(res.body.existingJobId).toBe('job-8');
    expect(res.body).not.toHaveProperty('blocker');
    expect(String(res.body.error)).toContain('no automatic exit');
    expect(String(res.body.error)).toContain('/api/publisher/clear-job');
    expect(String(res.body.error)).toContain('job-8');
    expect(String(res.body.error)).not.toContain('Chain recovery re-checks this job');
    // The other polarity of the same guarantee: BOTH retryable values must be handed a command
    // that can actually clear the job, which is what makes this pair discriminating rather than
    // a single-branch check that a reversal could satisfy.
    expect(String(res.body.error)).toContain('{"jobId":"job-8","allowPendingTransaction":true}');
  });

  it('vm/publish-async: LIFT_JOB_PENDING_CHAIN_PROOF forwards the publisher\'s blocker additively [GH#2942]', async () => {
    // The 503 says THAT the job is held and whether an automatic lane exists; the blocker says WHY,
    // in the vocabulary `retryState.blocker` uses. It rides beside the unchanged prose and
    // `retryable`, so a client that ignores it behaves exactly as before.
    await startWith({}, {
      resolveFinalizedAssertionVmPublishIntent: async () => ({
        contextGraphId: CG_ID,
        name: ASSERTION_NAME,
        shareOperationId: 'pending-proof-op-blocker',
        roots: ['urn:test:root'],
        seal: {
          merkleRoot: `0x${'12'.repeat(32)}`,
          authorAddress: '0x1111111111111111111111111111111111111111',
          signature: { r: `0x${'34'.repeat(32)}`, vs: `0x${'56'.repeat(32)}` },
          schemeVersion: 1,
        },
        sealChainId: '31337',
        sealKav10Address: '0x2222222222222222222222222222222222222222',
        sealFinalizedAtIso: '2026-01-01T00:00:00.000Z',
        sealMerkleRoot: `0x${'12'.repeat(32)}`,
        intentKey: `sha256:${'ab'.repeat(32)}`,
      }),
      preflightKnowledgeAssetVmPublishSnapshot: async () => {},
    }, {}, {
      enqueueKnowledgeAssetVmPublish: async () => {
        throw new LiftJobPendingChainProofError(
          'LiftJob job-9 failed as rpc_unavailable after a transaction may have been submitted; '
            + 'it cannot be republished until chain recovery proves the transaction absent',
          'job-9',
          false,
          {
            code: 'nonce_missing',
            summary: 'A CREATE needs the nonce its transaction reserved to prove it was never sent.',
            missing: ['nonce'],
          },
        );
      },
    });

    const res = await post('vm/publish-async', { contextGraphId: CG_ID });

    expect(res.status).toBe(503);
    expect(res.body.retryable).toBe(false);
    expect(res.body.blocker).toEqual({
      code: 'nonce_missing',
      summary: 'A CREATE needs the nonce its transaction reserved to prove it was never sent.',
      missing: ['nonce'],
    });
    expect(String(res.body.error)).toContain('no automatic exit');
  });

  it('vm/publish-async rejects before persisting when no runtime can claim jobs', async () => {
    let resolved = 0;
    let enqueued = 0;
    await startWith({}, {
      resolveFinalizedAssertionVmPublishIntent: async () => { resolved += 1; },
    }, {}, {
      enqueueKnowledgeAssetVmPublish: async () => { enqueued += 1; },
    }, null, {}, {
      available: false,
      reason: 'publisher_disabled',
      retryable: false,
      operatorActionRequired: true,
    });

    const res = await post('vm/publish-async', { contextGraphId: CG_ID });
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({
      code: 'async_publisher_unavailable',
      reason: 'publisher_disabled',
      retryable: false,
      operatorActionRequired: true,
    });
    expect(resolved).toBe(0);
    expect(enqueued).toBe(0);
  });

  it('vm/publish-async treats an empty-wallet runtime as operator-actionable', async () => {
    let enqueued = 0;
    await startWith({}, {}, {}, {
      enqueueKnowledgeAssetVmPublish: async () => { enqueued += 1; },
    }, { walletIds: [], wallets: [] }, { publisher: { enabled: true } }, {
      available: false,
      reason: 'no_publisher_wallets',
      retryable: false,
      operatorActionRequired: true,
    });

    const res = await post('vm/publish-async', { contextGraphId: CG_ID });
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({
      code: 'async_publisher_unavailable',
      reason: 'no_publisher_wallets',
      retryable: false,
      operatorActionRequired: true,
    });
    expect(enqueued).toBe(0);
  });

  it('vm/publish-async uses lifecycle no-wallet state when the runtime is null', async () => {
    let enqueued = 0;
    await startWith({}, {}, {}, {
      enqueueKnowledgeAssetVmPublish: async () => { enqueued += 1; },
    }, null, { publisher: { enabled: true } }, {
      available: false,
      reason: 'no_publisher_wallets',
      retryable: false,
      operatorActionRequired: true,
    });

    const res = await post('vm/publish-async', { contextGraphId: CG_ID });
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({
      reason: 'no_publisher_wallets', retryable: false, operatorActionRequired: true,
    });
    expect(enqueued).toBe(0);
  });

  it.each([
    {
      reason: 'publisher_starting' as const,
      retryable: true,
      operatorActionRequired: false,
    },
    {
      reason: 'publisher_startup_failed' as const,
      retryable: false,
      operatorActionRequired: true,
    },
  ])('vm/publish-async honors lifecycle $reason before intent resolution', async (availability) => {
    let resolved = 0;
    let enqueued = 0;
    await startWith({}, {
      resolveFinalizedAssertionVmPublishIntent: async () => { resolved += 1; },
    }, {}, {
      enqueueKnowledgeAssetVmPublish: async () => { enqueued += 1; },
    }, null, { publisher: { enabled: true } }, {
      available: false,
      ...availability,
    });

    const res = await post('vm/publish-async', { contextGraphId: CG_ID });
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({
      code: 'async_publisher_unavailable',
      ...availability,
    });
    expect(resolved).toBe(0);
    expect(enqueued).toBe(0);
  });

  it('vm/publish-async reports lifecycle startup failure as operator-actionable', async () => {
    await startWith({}, {}, {}, {}, null, { publisher: { enabled: true } }, {
      available: false,
      reason: 'publisher_startup_failed',
      retryable: false,
      operatorActionRequired: true,
    });

    const res = await post('vm/publish-async', { contextGraphId: CG_ID });
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({
      reason: 'publisher_startup_failed', retryable: false, operatorActionRequired: true,
    });
  });

  it.each(['PUBLISH_INTENT_STALE', 'PUBLISH_NOT_FULL_SHARE'] as const)('vm/publish-async rejects %s during intent resolution before preflight or enqueue', async (code) => {
    let preflightCalls = 0;
    let enqueueCalls = 0;
    await startWith({}, {
      resolveFinalizedAssertionVmPublishIntent: async () => {
        throw Object.assign(new Error('Re-share required before publishing'), { code });
      },
      preflightKnowledgeAssetVmPublishSnapshot: async () => { preflightCalls += 1; },
    }, {}, {
      enqueueKnowledgeAssetVmPublish: async () => {
        enqueueCalls += 1;
        return 'job-should-not-exist';
      },
    });

    const res = await post('vm/publish-async', { contextGraphId: CG_ID });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code, jobCreated: false });
    expect(String(res.body.error)).toContain('Re-share');
    expect(preflightCalls).toBe(0);
    expect(enqueueCalls).toBe(0);
  });

  it('vm/publish-async accepts uint72 publisher identity overrides into the immutable intent', async () => {
    const seenResolveOptions: any[] = [];
    const enqueuedIntents: any[] = [];

    await startWith({}, {
      resolveFinalizedAssertionVmPublishIntent: async (_contextGraphId: string, _name: string, opts: any) => {
        seenResolveOptions.push(opts);
        return {
          contextGraphId: CG_ID,
          name: ASSERTION_NAME,
          shareOperationId: 'share-with-options',
          roots: ['urn:test:options-root'],
          seal: {
            merkleRoot: `0x${'12'.repeat(32)}`,
            authorAddress: '0x1111111111111111111111111111111111111111',
            signature: {
              r: `0x${'34'.repeat(32)}`,
              vs: `0x${'56'.repeat(32)}`,
            },
            schemeVersion: 1,
          },
          sealChainId: '31337',
          sealKav10Address: '0x2222222222222222222222222222222222222222',
          sealFinalizedAtIso: '2026-01-01T00:00:00.000Z',
          sealMerkleRoot: `0x${'12'.repeat(32)}`,
          intentKey: `sha256:${'bc'.repeat(32)}`,
          publishEpochs: opts.publishEpochs,
          clearSharedMemoryAfter: opts.clearSharedMemoryAfter,
          pricingPolicy: opts.pricingPolicy,
          publisherNodeIdentityIdOverride: opts.publisherNodeIdentityIdOverride?.toString(),
        };
      },
      preflightKnowledgeAssetVmPublishSnapshot: async () => {},
    }, {}, {
      enqueueKnowledgeAssetVmPublish: async (intent: unknown) => {
        enqueuedIntents.push(intent);
        return 'job-options';
      },
    });

    const zeroRes = await post('vm/publish-async', {
      contextGraphId: CG_ID,
      options: {
        publishEpochs: 2,
        clearSharedMemoryAfter: true,
        pricingPolicy: 'full-content',
        publisherNodeIdentityIdOverride: '0',
      },
    });

    expect(zeroRes.status).toBe(202);
    expect(zeroRes.body.jobId).toBe('job-options');
    expect(seenResolveOptions).toHaveLength(1);
    expect(seenResolveOptions[0]).toMatchObject({
      publishEpochs: 2,
      clearSharedMemoryAfter: true,
      pricingPolicy: 'full-content',
      publisherNodeIdentityIdOverride: 0n,
    });
    expect(enqueuedIntents[0]).toMatchObject({
      publishEpochs: 2,
      clearSharedMemoryAfter: true,
      pricingPolicy: 'full-content',
      publisherNodeIdentityIdOverride: '0',
    });

    const maxRes = await post('vm/publish-async', {
      contextGraphId: CG_ID,
      options: {
        publishEpochs: 2,
        clearSharedMemoryAfter: true,
        publisherNodeIdentityIdOverride: MAX_UINT72_DECIMAL,
      },
    });

    expect(maxRes.status).toBe(202);
    expect(maxRes.body.jobId).toBe('job-options');
    expect(seenResolveOptions).toHaveLength(2);
    expect(seenResolveOptions[1]).toMatchObject({
      publishEpochs: 2,
      clearSharedMemoryAfter: true,
      publisherNodeIdentityIdOverride: BigInt(MAX_UINT72_DECIMAL),
    });
    expect(enqueuedIntents[1]).toMatchObject({
      publishEpochs: 2,
      clearSharedMemoryAfter: true,
      publisherNodeIdentityIdOverride: MAX_UINT72_DECIMAL,
    });
  });

  it('vm/publish-async rejects publisher identity overrides above uint72 before enqueue', async () => {
    let resolveCalls = 0;
    let enqueueCalls = 0;

    await startWith({}, {
      resolveFinalizedAssertionVmPublishIntent: async () => {
        resolveCalls += 1;
        throw new Error('resolve should not be called');
      },
      preflightKnowledgeAssetVmPublishSnapshot: async () => {
        throw new Error('preflight should not be called');
      },
    }, {}, {
      enqueueKnowledgeAssetVmPublish: async () => {
        enqueueCalls += 1;
        return 'job-should-not-exist';
      },
    });

    const res = await post('vm/publish-async', {
      contextGraphId: CG_ID,
      options: {
        publisherNodeIdentityIdOverride: UINT72_OVERFLOW_DECIMAL,
      },
    });

    expect(res.status).toBe(400);
    expect(String(res.body.error)).toContain('publisherNodeIdentityIdOverride');
    expect(String(res.body.error)).toContain('uint72');
    expect(resolveCalls).toBe(0);
    expect(enqueueCalls).toBe(0);
  });

  it('vm/publish-async maps incompatible duplicate jobs to 409 with existingJobId', async () => {
    const intent = {
      contextGraphId: CG_ID,
      name: ASSERTION_NAME,
      shareOperationId: 'share-conflict',
      roots: ['urn:test:conflict-root'],
      seal: {
        merkleRoot: `0x${'12'.repeat(32)}` as `0x${string}`,
        authorAddress: '0x1111111111111111111111111111111111111111' as `0x${string}`,
        signature: {
          r: `0x${'34'.repeat(32)}` as `0x${string}`,
          vs: `0x${'56'.repeat(32)}` as `0x${string}`,
        },
        schemeVersion: 1,
      },
      sealChainId: '31337' as `${bigint}`,
      sealKav10Address: '0x2222222222222222222222222222222222222222' as `0x${string}`,
      sealFinalizedAtIso: '2026-01-01T00:00:00.000Z',
      sealMerkleRoot: `0x${'12'.repeat(32)}` as `0x${string}`,
      intentKey: `sha256:${'cf'.repeat(32)}`,
    };

    await startWith({}, {
      resolveFinalizedAssertionVmPublishIntent: async () => intent,
      preflightKnowledgeAssetVmPublishSnapshot: async () => {},
    }, {}, {
      enqueueKnowledgeAssetVmPublish: async () => {
        throw new AsyncLiftJobConflictError('conflict', 'job-existing');
      },
    });

    const res = await post('vm/publish-async', { contextGraphId: CG_ID });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      error: 'conflict',
      existingJobId: 'job-existing',
    });
  });
});
