import { RemoteSignerError } from '@origintrail-official/dkg-chain';
import { executePromoteRequest } from '../src/daemon/worker/execute-promote-request.js';
import { classifySynchronousShareFailure } from '../src/daemon/routes/durable-share-response.js';
import { DurableShareFailure, observeShareRecovery } from '../src/daemon/routes/durable-share-failure.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BlazegraphStore, StoreOperationTimeoutError } from '@origintrail-official/dkg-storage';
import { TripleStoreAsyncPromoteQueue, CuratorRejectedError } from '@origintrail-official/dkg-publisher';
import { durableSynchronousShare } from '../src/daemon/routes/durable-synchronous-share.js';
import { daemonState } from '../src/daemon/state.js';
import { createPromoteWorkerSupervisor, runPromoteJob } from '../src/daemon/worker/async-promote-worker.js';
import { CG, NAME, AUTHOR, lifecycle, setup, signer } from './_helpers/durable-synchronous-share.js';
vi.mock('@origintrail-official/dkg-agent', () => import('../../agent/src/index.js'));
vi.mock('@origintrail-official/dkg-publisher', () => import('../../publisher/src/index.js'));

afterEach(() => { daemonState.promoteWorkerAvailable = false; });

describe('durable synchronous share: execution-fencing', () => {
  it.each([{ entities: ['urn:subset'] }, { skipSeal: true }])('rejects contradictory untyped bound execution: %j', async invalid => {
    const { store, agent, finalized } = await setup();
    const prepared = await agent.assertion.prepareDurableShare(CG, NAME, { agentAddress: AUTHOR });
    await expect(agent.assertion.promote(CG, NAME, { ...prepared, ...invalid } as any))
      .rejects.toThrow('Bound recovery requires a sealed, complete Knowledge Asset');
    expect(await store.countQuads(finalized.sharedGraphUri)).toBe(0);
    expect(await store.countQuads(finalized.graphUri)).toBe(1);
    await store.close();
  });

  it('normalizes bound execution from its immutable policy without resealing or changing caller options', async () => {
    const { store, agent, publisher } = await setup();
    const prepared = await agent.assertion.prepareDurableShare(CG, NAME, { agentAddress: AUTHOR });
    const input = { ...prepared, accessPolicy: 'allowlist', allowedPeers: ['unadmitted-peer'],
      preSignedAuthorAttestation: { address: 'unadmitted-author' } };
    const unchanged = JSON.stringify(input);
    const seal = vi.spyOn(agent, 'prepareAtomicAssertionShare');
    const promote = vi.spyOn(publisher, 'assertionPromote');
    await agent.assertion.promote(CG, NAME, input as any);
    expect(seal).not.toHaveBeenCalled();
    expect(promote.mock.calls[0][3]).toMatchObject({ recoveryBinding: prepared.recoveryBinding,
      accessPolicy: prepared.recoveryBinding.intent.accessPolicy, allowedPeers: prepared.recoveryBinding.intent.allowedPeers });
    expect(JSON.stringify(input)).toBe(unchanged);
    await store.close();
  });

  it('fences an unbound promotion admitted behind a bound owner and lets its real worker finish', async () => {
    const { store, agent, publisher, finalized } = await setup();
    const prepared = await agent.assertion.prepareDurableShare(CG, NAME, { agentAddress: AUTHOR });
    const jobId = await agent.promoteQueue.enqueue({ contextGraphId: CG, assertionName: NAME, entities: 'all', ...prepared });
    await expect(agent.assertion.promote(CG, NAME, { agentAddress: AUTHOR }))
      .rejects.toMatchObject({ code: 'KA_PROMOTE_RECOVERY_REQUIRED', recoveryJobId: jobId });
    await expect(publisher.assertionPromote(CG, NAME, AUTHOR))
      .rejects.toMatchObject({ code: 'KA_PROMOTE_RECOVERY_REQUIRED', recoveryJobId: jobId });
    expect(await store.countQuads(finalized.sharedGraphUri)).toBe(0);
    const supervisor = createPromoteWorkerSupervisor({ agent, workerConcurrency: 1, pollIntervalMs: 10, log: () => undefined });
    try {
      await supervisor.start();
      await vi.waitFor(async () => expect((await agent.promoteQueue.getStatus(jobId))?.state).toBe('succeeded'));
      expect((await agent.promoteQueue.getStatus(jobId))?.request.recoveryBinding).toEqual(prepared.recoveryBinding);
      expect(await store.countQuads(finalized.sharedGraphUri)).toBe(1);
    } finally { await supervisor.stop(); await store.close(); }
  });

  it.each([false, true])('recovers a synchronous start-marker timeout (write committed: %s) through the real worker', async committed => {
    const { store, agent, finalized } = await setup();
    let now = Date.now();
    const queue = new TripleStoreAsyncPromoteQueue(store, { now: () => now, leaseMs: 100, backoff: () => 0 });
    vi.spyOn(agent, 'promoteQueue', 'get').mockReturnValue(queue);
    daemonState.promoteWorkerAvailable = true;
    const marker = queue.recordCommitMarker.bind(queue), replace = store.replaceSubject.bind(store);
    vi.spyOn(queue, 'recordCommitMarker').mockImplementationOnce(async (...args) => {
      vi.spyOn(store, 'replaceSubject').mockImplementationOnce(async (...write) => {
        if (committed) await replace(...write);
        throw new StoreOperationTimeoutError({ backend: 'blazegraph', operation: 'replaceSubject', outcome: 'indeterminate' });
      });
      return marker(...args);
    });
    const assertion = agent.assertion, promote = vi.fn(assertion.promote);
    vi.spyOn(agent, 'assertion', 'get').mockReturnValue({ ...assertion, promote });
    const failure = await durableSynchronousShare(agent, CG, NAME, { agentAddress: AUTHOR }).catch(e => e);
    expect(failure).toBeInstanceOf(DurableShareFailure);
    expect(failure.observation.state).toBe('pending');
    const original = (await queue.getStatus(failure.observation.jobId))!;
    expect(original.state).toBe('running');
    expect(original.commitMarker?.promoteStarted ?? false).toBe(committed);
    expect(original.attempt.lastError).toBeUndefined();
    expect(promote).not.toHaveBeenCalled();
    expect(await store.countQuads(finalized.sharedGraphUri)).toBe(0);
    now += 101;
    // Reconstruct the queue from its persisted RDF, as after a process restart.
    const reopened = new TripleStoreAsyncPromoteQueue(store, { now: () => now, leaseMs: 100, backoff: () => 0 });
    vi.spyOn(agent, 'promoteQueue', 'get').mockReturnValue(reopened);
    const supervisor = createPromoteWorkerSupervisor({ agent, workerConcurrency: 1, pollIntervalMs: 10, heartbeatIntervalMs: 25, bookkeepingRetryBudgetMs: 0, log: () => undefined });
    try {
      await supervisor.start();
      await vi.waitFor(async () => expect((await reopened.getStatus(original.jobId))?.state).toBe('succeeded'));
      const completed = (await reopened.getStatus(original.jobId))!;
      expect(completed.request.recoveryBinding).toEqual(original.request.recoveryBinding);
      expect(promote).toHaveBeenCalledTimes(1);
      expect(await store.countQuads(finalized.sharedGraphUri)).toBe(1);
      await expect(queue.succeed(original.jobId, original.lease!.claimToken, { promotedCount: 1, succeededAt: now })).rejects.toThrow();
    } finally { await supervisor.stop(); await store.close(); }
  });

  it.each([true, false])('automatically repairs a partial commit beyond the ordinary attempt cap (typed=%s)', async typed => {
    const { store, agent, freshAgent, finalized } = await setup();
    daemonState.promoteWorkerAvailable = true;
    store.typed = typed; store.remaining = 2;
    const error = await durableSynchronousShare(agent, CG, NAME, { agentAddress: AUTHOR }).catch(e => e);
    expect(error.observation.state).toBe('pending');
    const failed = await agent.promoteQueue.getStatus(error.observation.jobId);
    expect(failed.request.recoveryBinding.intent.operationId).toMatch(/^[0-9a-z]+-[0-9a-z]+$/);
    expect(failed.state).toBe('failed_retrying');
    expect(failed.attempt.lastError.retryable).toBe(true);
    expect(await agent.assertion.history(CG, NAME, { agentAddress: AUTHOR })).toBeNull();
    expect(await store.countQuads(finalized.sharedGraphUri)).toBe(1);
    const { agent: restarted } = await freshAgent();
    const supervisor = createPromoteWorkerSupervisor({ agent: restarted, workerConcurrency: 1,
      pollIntervalMs: 10, heartbeatIntervalMs: 60_000, log: () => undefined });
    try {
      await supervisor.start();
      await vi.waitFor(async () => expect((await restarted.promoteQueue.getStatus(error.observation.jobId)).state).toBe('succeeded'), { timeout: 10_000 });
      const recovered = await restarted.promoteQueue.getStatus(error.observation.jobId);
      expect(recovered.request.recoveryBinding).toEqual(failed.request.recoveryBinding);
      expect(recovered.attempt.count).toBe(3);
      expect(await restarted.assertion.history(CG, NAME, { agentAddress: AUTHOR })).toMatchObject({ state: 'promoted', memoryLayer: 'SWM' });
      expect(await store.countQuads(finalized.sharedGraphUri)).toBe(1);
      expect(await store.countQuads(finalized.graphUri)).toBe(0);
      const prepared = await restarted.assertion.prepareDurableShare(CG, NAME, { agentAddress: AUTHOR });
      expect(prepared.recoveryBinding).toEqual(failed.request.recoveryBinding);
    } finally { await supervisor.stop(); await store.close(); }
  });

  it('automatically resumes an original partial commit after a one-time replay read reset', async () => {
    const { store, agent, finalized } = await setup();
    daemonState.promoteWorkerAvailable = true;
    store.remaining = 1;
    const first = await durableSynchronousShare(agent, CG, NAME, { agentAddress: AUTHOR }).catch(e => e);
    const original = await agent.promoteQueue.getStatus(first.observation.jobId);
    const query = store.query.bind(store);
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const remoteRead = new BlazegraphStore('http://127.0.0.1:1/sparql');
    let resets = 0;
    vi.spyOn(store, 'query').mockImplementation((sparql, options) => {
      if (!resets && sparql.includes('VALUES ?s') && sparql.includes(lifecycle)) {
        resets++;
        fetchSpy.mockRejectedValueOnce(new TypeError('fetch failed', {
          cause: Object.assign(new Error('connection reset'), { code: 'ECONNRESET' }),
        }));
        return remoteRead.query(sparql, options);
      }
      return query(sparql, options);
    });
    const supervisor = createPromoteWorkerSupervisor({ agent, workerConcurrency: 1, pollIntervalMs: 10, log: () => undefined });
    try {
      await supervisor.start();
      await vi.waitFor(async () => expect((await agent.promoteQueue.getStatus(first.observation.jobId)).state).toBe('succeeded'));
      const completed = await agent.promoteQueue.getStatus(first.observation.jobId);
      expect(resets).toBe(1);
      expect(completed.attempt.count).toBe(3);
      expect(completed.request.recoveryBinding).toEqual(original.request.recoveryBinding);
      expect(await store.countQuads(finalized.sharedGraphUri)).toBe(1);
      expect(await store.countQuads(finalized.graphUri)).toBe(0);
    } finally { fetchSpy.mockRestore(); await supervisor.stop(); await remoteRead.close(); await store.close(); }
  });

  it.each(['REMOTE_SIGNER_TIMEOUT', 'REMOTE_SIGNER_UNAVAILABLE', 'REMOTE_SIGNER_HTTP_ERROR'] as const)(
    'automatically recovers curator envelope signing %s before dispatch with the original owner', async code => {
      const { store, agent, finalized } = await setup();
      daemonState.promoteWorkerAvailable = true;
      agent.buildCuratorAckConfirmer = Object.getPrototypeOf(agent).buildCuratorAckConfirmer;
      agent.resolveCuratorAckTarget = async () => ({ peerIds: ['curator'], timeoutMs: 100 });
      let available = false;
      const signMessage = vi.fn(async (bytes: Uint8Array) => {
        if (!available) throw new RemoteSignerError(code, 'temporary external signer failure', { httpStatus: 503 });
        return signer.signMessage(bytes);
      });
      agent.resolveWorkspaceGossipSigningAgent = async () => ({ agentAddress: AUTHOR, signMessage });
      const dispatch = vi.fn(async () => ({ applied: true }));
      agent.confirmCuratorApplied = dispatch;
      const failure = await durableSynchronousShare(agent, CG, NAME, { agentAddress: AUTHOR, awaitCuratorAck: true }).catch(e => e);
      expect(failure).toBeInstanceOf(DurableShareFailure);
      const original = await agent.promoteQueue.getStatus(failure.observation.jobId);
      expect(original.state).toBe('failed_retrying');
      expect(original.request.recoveryBinding.intent.confirmationRequired).toBe(true);
      expect(dispatch).not.toHaveBeenCalled();
      expect(await store.countQuads(finalized.sharedGraphUri)).toBe(0);
      expect(await store.countQuads(finalized.graphUri)).toBe(1);
      const seal = vi.spyOn(agent, 'prepareAtomicAssertionShare');
      // Reopen the durable queue before starting its real polling worker.
      const reopened = new TripleStoreAsyncPromoteQueue(store, { backoff: () => 0, maxRetries: 1 });
      vi.spyOn(agent, 'promoteQueue', 'get').mockReturnValue(reopened);
      available = true;
      const supervisor = createPromoteWorkerSupervisor({ agent, workerConcurrency: 1, pollIntervalMs: 10, log: () => undefined });
      try {
        await supervisor.start();
        await vi.waitFor(async () => expect((await reopened.getStatus(original.jobId))?.state).toBe('succeeded'));
        const completed = await reopened.getStatus(original.jobId);
        expect(completed.request.recoveryBinding).toEqual(original.request.recoveryBinding);
        expect(completed.attempt.count).toBe(2);
        expect(await reopened.list({})).toHaveLength(1);
        expect(signMessage).toHaveBeenCalledTimes(2);
        expect(dispatch).toHaveBeenCalledTimes(1);
        expect(seal).not.toHaveBeenCalled();
        expect(await store.countQuads(finalized.sharedGraphUri)).toBe(1);
        expect(await store.countQuads(finalized.graphUri)).toBe(0);
      } finally { await supervisor.stop(); await store.close(); }
    });

  it.each(['REMOTE_SIGNER_UNAUTHORIZED', 'REMOTE_SIGNER_INVALID_SIGNATURE', 'REMOTE_SIGNER_REJECTED'] as const)(
    'keeps permanent curator envelope refusal %s terminal without dispatch', async code => {
      const { store, agent, finalized } = await setup();
      daemonState.promoteWorkerAvailable = true;
      agent.buildCuratorAckConfirmer = Object.getPrototypeOf(agent).buildCuratorAckConfirmer;
      agent.resolveCuratorAckTarget = async () => ({ peerIds: ['curator'], timeoutMs: 100 });
      const signMessage = vi.fn(async () => { throw new RemoteSignerError(code, 'permanent refusal'); });
      agent.resolveWorkspaceGossipSigningAgent = async () => ({ agentAddress: AUTHOR, signMessage });
      const dispatch = vi.fn(); agent.confirmCuratorApplied = dispatch;
      const failure = await durableSynchronousShare(agent, CG, NAME, { agentAddress: AUTHOR, awaitCuratorAck: true }).catch(e => e);
      expect(failure).toBeInstanceOf(DurableShareFailure);
      const original = await agent.promoteQueue.getStatus(failure.observation.jobId);
      expect(original.state).toBe('failed');
      expect(await agent.promoteQueue.claimNext('worker')).toBeNull();
      expect(signMessage).toHaveBeenCalledTimes(1);
      expect(dispatch).not.toHaveBeenCalled();
      expect(await store.countQuads(finalized.sharedGraphUri)).toBe(0);
      expect(await store.countQuads(finalized.graphUri)).toBe(1);
      await store.close();
    });

  it('automatically retries curator non-confirmation with the original required acknowledgement', async () => {
    const { store, agent, finalized } = await setup();
    daemonState.promoteWorkerAvailable = true;
    let connected = false;
    const confirmation = vi.fn(async () => ({ applied: connected }));
    agent.buildCuratorAckConfirmer = async () => confirmation;
    const error = await durableSynchronousShare(agent, CG, NAME, { agentAddress: AUTHOR, awaitCuratorAck: true }).catch(e => e);
    expect(error.cause.code).toBe('CURATOR_UNCONFIRMED');
    const failed = await agent.promoteQueue.getStatus(error.observation.jobId);
    expect(failed.state).toBe('failed_retrying');
    expect(failed.request.recoveryBinding.intent.confirmationRequired).toBe(true);
    expect(await store.countQuads(finalized.sharedGraphUri)).toBe(0);
    connected = true;
    const supervisor = createPromoteWorkerSupervisor({ agent, workerConcurrency: 1, pollIntervalMs: 10, log: () => undefined });
    try {
      await supervisor.start();
      await vi.waitFor(async () => expect((await agent.promoteQueue.getStatus(error.observation.jobId)).state).toBe('succeeded'));
      expect((await agent.promoteQueue.getStatus(error.observation.jobId)).request.recoveryBinding).toEqual(failed.request.recoveryBinding);
      expect(confirmation).toHaveBeenCalledTimes(2);
    } finally { await supervisor.stop(); await store.close(); }
  });

  it('rejects an explicit stronger acknowledgement request for an existing unconfirmed intent', async () => {
    const { store, agent } = await setup();
    daemonState.promoteWorkerAvailable = true;
    await durableSynchronousShare(agent, CG, NAME, { agentAddress: AUTHOR, awaitCuratorAck: false });
    const original = await agent.promoteQueue.list({});
    const confirmation = vi.fn(async () => ({ applied: false }));
    agent.buildCuratorAckConfirmer = async () => confirmation;
    const admit = vi.spyOn(agent.promoteQueue, 'enqueueAndClaim');
    await expect(durableSynchronousShare(agent, CG, NAME, { agentAddress: AUTHOR, awaitCuratorAck: true }))
      .rejects.toMatchObject({ code: 'KA_PROMOTE_ACK_REQUIREMENT_CONFLICT' });
    expect(admit).not.toHaveBeenCalled();
    expect(confirmation).not.toHaveBeenCalled();
    expect(await agent.promoteQueue.list({})).toEqual(original);
    await store.close();
  });

  it('accepts an explicit acknowledgement when the node is itself the curator and no remote confirmation is needed', async () => {
    const { store, agent } = await setup();
    daemonState.promoteWorkerAvailable = true;
    agent.buildCuratorAckConfirmer = async () => undefined;
    const result = await durableSynchronousShare(agent, CG, NAME, { agentAddress: AUTHOR, awaitCuratorAck: true });
    expect(result.promotedCount).toBe(1);
    expect((await agent.promoteQueue.list({}))[0].request.recoveryBinding.intent.confirmationRequired).toBe(false);
    await store.close();
  });

  it.each(['ordinary', 'network-cg', 'timeout', 'ECONNRESET'])('keeps permanent curator rejection for %s in an inspection hold', async rejectedGraph => {
    const { store, agent } = await setup();
    daemonState.promoteWorkerAvailable = true;
    agent.buildCuratorAckConfirmer = async () => async () => { throw new CuratorRejectedError(rejectedGraph); };
    const error = await durableSynchronousShare(agent, CG, NAME, { agentAddress: AUTHOR, awaitCuratorAck: true }).catch(e => e);
    expect(error.cause.code).toBe('CURATOR_REJECTED');
    expect((await agent.promoteQueue.getStatus(error.observation.jobId)).state).toBe('failed');
    const repeated = await durableSynchronousShare(agent, CG, NAME, { agentAddress: AUTHOR, awaitCuratorAck: true }).catch(e => e);
    expect(repeated).toBeInstanceOf(DurableShareFailure);
    expect(repeated.observation).toEqual({ state: 'inspection-required', jobId: error.observation.jobId });
    expect(classifySynchronousShareFailure(repeated, { contextGraphId: CG, name: NAME, phase: 'swm-share' }))
      .toMatchObject({ status: 409, body: { recoveryState: 'inspection-required', retryable: false,
        recoveryJobId: error.observation.jobId, code: 'SHARE_OWNER_CONFLICT' } });
    expect(await agent.promoteQueue.list({})).toHaveLength(1);
    vi.spyOn(agent.promoteQueue, 'getStatus').mockRejectedValueOnce(new Error('store unavailable'));
    expect(await observeShareRecovery(agent.promoteQueue, error.observation.jobId))
      .toEqual({ state: 'unobserved', jobId: error.observation.jobId });

    await store.close();
  });

  it('reclaims an expired started bound lease after process loss and fences the old token', async () => {
    const { store, agent, freshAgent } = await setup();
    let now = Date.now();
    const queue = new TripleStoreAsyncPromoteQueue(store, { now: () => now, leaseMs: 100, backoff: () => 0 });
    const binding = await agent.assertion.prepareDurableShare(CG, NAME, { agentAddress: AUTHOR });
    const job = await queue.enqueueAndClaim({ contextGraphId: CG, assertionName: NAME, entities: 'all', ...binding }, 'old');
    await queue.recordCommitMarker(job.jobId, job.lease!.claimToken, 'promoteStarted');
    store.remaining = 1;
    await expect(agent.assertion.promote(CG, NAME, binding)).rejects.toThrow();
    // Simulated process loss: no fail/succeed bookkeeping. New instances load RDF.
    now += 101;
    const reopened = new TripleStoreAsyncPromoteQueue(store, { now: () => now, leaseMs: 100, backoff: () => 0 });
    expect(await reopened.recoverOnStartup()).toEqual({ reclaimed: 1, abandoned: 0 });
    const claim = await reopened.claimNext('new');
    await expect(queue.succeed(job.jobId, job.lease!.claimToken, { promotedCount: 0, succeededAt: now })).rejects.toThrow();
    const { agent: restarted } = await freshAgent();
    const result = await restarted.assertion.promote(CG, NAME, { agentAddress: AUTHOR, recoveryBinding: claim!.request.recoveryBinding });
    expect(result).toMatchObject({ promotedCount: 0, shareOperationId: binding.recoveryBinding.intent.operationId });
    await store.close();
  });

  it('refuses a changed seal or intent without modifying committed content', async () => {
    const { store, agent, finalized } = await setup();
    const bound = await agent.assertion.prepareDurableShare(CG, NAME, { agentAddress: AUTHOR });
    store.remaining = 1;
    await expect(agent.assertion.promote(CG, NAME, bound)).rejects.toThrow();
    const badSeal = { ...bound.recoveryBinding, sealDigest: `0x${'ff'.repeat(32)}` };
    await expect(agent.assertion.promote(CG, NAME, { ...bound, recoveryBinding: badSeal })).rejects.toMatchObject({ code: 'KA_PROMOTE_RECOVERY_BINDING_CONFLICT' });
    const badIntent = { ...bound.recoveryBinding, intent: { ...bound.recoveryBinding.intent, timestampMs: bound.recoveryBinding.intent.timestampMs + 1 } };
    await expect(agent.assertion.promote(CG, NAME, { ...bound, recoveryBinding: badIntent })).rejects.toMatchObject({ code: 'KA_PROMOTE_RECOVERY_BINDING_CONFLICT' });
    expect(await store.countQuads(finalized.sharedGraphUri)).toBe(1);
    expect(await agent.assertion.history(CG, NAME, { agentAddress: AUTHOR })).toBeNull();
    await store.close();
  });

  it.each(['before-publisher', 'inside-publisher'])('fences an expired executor %s across real queue takeover', async pause => {
    const { store, agent, publisher, finalized } = await setup();
    let now = Date.now(), entered = false, release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const queue = new TripleStoreAsyncPromoteQueue(store, { now: () => now, leaseMs: 100, backoff: () => 0 });
    const bound = await agent.assertion.prepareDurableShare(CG, NAME, { agentAddress: AUTHOR });
    const job = await queue.enqueueAndClaim({ contextGraphId: CG, assertionName: NAME, entities: 'all', ...bound }, 'old');
    if (pause === 'before-publisher') {
      const promote = publisher.assertionPromote.bind(publisher);
      vi.spyOn(publisher, 'assertionPromote').mockImplementationOnce(async (...args) => {
        entered = true; await gate; return promote(...args);
      });
    } else {
      const insert = store.insert.bind(store);
      vi.spyOn(store, 'insert').mockImplementation(async quads => {
        if (!entered && quads.some(q => q.subject === lifecycle && q.predicate.endsWith('/state') && q.object === '"promoted"')) {
          entered = true; await gate; throw new Error('old lifecycle write failed');
        }
        return insert(quads);
      });
    }
    const execute = (q: typeof queue, claim: typeof job) => runPromoteJob({ job: claim, queue: q,
      workerId: claim.lease!.workerId, now: () => now, heartbeatIntervalMs: 60_000, bookkeepingRetryBudgetMs: 0,
      log: () => undefined, runPromote: (request, executionAuthority) => executePromoteRequest(agent, request, { executionAuthority }) });
    const old = execute(queue, job);
    await vi.waitFor(() => expect(entered).toBe(true));
    now += 101;
    const reopened = new TripleStoreAsyncPromoteQueue(store, { now: () => now, leaseMs: 100, backoff: () => 0 });
    const replacement = (await reopened.claimNext('new'))!;
    expect(replacement.jobId).toBe(job.jobId);
    let replacementDone = false;
    const next = execute(reopened, replacement).finally(() => { replacementDone = true; });
    if (pause === 'inside-publisher') {
      await new Promise(resolve => setTimeout(resolve, 30));
      expect(replacementDone).toBe(false);
      release();
    }
    expect((await next).outcome).toBe('succeeded');
    const publishable = await agent.resolveFinalizedAssertionVmPublishIntent(CG, NAME, { agentAddress: AUTHOR });
    const tail = vi.spyOn(agent, 'afterDurableSwmPromotionV1');
    if (pause === 'before-publisher') { store.remaining = 1; release(); }
    expect((await old).outcome).toBe('failure_bookkeeping_uncertain');
    expect(tail).not.toHaveBeenCalled();
    if (pause === 'before-publisher') expect(store.remaining).toBe(1);
    expect(await publisher.hasSwmShareComplete(CG, NAME, AUTHOR)).toBe(true);
    expect(await agent.resolveFinalizedAssertionVmPublishIntent(CG, NAME, { agentAddress: AUTHOR })).toEqual(publishable);
    expect(await store.countQuads(finalized.sharedGraphUri)).toBe(1);
    expect(await store.countQuads(finalized.graphUri)).toBe(0);
    expect(await reopened.getStatus(job.jobId)).toMatchObject({ state: 'succeeded', attempt: { count: 2 }, request: { recoveryBinding: bound.recoveryBinding } });
    await store.close();
  });

  it('fences a claim that expires after commit while waiting to stamp SWM', async () => {
    const { store, agent, publisher } = await setup();
    let now = Date.now(), release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const queue = new TripleStoreAsyncPromoteQueue(store, { now: () => now, leaseMs: 100, backoff: () => 0 });
    const bound = await agent.assertion.prepareDurableShare(CG, NAME, { agentAddress: AUTHOR });
    const job = await queue.enqueueAndClaim({ contextGraphId: CG, assertionName: NAME, entities: 'all', ...bound }, 'old');
    const execute = (q: typeof queue, claim: typeof job) => runPromoteJob({ job: claim, queue: q,
      workerId: claim.lease!.workerId, now: () => now, heartbeatIntervalMs: 60_000, bookkeepingRetryBudgetMs: 0,
      log: () => undefined, runPromote: (request, executionAuthority) => executePromoteRequest(agent, request, { executionAuthority }) });
    const promote = publisher.assertionPromote.bind(publisher);
    let locked!: Promise<void>;
    vi.spyOn(publisher, 'assertionPromote').mockImplementationOnce(async (...args) => {
      const result = await promote(...args);
      locked = (publisher as any).withAssertionLifecycleWriteLock(CG, NAME, AUTHOR, undefined, () => gate);
      return result;
    });
    const stamp = vi.spyOn(agent, '_stampSwmPointer');
    const pointer = () => store.query(`ASK { GRAPH ?g { <${lifecycle}> <http://dkg.io/ontology/swmCurrentAssertion> ?root } }`);
    const old = execute(queue, job);
    const reopened = new TripleStoreAsyncPromoteQueue(store, { now: () => now, leaseMs: 100, backoff: () => 0 });
    let replacement: typeof job;
    try {
      await vi.waitFor(() => expect(stamp).toHaveBeenCalledOnce());
      expect(await publisher.hasSwmShareComplete(CG, NAME, AUTHOR)).toBe(true);
      now += 101;
      replacement = (await reopened.claimNext('new'))!;
      expect(replacement.jobId).toBe(job.jobId);
    } finally { release(); await locked; }
    expect((await old).outcome).not.toBe('succeeded');
    expect(await pointer()).toMatchObject({ type: 'boolean', value: false });
    expect((await execute(reopened, replacement)).outcome).toBe('succeeded');
    expect(await pointer()).toMatchObject({ type: 'boolean', value: true });
    await store.close();
  });

  it('fences a claim that expires while waiting for the publisher lifecycle lock', async () => {
    const { store, agent, publisher, finalized } = await setup();
    let now = Date.now(), release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const queue = new TripleStoreAsyncPromoteQueue(store, { now: () => now, leaseMs: 100, backoff: () => 0 });
    const bound = await agent.assertion.prepareDurableShare(CG, NAME, { agentAddress: AUTHOR });
    const job = await queue.enqueueAndClaim({ contextGraphId: CG, assertionName: NAME, entities: 'all', ...bound }, 'old');
    const locked = (publisher as any).withAssertionLifecycleWriteLock(CG, NAME, AUTHOR, undefined, () => gate);
    const lockEntry = vi.spyOn(publisher as any, 'withAssertionLifecycleWriteLock');
    const clear = vi.spyOn(publisher as any, 'clearSwmShareCompleteUnlocked');
    const tail = vi.spyOn(agent, 'afterDurableSwmPromotionV1');
    const execute = (q: typeof queue, claim: typeof job) => runPromoteJob({ job: claim, queue: q,
      workerId: claim.lease!.workerId, now: () => now, heartbeatIntervalMs: 60_000, bookkeepingRetryBudgetMs: 0,
      log: () => undefined, runPromote: (request, executionAuthority) => executePromoteRequest(agent, request, { executionAuthority }) });
    const old = execute(queue, job);
    // Entry into this lock is after the execution section's first claim check.
    await vi.waitFor(() => expect(lockEntry).toHaveBeenCalled());
    now += 101;
    const reopened = new TripleStoreAsyncPromoteQueue(store, { now: () => now, leaseMs: 100, backoff: () => 0 });
    const replacement = (await reopened.claimNext('new'))!;
    expect(replacement.jobId).toBe(job.jobId);
    release(); await locked;
    expect((await old).outcome).toBe('failure_bookkeeping_uncertain');
    expect(clear).not.toHaveBeenCalled(); expect(tail).not.toHaveBeenCalled();
    expect(await store.countQuads(finalized.sharedGraphUri)).toBe(0);
    expect(await store.countQuads(finalized.graphUri)).toBe(1);
    expect((await execute(reopened, replacement)).outcome).toBe('succeeded');
    expect(await publisher.hasSwmShareComplete(CG, NAME, AUTHOR)).toBe(true);
    expect(await store.countQuads(finalized.sharedGraphUri)).toBe(1);
    expect(await store.countQuads(finalized.graphUri)).toBe(0);
    expect(await reopened.getStatus(job.jobId)).toMatchObject({ state: 'succeeded', attempt: { count: 2 }, request: { recoveryBinding: bound.recoveryBinding } });
    await store.close();
  });

  it.each(['before-tail', 'inside-tail'])('fences expired domain work %s independently of the publisher lock', async pause => {
    const { store, agent, publisher, finalized } = await setup();
    let now = Date.now(), entered = false, release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    agent.resolveRfc64CatalogReceiverAuthorityV1 = () => ({ mode: 'catalog', killSwitchActive: false, active: true, authoringAllowed: true });
    const inventory = vi.fn(async () => {
      if (pause === 'inside-tail' && !entered) { entered = true; await gate; }
      return { status: 'applied', attempts: 1, headObjectDigest: 'same-head', kaUal: 'did:dkg:confirmed-asset' };
    });
    agent.commitRfc64SwmAuthorInventoryV1 = inventory;
    agent.requestRfc64SwmCatalogProjectionV1 = () => true;
    if (pause === 'before-tail') {
      const promote = publisher.assertionPromote.bind(publisher);
      vi.spyOn(publisher, 'assertionPromote').mockImplementationOnce(async (...args) => {
        const result = await promote(...args); entered = true; await gate; return result;
      });
    }
    const queue = new TripleStoreAsyncPromoteQueue(store, { now: () => now, leaseMs: 100, backoff: () => 0 });
    const bound = await agent.assertion.prepareDurableShare(CG, NAME, { agentAddress: AUTHOR });
    const job = await queue.enqueueAndClaim({ contextGraphId: CG, assertionName: NAME, entities: 'all', ...bound }, 'old');
    const execute = (q: typeof queue, claim: typeof job, heartbeatIntervalMs: number) => runPromoteJob({ job: claim, queue: q,
      workerId: claim.lease!.workerId, now: () => now, heartbeatIntervalMs, bookkeepingRetryBudgetMs: 0,
      log: () => undefined, runPromote: (request, executionAuthority) => executePromoteRequest(agent, request, { executionAuthority }) });
    const old = execute(queue, job, 60_000);
    await vi.waitFor(() => expect(entered).toBe(true)); now += 101;
    const reopened = new TripleStoreAsyncPromoteQueue(store, { now: () => now, leaseMs: 100, backoff: () => 0 });
    const replacement = (await reopened.claimNext('new'))!;
    const heartbeat = vi.spyOn(reopened, 'heartbeat');
    const clear = vi.spyOn(publisher as any, 'clearSwmShareCompleteUnlocked');
    let done = false;
    const next = execute(reopened, replacement, 10).finally(() => { done = true; });
    if (pause === 'inside-tail') {
      now += 50;
      await vi.waitFor(() => expect(heartbeat).toHaveBeenCalled());
      expect((await reopened.getStatus(job.jobId))?.lease?.expiresAt).toBeGreaterThan(now);
      expect(done).toBe(false); expect(clear).not.toHaveBeenCalled();
      release();
    }
    expect((await next).outcome).toBe('succeeded');
    const publishable = await agent.resolveFinalizedAssertionVmPublishIntent(CG, NAME, { agentAddress: AUTHOR });
    const tail = vi.spyOn(agent, 'afterDurableSwmPromotionV1');
    vi.mocked(agent.publishWorkspaceGossip).mockClear(); inventory.mockClear(); clear.mockClear();
    if (pause === 'before-tail') release();
    expect((await old).outcome).toBe(pause === 'before-tail' ? 'failure_bookkeeping_uncertain' : 'partial_promote_ambiguity');
    expect(tail).not.toHaveBeenCalled(); expect(inventory).not.toHaveBeenCalled();
    expect(agent.publishWorkspaceGossip).not.toHaveBeenCalled(); expect(clear).not.toHaveBeenCalled();
    expect(await publisher.hasSwmShareComplete(CG, NAME, AUTHOR)).toBe(true);
    expect(await agent.resolveFinalizedAssertionVmPublishIntent(CG, NAME, { agentAddress: AUTHOR })).toEqual(publishable);
    expect(await reopened.getStatus(job.jobId)).toMatchObject({ state: 'succeeded', attempt: { count: 2 }, request: { recoveryBinding: bound.recoveryBinding } });
    expect(await store.countQuads(finalized.sharedGraphUri)).toBe(1);
    await store.close();
  });

  it('refuses a stale prepared seal before persisting an owner if reopening won the lifecycle lock', async () => {
    const { store, agent } = await setup();
    await agent.assertion.promote(CG, NAME, { agentAddress: AUTHOR });
    const prepared = await agent.assertion.prepareDurableShare(CG, NAME, { agentAddress: AUTHOR });
    await agent.assertion.pullFrom(CG, NAME, 'swm', { agentAddress: AUTHOR });
    await expect(agent.assertion.admitDurableShare({ contextGraphId: CG, assertionName: NAME, entities: 'all', ...prepared }, 'inline'))
      .rejects.toMatchObject({ code: 'KA_PROMOTE_RECOVERY_BINDING_CONFLICT' });
    expect(await agent.promoteQueue.list({})).toEqual([]);
    await store.close();
  });

  it('holds the lifecycle lock until admission is durable, so a concurrent reopen cannot erase its seal', async () => {
    const { store, agent } = await setup();
    await agent.assertion.promote(CG, NAME, { agentAddress: AUTHOR });
    const prepared = await agent.assertion.prepareDurableShare(CG, NAME, { agentAddress: AUTHOR });
    const enqueue = agent.promoteQueue.enqueueAndClaim.bind(agent.promoteQueue);
    let release!: () => void, entered = false;
    const wait = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(agent.promoteQueue, 'enqueueAndClaim').mockImplementation(async (request, worker) => {
      entered = true; await wait; return enqueue(request, worker);
    });
    const admission = agent.assertion.admitDurableShare({ contextGraphId: CG, assertionName: NAME, entities: 'all', ...prepared }, 'inline');
    await vi.waitFor(() => expect(entered).toBe(true));
    let finished = false;
    const reopening = agent.assertion.pullFrom(CG, NAME, 'swm', { agentAddress: AUTHOR }).catch((error: unknown) => error)
      .finally(() => { finished = true; });
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(finished).toBe(false);
    release(); const job = await admission;
    expect(await reopening).toMatchObject({ code: 'KA_PROMOTE_RECOVERY_REQUIRED', recoveryJobId: job.jobId });
    await store.close();
  });

  it('rechecks current recipient authority and preserves the admitted curator requirement', async () => {
    const { store, agent, finalized } = await setup();
    const bound = await agent.assertion.prepareDurableShare(CG, NAME, { agentAddress: AUTHOR });
    agent.resolveWorkspaceRecipientsGated = async () => { throw new Error('current authority denied'); };
    await expect(agent.assertion.promote(CG, NAME, bound)).rejects.toThrow('current authority denied');
    expect(await store.countQuads(finalized.sharedGraphUri)).toBe(0);
    agent.resolveWorkspaceRecipientsGated = async () => ({ requiresEncryption: false, recipients: [] });
    const confirmer = vi.fn(async () => undefined);
    agent.buildCuratorAckConfirmer = confirmer;
    const required = { ...bound.recoveryBinding, intent: { ...bound.recoveryBinding.intent, confirmationRequired: true } };
    await expect(agent.assertion.promote(CG, NAME, { ...bound, recoveryBinding: required, awaitCuratorAck: false }))
      .rejects.toMatchObject({ code: 'KA_PROMOTE_CONFIRMATION_REQUIRED' });
    expect(confirmer.mock.calls[0]?.[2]).toMatchObject({ awaitCuratorAck: true });
    expect(await store.countQuads(finalized.sharedGraphUri)).toBe(0);
    expect(await store.countQuads(finalized.graphUri)).toBe(1);
    await store.close();
  });
});
