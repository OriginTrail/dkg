import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { TripleStoreAsyncPromoteQueue, CuratorRejectedError, PromoteStaleAdmissionError } from '@origintrail-official/dkg-publisher';
import { ethers } from 'ethers';
import { LegacyKnowledgeAssetReadOnlyError } from '@origintrail-official/dkg-core';
import { createPromotePostCommitFailure, createPromoteRetryableFailure } from '@origintrail-official/dkg-publisher';
import { StoreOperationTimeoutError } from '@origintrail-official/dkg-storage';
import { daemonState } from '../src/daemon/state.js';
import { runPromoteJob } from '../src/daemon/worker/async-promote-worker.js';
import { executePromoteRequest } from '../src/daemon/worker/execute-promote-request.js';
import { createKnowledgeAssetRouteHarness, CG_ID, ASSERTION_NAME, ROOTLESS_AUTHOR } from './_helpers/knowledge-asset-route.js';

/** The answers that the MCP, OpenClaw and Hermes adapters' tests take for the daemon's. */
const partialOutcomes = JSON.parse(readFileSync(
  new URL('../../../tests/fixtures/partial-outcomes.json', import.meta.url), 'utf-8',
)) as { oneShotShare: Array<{ httpStatus: number; answer: Record<string, unknown> }>;
  oneShotShareCompleted: { httpStatus: number; answer: Record<string, unknown> };
  oneShotShareInspectionRequired: { httpStatus: number; answer: Record<string, unknown> } };

describe('knowledge asset share-errors', () => {
  const harness = createKnowledgeAssetRouteHarness();
  const { startWith, post, postRoot } = harness;

  it('swm/share: UNSEALED_SHARE_BLOCKED → 409 { code, error, recovery }', async () => {
    await startWith({
      promote: async () => {
        throw Object.assign(
          new Error('Cannot seal "seal-asset" for sharing to Shared Memory — the asset would be left unpublishable and Working Memory was NOT emptied. no local signing key'),
          {
            code: 'UNSEALED_SHARE_BLOCKED',
            recovery: 'Resolve the signing capability, then retry.',
          },
        );
      },
    });

    const res = await post('swm/share', { contextGraphId: CG_ID });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('UNSEALED_SHARE_BLOCKED');
    expect(String(res.body.error)).toContain('Working Memory was NOT emptied');
    expect(String(res.body.recovery)).toContain('retry');
  });

  it('swm/share preserves sealed publish-ready status for a durable replay', async () => {
    await startWith({
      promote: async () => ({
        promotedCount: 0,
        sealed: true,
        publishReady: true,
        shareOperationId: 'existing-share-operation',
      }),
    });

    const res = await post('swm/share', { contextGraphId: CG_ID });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      swmShared: true,
      promotedCount: 0,
      sealed: true,
      publishReady: true,
      shareOperationId: 'existing-share-operation',
    });
  });

  it('preserves a stronger acknowledgement conflict as 409 with recovery ownership', async () => {
    await startWith({ promote: async () => {
      throw Object.assign(new Error('Existing operation cannot satisfy stronger acknowledgement'),
        { code: 'KA_PROMOTE_ACK_REQUIREMENT_CONFLICT' });
    } });
    const res = await post('swm/share', { contextGraphId: CG_ID, awaitCuratorAck: true });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'KA_PROMOTE_ACK_REQUIREMENT_CONFLICT',
      recoveryState: 'inspection-required', retryable: false });
    expect(res.body.recoveryJobId).toEqual(expect.any(String));
  });

  it.each([[false, 'network-cg'], [false, 'timeout'], [true, 'ordinary']])('exposes permanent share recovery ownership (one-shot=%s, graph=%s)', async (oneShot, rejectedGraph) => {
    await startWith({
      history: async () => null, create: async () => {}, write: async () => {},
      finalize: async () => ({ merkleRoot: new Uint8Array(32), authorAddress: ROOTLESS_AUTHOR }),
      promote: async () => { throw new CuratorRejectedError(rejectedGraph as string); },
    });
    const res = oneShot
      ? await postRoot({ contextGraphId: CG_ID, name: 'rejected', quads: [{ subject: 'urn:s', predicate: 'urn:p', object: '"v"' }], finalize: true, alsoShareSwm: true })
      : await post('swm/share', { contextGraphId: CG_ID });
    expect(res.status).toBe(oneShot ? 207 : 409);
    expect(res.body).toMatchObject({ recoveryState: 'inspection-required', retryable: false });
    expect(res.body.recoveryJobId).toEqual(expect.any(String));
    expect(res.body.recoveryStatusUrl).toBe(`/api/knowledge-assets/swm/share-jobs/${res.body.recoveryJobId}`);
    if (!oneShot) expect(res.body).toMatchObject({ code: 'CURATOR_REJECTED', curatorDelivery: 'rejected' });
    if (!oneShot) {
      const repeat = await post('swm/share', { contextGraphId: CG_ID });
      expect(repeat.status).toBe(409);
      expect(repeat.body).toMatchObject({ code: 'SHARE_OWNER_CONFLICT', recoveryState: 'inspection-required',
        retryable: false, recoveryJobId: res.body.recoveryJobId, recoveryStatusUrl: res.body.recoveryStatusUrl });
    }
  });

  it('swm/share: KA_NAMED_GRAPH_SHARE_UNSUPPORTED → 409 { code, error, namedGraphs }', async () => {
    await startWith({
      promote: async () => {
        throw Object.assign(
          new Error('Knowledge Asset contains RDF named-graph quads'),
          {
            code: 'KA_NAMED_GRAPH_SHARE_UNSUPPORTED',
            namedGraphs: ['urn:test:graph:one'],
          },
        );
      },
    });

    const res = await post('swm/share', { contextGraphId: CG_ID });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('KA_NAMED_GRAPH_SHARE_UNSUPPORTED');
    expect(String(res.body.error)).toContain('named-graph');
    expect(res.body.namedGraphs).toEqual(['urn:test:graph:one']);
  });

  it('returns 409 for protected durable cancellation and still cancels an ordinary queued job', async () => {
    await startWith({
      promote: async () => { throw createPromotePostCommitFailure(new Error('interrupted')); },
      cancelPromoteAsync: async (id: string) => new TripleStoreAsyncPromoteQueue(harness.shareStore!).cancel(id),
      getPromoteAsyncStatus: async (id: string) => new TripleStoreAsyncPromoteQueue(harness.shareStore!).getStatus(id),
    });
    const share = await post('swm/share', { contextGraphId: CG_ID });
    const queue = new TripleStoreAsyncPromoteQueue(harness.shareStore!);
    const before = await queue.getStatus(share.body.recoveryJobId);
    const cancel = await fetch(`${harness.baseUrl}/api/knowledge-assets/swm/share-jobs/${share.body.recoveryJobId}`, { method: 'DELETE' });
    expect(cancel.status).toBe(409);
    expect(await queue.getStatus(share.body.recoveryJobId)).toEqual(before);
    const ordinary = await queue.enqueue({ contextGraphId: CG_ID, assertionName: 'ordinary', entities: 'all' });
    const ordinaryCancel = await fetch(`${harness.baseUrl}/api/knowledge-assets/swm/share-jobs/${ordinary}`, { method: 'DELETE' });
    expect(ordinaryCancel.status).toBe(200);
    expect(await queue.getStatus(ordinary)).toMatchObject({ state: 'failed', reason: 'cancelled' });
  });

  it.each(['pending', 'inspection-store', 'before-admission', 'terminal'])('one-shot %s keeps its partial contract and VM continuation', async kind => {
    let vmCalls = 0;
    const storeFailure = () => new StoreOperationTimeoutError({ backend: 'blazegraph', operation: 'insert', outcome: 'indeterminate', storeOperation: 'insert' });
    const assertion: Record<string, unknown> = {
      create: async () => 'did:dkg:assertion:partial', write: async () => {},
      finalize: async () => ({ merkleRoot: new Uint8Array(32), authorAddress: ROOTLESS_AUTHOR }),
      promote: async () => {
        if (kind === 'pending') throw createPromotePostCommitFailure(new Error('interrupted'));
        if (kind === 'inspection-store') throw storeFailure();
        throw new CuratorRejectedError(CG_ID);
      },
    };
    await startWith(assertion, { publishFromFinalizedAssertion: async () => {
      vmCalls++;
      return { onChainResult: { status: 'confirmed' } };
    } });
    if (kind === 'before-admission') assertion.prepareDurableShare = async () => { throw storeFailure(); };
    const response = await fetch(`${harness.baseUrl}/api/knowledge-assets`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contextGraphId: CG_ID, name: 'partial', finalize: true, alsoShareSwm: true, alsoPublishVm: true,
        quads: [{ subject: 'urn:s', predicate: 'urn:p', object: '"v"' }] }) });
    const body = await response.json();
    expect(response.status).toBe(kind === 'terminal' ? 207 : 503);
    expect(vmCalls).toBe(kind === 'terminal' ? 1 : 0);
    if (kind !== 'terminal') expect(response.headers.get('retry-after')).toBe('1');
    if (kind === 'before-admission') expect(body.recoveryJobId).toBeUndefined();
    else expect(body).toMatchObject({ recoveryJobId: expect.any(String),
      recoveryState: kind === 'pending' ? 'pending' : 'inspection-required', retryable: kind === 'pending' });
    if (kind !== 'terminal') expect(body).toMatchObject({ created: true, partial: true, failedPhase: 'swm-share', sealed: true, publishReady: false });
  });

  /** The one share job in the queue: the job that an answer about this asset has to name. */
  async function onlyShareJobId(): Promise<string> {
    const jobs = await new TripleStoreAsyncPromoteQueue(harness.shareStore!).list();
    expect(jobs).toHaveLength(1);
    return jobs[0]!.jobId;
  }

  /** The adapters read the share job and its status link from the node's answer, so it has to carry both. */
  function expectShareJob(body: Record<string, unknown>, known: { answer: Record<string, unknown> }, jobId: string) {
    expect(body.recoveryJobId).toBe(jobId);
    expect(body.recoveryStatusUrl).toBe(String(known.answer.recoveryStatusUrl).replace(String(known.answer.recoveryJobId), jobId));
  }

  it('one-shot whose share another call has completed answers the 207 that the adapters read', async () => {
    let admittedOperationId = '';
    const assertion: Record<string, unknown> = { create: async () => 'did:dkg:assertion:completed', write: async () => {},
      finalize: async () => ({ merkleRoot: new Uint8Array(32), authorAddress: ROOTLESS_AUTHOR }),
      promote: async () => ({ promotedCount: 1, sealed: true, publishReady: true }) };
    await startWith(assertion);
    const admit = assertion.admitDurableShare as (request: any, workerId: string) => Promise<unknown>;
    assertion.admitDurableShare = async (request: any, workerId: string) => {
      admittedOperationId = request.recoveryBinding.intent.operationId;
      return admit(request, workerId);
    };
    expect((await post('swm/share', { contextGraphId: CG_ID })).status).toBe(200);
    const completed = await onlyShareJobId();
    assertion.admitDurableShare = async () => { throw new PromoteStaleAdmissionError(admittedOperationId); };

    const res = await postRoot({ contextGraphId: CG_ID, name: ASSERTION_NAME, finalize: true, alsoShareSwm: true,
      quads: [{ subject: 'urn:s', predicate: 'urn:p', object: '"v"' }] });

    const known = partialOutcomes.oneShotShareCompleted;
    expect(res.status).toBe(known.httpStatus);
    expect(res.body).toMatchObject({ recoveryState: 'completed', publishReady: false, errors: known.answer.errors });
    expect(res.body).not.toHaveProperty('swmShared');
    expectShareJob(res.body, known, completed);
  });

  it('one-shot whose share job has to be looked at answers the 207 that the adapters read', async () => {
    await startWith({ create: async () => 'did:dkg:assertion:rejected', write: async () => {},
      finalize: async () => ({ merkleRoot: new Uint8Array(32), authorAddress: ROOTLESS_AUTHOR }),
      promote: async () => { throw new CuratorRejectedError('team'); } });

    const res = await postRoot({ contextGraphId: CG_ID, name: ASSERTION_NAME, finalize: true, alsoShareSwm: true,
      quads: [{ subject: 'urn:s', predicate: 'urn:p', object: '"v"' }] });

    const known = partialOutcomes.oneShotShareInspectionRequired;
    expect(res.status).toBe(known.httpStatus);
    expect(res.body).toMatchObject({ recoveryState: 'inspection-required', retryable: false, errors: known.answer.errors });
    expectShareJob(res.body, known, await onlyShareJobId());
  });

  /** A one-shot create whose share job has failed, with the job's recover, status and clear routes wired to the queue. */
  async function failedOneShotShareJob(promote: (queue: TripleStoreAsyncPromoteQueue) => Promise<unknown>) {
    let queue!: TripleStoreAsyncPromoteQueue;
    const promotes: Array<{ contextGraphId: string; name: string; options: Record<string, unknown> }> = [];
    const assertion: Record<string, unknown> = { create: async () => 'did:dkg:assertion:held', write: async () => {},
      finalize: async () => ({ merkleRoot: new Uint8Array(32), authorAddress: ROOTLESS_AUTHOR }),
      promote: async (contextGraphId: string, name: string, options: Record<string, unknown>) => {
        promotes.push({ contextGraphId, name, options });
        return promote(queue);
      } };
    await startWith(assertion);
    queue = new TripleStoreAsyncPromoteQueue(harness.shareStore!);
    Object.assign(assertion, { recoverPromoteAsync: (id: string) => queue.recover(id),
      getPromoteAsyncStatus: (id: string) => queue.getStatus(id), clearPromoteAsync: (id: string) => queue.clearTerminalJob(id) });
    const share = (name: string) => postRoot({ contextGraphId: CG_ID, name, finalize: true, alsoShareSwm: true,
      quads: [{ subject: 'urn:s', predicate: 'urn:p', object: '"v"' }] });
    const jobRoute = async (jobId: string, verb: 'recover' | 'clear') => {
      const res = await fetch(`${harness.baseUrl}/api/knowledge-assets/swm/share-jobs/${jobId}/${verb}`, { method: 'POST' });
      return { status: res.status, body: await res.json() as Record<string, unknown> };
    };
    const first = await share(ASSERTION_NAME);
    expect(first.body).toMatchObject({ recoveryState: 'inspection-required' });
    return { queue, share, jobRoute, jobId: String(first.body.recoveryJobId), assertion, promotes };
  }

  it('lets recover-share-job, not another share, get an inspection-required share going again', async () => {
    let refused = true;
    const held = await failedOneShotShareJob(async () => {
      if (refused) throw new CuratorRejectedError('team');
      return { promotedCount: 1, sealed: true, publishReady: true };
    });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const again = await post('swm/share', { contextGraphId: CG_ID });
      expect(again.status).toBe(409);
      expect(again.body).toMatchObject({ code: 'SHARE_OWNER_CONFLICT', recoveryJobId: held.jobId });
    }

    refused = false;
    expect(await held.jobRoute(held.jobId, 'recover')).toMatchObject({ status: 200, body: { state: 'queued' } });
    // What the daemon's worker does with the queued job.
    const job = (await held.queue.claimNext('worker'))!;
    const outcome = await runPromoteJob({ job, queue: held.queue, workerId: 'worker', now: Date.now,
      heartbeatIntervalMs: 60_000, log: () => {},
      runPromote: (request, executionAuthority) =>
        executePromoteRequest({ assertion: held.assertion } as never, request, { executionAuthority }) });
    expect(outcome.outcome).toBe('succeeded');
    // The recovered job shared the asset that was held, once.
    expect(held.promotes).toHaveLength(2);
    expect(held.promotes[1]).toMatchObject({ contextGraphId: CG_ID, name: ASSERTION_NAME,
      options: { agentAddress: ROOTLESS_AUTHOR, recoveryBinding: held.promotes[0]!.options.recoveryBinding } });
    expect((await held.queue.getStatus(held.jobId))?.state).toBe('succeeded');
    expect((await post('swm/share', { contextGraphId: CG_ID })).status).toBe(200);
  });

  it('keeps the job of a partial promote: recovery and clearing are refused, another name can be shared', async () => {
    let partial = true;
    const held = await failedOneShotShareJob(async (queue) => {
      if (!partial) return { promotedCount: 1, sealed: true, publishReady: true };
      const [running] = await queue.list({ state: ['running'] });
      await queue.recordCommitMarker(running!.jobId, running!.lease!.claimToken, 'swmInserted');
      throw new CuratorRejectedError('team');
    });
    partial = false;

    const recovery = await held.jobRoute(held.jobId, 'recover');
    expect(recovery.status).toBe(409);
    expect(recovery.body['error']).toMatch(/^Cannot recover job .*partial promote ambiguity/);
    expect((await held.jobRoute(held.jobId, 'clear')).status).toBe(409);
    expect((await post('swm/share', { contextGraphId: CG_ID })).status).toBe(409);
    expect((await held.share('another-name')).body).toMatchObject({ swmShared: true });
  });

  it('preserves retryable share metadata in a one-shot 207 without repeating creation', async () => {
    let vmCalls = 0;
    const create = vi.fn(async () => 'did:dkg:assertion:retryable-share');
    const promote = vi.fn(async () => ({ promotedCount: 1, sealed: true, publishReady: true }));
    const assertion: Record<string, unknown> = { create, promote, write: async () => {},
      finalize: async () => ({ merkleRoot: new Uint8Array(32), authorAddress: ROOTLESS_AUTHOR }) };
    await startWith(assertion, { publishFromFinalizedAssertion: async () => {
      vmCalls++;
      return { status: 'confirmed', onChainResult: { status: 'confirmed' } };
    } });
    const prepare = assertion.prepareDurableShare;
    assertion.prepareDurableShare = async () => { throw createPromoteRetryableFailure(new Error('recipient authority unavailable')); };
    const response = await postRoot({ contextGraphId: CG_ID, name: ASSERTION_NAME, finalize: true,
      alsoShareSwm: true, alsoPublishVm: true, quads: [{ subject: 'urn:s', predicate: 'urn:p', object: '"v"' }] });
    expect(response.status).toBe(207);
    expect(response.body).toMatchObject({ created: true, name: ASSERTION_NAME, status: 'vm-confirmed', errors: [{
      phase: 'swm-share', code: 'PROMOTE_RETRYABLE_FAILURE', retryable: true,
      error: 'A promote prerequisite is temporarily unavailable',
    }] });
    expect(response.body).not.toHaveProperty('recoveryJobId');
    expect(vmCalls).toBe(1);
    expect(promote).not.toHaveBeenCalled();
    assertion.prepareDurableShare = prepare;
    const retry = await post('swm/share', { contextGraphId: CG_ID });
    expect(retry.status).toBe(200);
    expect(retry.body).toMatchObject({ swmShared: true });
    expect(create).toHaveBeenCalledOnce();
    expect(promote).toHaveBeenCalledOnce();
  });

  it.each(['standalone', 'one-shot'])('%s post-commit failure returns a durable recovery handle and protects the queue row', async mode => {
    await startWith({
      create: async () => 'did:dkg:assertion:owned-share',
      write: async () => undefined,
      finalize: async () => ({ assertionUri: 'did:dkg:assertion:owned-share', merkleRoot: new Uint8Array(32),
        authorAddress: ROOTLESS_AUTHOR, schemeVersion: 1, chainId: 1n,
        kav10Address: `0x${'ef'.repeat(20)}`, eip712Digest: `0x${'12'.repeat(32)}` }),
      promote: async () => { throw createPromotePostCommitFailure(new Error('lifecycle insert interrupted')); },
    });
    const res = mode === 'standalone'
      ? await post('swm/share', { contextGraphId: CG_ID })
      : await postRoot({ contextGraphId: CG_ID, name: ASSERTION_NAME, quads: [{
        subject: 'urn:owned-share', predicate: 'https://schema.org/name', object: '"owned"', graph: '',
      }], finalize: true, alsoShareSwm: true });
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ code: 'PROMOTE_POST_COMMIT_FAILURE', retryable: true,
      recoveryState: 'pending', retryAction: 'resume_existing_knowledge_asset' });
    expect(res.body.recoveryStatusUrl).toBe(`/api/knowledge-assets/swm/share-jobs/${res.body.recoveryJobId}`);
    if (mode === 'one-shot') {
      expect(res.body).toMatchObject({ partial: true, failedPhase: 'swm-share', name: ASSERTION_NAME });
      const known = partialOutcomes.oneShotShare.find(({ answer }) => answer.recoveryState === 'pending')!;
      expect(res.status).toBe(known.httpStatus);
      expect(Object.keys(res.body).sort()).toEqual(Object.keys(known.answer).sort());
      for (const field of ['created', 'status', 'sealed', 'publishReady', 'code', 'error', 'recoveryState', 'failedPhase']) {
        expect(res.body[field], field).toEqual(known.answer[field]);
      }
    }
    const queue = new TripleStoreAsyncPromoteQueue(harness.shareStore!);
    expect(await queue.getStatus(res.body.recoveryJobId)).toMatchObject({ state: 'failed_retrying',
      attempt: { lastError: { diagnosticCode: 'PROMOTE_POST_COMMIT_FAILURE', retryable: true } } });
    expect(await queue.clearTerminalJob(res.body.recoveryJobId)).toEqual({ outcome: 'rejected', reason: 'nonterminal' });
  });

  it.each(['create', 'wm/write', 'wm/finalize', 'swm/share'])('%s answers 409 for an asset of the old kind', async (verb) => {
    const refuse = async () => { throw new LegacyKnowledgeAssetReadOnlyError(); };
    await startWith({ history: async () => null, create: refuse, write: refuse, finalize: refuse, promote: refuse });

    const res = verb === 'create'
      ? await postRoot({ contextGraphId: CG_ID, name: ASSERTION_NAME })
      : await post(verb, { contextGraphId: CG_ID, quads: [{ subject: 'urn:s', predicate: 'urn:p', object: '"v"' }] });

    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'LEGACY_KA_READ_ONLY', error: new LegacyKnowledgeAssetReadOnlyError().message });
  });

  it('wm/finalize (layer:swm): rejects read-only before invoking the engine', async () => {
    const finalizeCalls: Array<{ contextGraphId: unknown; name: unknown; opts: any }> = [];
    await startWith({
      finalize: async (contextGraphId: unknown, name: unknown, opts: any) => {
        finalizeCalls.push({ contextGraphId, name, opts });
        throw new Error('must not be called');
      },
    });

    const res = await post('wm/finalize', { contextGraphId: CG_ID, layer: 'swm' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('LEGACY_KA_READ_ONLY');
    expect(String(res.body.error)).toContain('read-only');
    expect(finalizeCalls).toHaveLength(0);
  });

  it.each(['KA_SLOT_ALREADY_CLAIMED', 'KA_RESERVED_ID_MISMATCH'])('atomic create reports %s without attempting writes', async (code) => {
    const writeCalls: unknown[] = [];
    await startWith({
      history: async () => null,
      create: async () => { throw Object.assign(new Error('KA slot is already owned by another lifecycle'), { code }); },
      write: async (...args: unknown[]) => { writeCalls.push(args); },
    });
    const result = await postRoot({
      contextGraphId: CG_ID, name: 'slot-conflict',
      quads: [{ subject: 'urn:s', predicate: 'urn:p', object: '"o"', graph: '' }],
    });
    expect(result.status).toBe(409);
    expect(result.body).toEqual({
      code, error: 'KA slot is already owned by another lifecycle',
    });
    expect(writeCalls).toHaveLength(0);
  });

  it('keeps atomic creation recovery coordinates for an already finalized lifecycle', async () => {
    await startWith({
      history: async () => null,
      create: async () => { throw Object.assign(new Error('already finalized'), { code: 'KA_ASSERTION_ALREADY_FINALIZED' }); },
    });
    const result = await postRoot({
      contextGraphId: CG_ID, name: 'sealed-conflict',
      quads: [{ subject: 'urn:s', predicate: 'urn:p', object: '"o"', graph: '' }],
    });
    expect(result.status).toBe(409);
    expect(result.body).toEqual({
      code: 'KA_ASSERTION_ALREADY_FINALIZED', error: 'already finalized',
      retryAction: 'resume_existing_knowledge_asset', retryKnowledgeAssetName: 'sealed-conflict',
    });
  });

  it.each(['swm/share', 'swm/share-async'])('%s preserves the scoped token lane after lowercase signed atomic create', async (verb) => {
    const signedAuthor = `0x${'ab'.repeat(20)}`;
    const caller = ethers.getAddress(signedAuthor);
    const token = 'scoped-atomic';
    const reservedKaId = (BigInt(signedAuthor) << 96n) | 27n;
    let storedAuthor: string | undefined;
    const lanes: string[] = [];
    const promote = async (_cg: string, _name: string, opts: { agentAddress: string }) => {
      lanes.push(opts.agentAddress);
      if (opts.agentAddress !== storedAuthor) throw new Error('Missing stored lifecycle');
      return { promotedCount: 1, sealed: true, publishReady: true, jobId: 'scoped-share' };
    };
    daemonState.promoteWorkerAvailable = true;
    await startWith({
      history: async () => null,
      create: async (_cg: string, _name: string, opts: { agentAddress: string }) => {
        storedAuthor = opts.agentAddress;
        return 'did:dkg:assertion:scoped';
      },
      write: async (_cg: string, _name: string, _quads: unknown, opts: { agentAddress: string }) => { lanes.push(opts.agentAddress); },
      finalize: async (_cg: string, _name: string, opts: { agentAddress: string }) => {
        lanes.push(opts.agentAddress);
        return { assertionUri: 'did:dkg:assertion:scoped', merkleRoot: new Uint8Array(32), authorAddress: signedAuthor, schemeVersion: 1, chainId: 1n, kav10Address: `0x${'ef'.repeat(20)}`, eip712Digest: `0x${'12'.repeat(32)}` };
      },
      promote, promoteAsync: promote,
    }, { resolveAgentByToken: (candidate?: string) => candidate === token ? caller : undefined },
    { requestToken: token, requestAgentAddress: caller });
    expect((await postRoot({ contextGraphId: CG_ID, name: ASSERTION_NAME,
      quads: [{ subject: 'urn:s', predicate: 'urn:p', object: '"o"', graph: '' }], finalize: true,
      preSignedAuthorAttestation: { address: signedAuthor, reservedKaId: reservedKaId.toString(),
        signature: { r: `0x${'01'.repeat(32)}`, vs: `0x${'02'.repeat(32)}` } },
    })).status).toBe(201);
    expect(storedAuthor).toBe(caller);
    // Ordinary share and an explicit same-address selector must find that lane.
    expect((await post(verb, { contextGraphId: CG_ID })).status).toBe(200);
    expect((await post(verb, { contextGraphId: CG_ID, selectedAuthorAgentAddress: signedAuthor })).status).toBe(200);
    expect(lanes).toEqual([caller, caller, caller, caller]);
  });

  it('swm/share: an unrelated promote error still propagates (not silently 409ed)', async () => {
    // Guard: the new 409 branch must only catch UNSEALED_SHARE_BLOCKED. Any
    // other error rethrows to the outer handler (→ 500 here).
    await startWith({
      promote: async () => {
        throw new Error('some unrelated engine failure');
      },
    });

    const res = await post('swm/share', { contextGraphId: CG_ID });
    expect(res.status).toBeGreaterThanOrEqual(500);
  });

  it.each([
    { status: 'confirmed', contextGraphError: undefined, expectedStatus: 200, reason: undefined },
    { status: 'confirmed', contextGraphError: 'binding failed', expectedStatus: 207, reason: 'binding failed' },
    { status: 'tentative', contextGraphError: 'binding failed', expectedStatus: 502, reason: 'binding failed' },
    { status: 'tentative', contextGraphError: undefined, expectedStatus: 502, reason: 'status: tentative' },
    { status: 'failed', contextGraphError: undefined, expectedStatus: 502, reason: 'status: failed' },
  ])('maps $status with contextGraphError=$contextGraphError to $expectedStatus', async ({ status, contextGraphError, expectedStatus, reason }) => {
    await startWith({}, {
      publishFromFinalizedAssertion: async () => ({ status, contextGraphError }),
    });
    const res = await post('vm/publish', { contextGraphId: CG_ID });
    expect(res.status).toBe(expectedStatus);
    if (reason) expect(res.body.error).toContain(reason);
  });

  it.each([
    { route: 'vm/publish', status: 'confirmed', expectedStatus: 200 },
    { route: 'one-shot create', status: 'vm-confirmed', expectedStatus: 201 },
  ])('$route still answers $expectedStatus when the clear it was asked for failed, and says so', async ({ route, status, expectedStatus }) => {
    // A store's error can name the store's address, with the login in it. The answer must not.
    const published: Record<string, unknown> = { status: 'confirmed',
      sharedMemoryClearError: 'delete refused by https://user:secret@store.example/sparql, store offline' };
    const publishFromFinalizedAssertion = vi.fn(async (..._args: unknown[]) => published);
    await startWith({ create: async () => 'did:dkg:assertion:cleared', write: async () => {},
      finalize: async () => ({ merkleRoot: new Uint8Array(32), authorAddress: ROOTLESS_AUTHOR }),
    }, { publishFromFinalizedAssertion });
    const publish = () => route === 'vm/publish'
      ? post('vm/publish', { contextGraphId: CG_ID, options: { clearSharedMemoryAfter: true } })
      : postRoot({ contextGraphId: CG_ID, name: ASSERTION_NAME, finalize: true, alsoPublishVm: { clearSharedMemoryAfter: true },
        quads: [{ subject: 'urn:s', predicate: 'urn:p', object: '"v"' }] });

    const failed = await publish();
    expect(failed.status).toBe(expectedStatus);
    expect(failed.body).toMatchObject({ status, sharedMemoryClearError: 'delete refused by [rpc], store offline' });
    expect(failed.body).not.toHaveProperty('error');
    expect(failed.body).not.toHaveProperty('errors');

    delete published.sharedMemoryClearError;
    const cleared = await publish();
    const { sharedMemoryClearError: _, ...rest } = failed.body;
    expect(cleared.status).toBe(expectedStatus);
    expect(cleared.body).toEqual(rest);
    expect(publishFromFinalizedAssertion.mock.calls.map(([, , options]) => options))
      .toEqual(Array(2).fill(expect.objectContaining({ clearSharedMemoryAfter: true })));
  });

  it('rejects the retired create promote flag before mutation', async () => {
    for (const promote of [true, false]) {
      let mutations = 0;
      await startWith({
        create: async () => { mutations += 1; },
        write: async () => { mutations += 1; },
        finalize: async () => { mutations += 1; },
        promote: async () => { mutations += 1; },
      });

      const res = await postRoot({
        contextGraphId: CG_ID,
        name: `legacy-promote-${promote}`,
        quads: [{ subject: 'urn:test:legacy', predicate: 'http://schema.org/name', object: '"Legacy"' }],
        finalize: true,
        promote,
      });

      expect(res.status).toBe(400);
      expect(String(res.body.error)).toContain('promote');
      expect(mutations).toBe(0);

      await harness.close();
    }
  });

  it('wm/pull-from: UNSEALED_PULL_FROM_BLOCKED → 409 { code, error }', async () => {
    await startWith({
      pullFrom: async () => {
        throw Object.assign(
          new Error('Cannot pull an unsealed Knowledge Asset into WM'),
          { code: 'UNSEALED_PULL_FROM_BLOCKED' },
        );
      },
    });

    const res = await post('wm/pull-from', { contextGraphId: CG_ID, layer: 'swm' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('UNSEALED_PULL_FROM_BLOCKED');
    expect(String(res.body.error)).toContain('unsealed Knowledge Asset');
  });

  it.each([
    { code: 'SUB_GRAPH_NOT_FOUND', status: 400 },
    { code: 'SUB_GRAPH_LOOKUP_UNAVAILABLE', status: 503 },
    { code: 'KA_PROMOTE_RECOVERY_REQUIRED', status: 409 },
    { code: 'STORE_OPERATION_TIMEOUT', status: 503 },
    { code: 'WM_RECOVERY_UNAVAILABLE', status: 503 },
    { code: 'WM_RECOVERY_VERIFICATION_FAILED', status: 500 },
  ])('wm/pull-from preserves structured $code errors after delegation', async ({ code, status }) => {
    await startWith({ pullFrom: async () => {
      throw Object.assign(new Error('bounded pull failure'), { code, retryable: true });
    } });
    const res = await post('wm/pull-from', { contextGraphId: CG_ID, layer: 'swm' });
    expect(res.status).toBe(status);
    expect(res.body.code).toBe(code);
    if (status === 503) expect(res.body.retryable).toBe(true);
  });

  it('wm/pull-from: an unrelated pull error still propagates (not silently 409ed)', async () => {
    // Guard: only the explicit lifecycle conflict codes map to 409. Any other
    // error rethrows to the outer handler (→ 500).
    await startWith({
      pullFrom: async () => {
        throw new Error('some unrelated pull failure');
      },
    });

    const res = await post('wm/pull-from', { contextGraphId: CG_ID, layer: 'swm' });
    expect(res.status).toBeGreaterThanOrEqual(500);
  });

  // #1116 (round 5, FIX 5): the async swm/share queue ALWAYS seals (the safe
  // default) and can't carry skipSeal through the job — it used to silently drop
  // it. The route now rejects a non-boolean skipSeal (parity with the sync route)
  // and a truthy boolean outright (rather than honoring it differently).
  describe('swm/share-async skipSeal validation', () => {
    afterEach(() => {
      daemonState.promoteWorkerAvailable = false;
    });

    it('rejects a non-boolean skipSeal with 400', async () => {
      daemonState.promoteWorkerAvailable = true;
      await startWith({
        promoteAsync: async () => ({ jobId: 'should-not-reach' }),
      });
      const res = await post('swm/share-async', { contextGraphId: CG_ID, skipSeal: 'false' });
      expect(res.status).toBe(400);
      expect(String(res.body.error)).toContain('skipSeal');
    });

    it('rejects a truthy boolean skipSeal with 400', async () => {
      daemonState.promoteWorkerAvailable = true;
      await startWith({
        promoteAsync: async () => ({ jobId: 'should-not-reach' }),
      });
      const res = await post('swm/share-async', { contextGraphId: CG_ID, skipSeal: true });
      expect(res.status).toBe(400);
      expect(String(res.body.error)).toContain('not supported');
    });

    it('accepts skipSeal:false (the seal-always default) and enqueues', async () => {
      daemonState.promoteWorkerAvailable = true;
      await startWith({
        promoteAsync: async () => ({ jobId: 'job-123' }),
      });
      const res = await post('swm/share-async', { contextGraphId: CG_ID, skipSeal: false });
      expect(res.status).toBe(200);
      expect(res.body.jobId).toBe('job-123');
    });
  });
});
