import { executePromoteRequest } from '../src/daemon/worker/execute-promote-request.js';
import { classifySynchronousShareFailure } from '../src/daemon/routes/durable-share-response.js';
import { DurableShareFailure } from '../src/daemon/routes/durable-share-failure.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { contextGraphMetaUri } from '@origintrail-official/dkg-core';
import { UnsupportedTripleStoreCapabilityError } from '@origintrail-official/dkg-storage';
import { TripleStoreAsyncPromoteQueue, CuratorUnconfirmedError, PromoteAdmissionUncertainError, PromoteStaleAdmissionError } from '@origintrail-official/dkg-publisher';
import { finalizeRootlessAssertionForTest } from '../../publisher/test/_helpers/rootless-lifecycle.js';
import { durableSynchronousShare } from '../src/daemon/routes/durable-synchronous-share.js';
import { daemonState } from '../src/daemon/state.js';
import { createPromoteWorkerSupervisor, runPromoteJob } from '../src/daemon/worker/async-promote-worker.js';
import { CG, NAME, AUTHOR, lifecycle, setup, serveShares, signer } from './_helpers/durable-synchronous-share.js';
vi.mock('@origintrail-official/dkg-agent', () => import('../../agent/src/index.js'));
vi.mock('@origintrail-official/dkg-publisher', () => import('../../publisher/src/index.js'));

afterEach(() => { daemonState.promoteWorkerAvailable = false; });

describe('durable synchronous share: admission', () => {
  it('rechecks the author before admitting a prepared durable owner', async () => {
    const { store, agent, finalized } = await setup();
    const prepared = await agent.assertion.prepareDurableShare(CG, NAME, { agentAddress: AUTHOR });
    await expect(agent.assertion.admitDurableShare({ contextGraphId: CG, assertionName: NAME, entities: 'all',
      ...prepared, authorAgentAddress: '0x3333333333333333333333333333333333333333' }, 'admission-check'))
      .rejects.toMatchObject({ code: 'KA_SHARE_AUTHOR_MISMATCH' });
    expect(await agent.promoteQueue.list()).toHaveLength(0);
    expect(await store.countQuads(finalized.sharedGraphUri)).toBe(0);
    daemonState.promoteWorkerAvailable = true;
    await expect(durableSynchronousShare(agent, CG, NAME, { agentAddress: AUTHOR, authorAgentAddress: AUTHOR }))
      .resolves.toMatchObject({ publishReady: true });
    await store.close();
  });

  it('rejects a synchronous author mismatch before ownership and permits the corrected request', async () => {
    const { store, agent, finalized } = await setup();
    daemonState.promoteWorkerAvailable = true;
    const mismatch = await durableSynchronousShare(agent, CG, NAME, { agentAddress: AUTHOR,
      authorAgentAddress: '0x3333333333333333333333333333333333333333' }).catch(error => error);
    expect(mismatch).toMatchObject({ code: 'KA_SHARE_AUTHOR_MISMATCH' });
    expect(classifySynchronousShareFailure(mismatch, { contextGraphId: CG, name: NAME, phase: 'swm-share' }))
      .toMatchObject({ status: 409, body: { code: 'KA_SHARE_AUTHOR_MISMATCH' } });
    expect(await agent.promoteQueue.list()).toHaveLength(0);
    expect(await store.countQuads(finalized.sharedGraphUri)).toBe(0);
    expect(await store.countQuads(finalized.graphUri)).toBe(1);
    await expect(durableSynchronousShare(agent, CG, NAME, { agentAddress: AUTHOR, authorAgentAddress: signer.address }))
      .resolves.toMatchObject({ promotedCount: 1, publishReady: true });
    const jobs = await agent.promoteQueue.list();
    expect(jobs).toHaveLength(1);
    expect(jobs[0].state).toBe('succeeded');
    await store.close();
  });

  it('completes an ordinary share with a matching mixed-case author hint', async () => {
    const { store, agent, finalized } = await setup();
    const id = await agent.promoteQueue.enqueue({ contextGraphId: CG, assertionName: NAME, agentAddress: AUTHOR,
      authorAgentAddress: signer.address, entities: 'all' });
    const job = (await agent.promoteQueue.claimNext('author-check'))!;
    expect(await runPromoteJob({ job, queue: agent.promoteQueue, workerId: 'author-check',
      runPromote: (r, executionAuthority) => executePromoteRequest(agent, r, { executionAuthority }),
      now: Date.now, heartbeatIntervalMs: 0, log: () => {} })).toMatchObject({ outcome: 'succeeded' });
    expect((await agent.promoteQueue.getStatus(id))?.result?.shareEvidence?.seal.authorAddress).toBe(AUTHOR);
    expect(await store.countQuads(finalized.sharedGraphUri)).toBe(1);
    expect(await store.countQuads(finalized.graphUri)).toBe(0);
    await store.close();
  });

  it('rejects a mismatched share author before SWM commit through the real worker', async () => {
    const { store, agent, finalized } = await setup();
    const request = { contextGraphId: CG, assertionName: NAME, agentAddress: AUTHOR,
      authorAgentAddress: '0x3333333333333333333333333333333333333333', entities: 'all' as const };
    const id = await agent.promoteQueue.enqueue(request), job = (await agent.promoteQueue.claimNext('author-check'))!;
    const gossip = vi.spyOn(agent, 'publishWorkspaceGossip');
    const result = await runPromoteJob({ job, queue: agent.promoteQueue, workerId: 'author-check',
      runPromote: (r, executionAuthority) => executePromoteRequest(agent, r, { executionAuthority }),
      now: Date.now, heartbeatIntervalMs: 0, log: () => {} });
    expect(result).toMatchObject({ outcome: 'failed_terminal', cause: { code: 'KA_SHARE_AUTHOR_MISMATCH' } });
    expect((await agent.promoteQueue.getStatus(id))?.state).toBe('failed');
    expect(await store.countQuads(finalized.sharedGraphUri)).toBe(0);
    expect(await store.countQuads(finalized.graphUri)).toBe(1);
    expect(gossip).not.toHaveBeenCalled();
    await store.close();
  });

  it.each(['unowned-precommit', 'bound-precommit', 'committed-missing-layer'])('preflights only new uncommitted admission (%s)', async state => {
    const { store, agent, publisher, finalized } = await setup();
    const opts = { publisherPeerId: agent.node.peerId.toString(), confirmBeforeCommit: async () => { throw new CuratorUnconfirmedError(CG); } };
    await expect(publisher.assertionPromote(CG, NAME, AUTHOR, opts)).rejects.toMatchObject({ code: 'CURATOR_UNCONFIRMED' });
    const original = await publisher.prepareAssertionPromoteRecovery(CG, NAME, AUTHOR, opts, true);
    expect('completedResult' in original).toBe(false);
    if (state === 'bound-precommit') await agent.promoteQueue.enqueue({ contextGraphId: CG, assertionName: NAME, entities: 'all', agentAddress: AUTHOR, recoveryBinding: original as any });
    if (state === 'committed-missing-layer') {
      await publisher.assertionPromote(CG, NAME, AUTHOR, { ...opts, confirmBeforeCommit: async () => ({ applied: true }) });
      await store.delete([{ subject: lifecycle, predicate: 'http://dkg.io/ontology/memoryLayer', object: '"SWM"', graph: contextGraphMetaUri(CG) }]);
    }
    const before = await store.query(`CONSTRUCT { ?s ?p ?o } WHERE { GRAPH <${contextGraphMetaUri(CG)}> { ?s ?p ?o } }`);
    const preflight = vi.fn(async () => { throw new Error('author inventory signer unavailable'); });
    const admission = publisher.prepareAssertionPromoteRecovery(CG, NAME, AUTHOR, opts, true, preflight);
    if (state === 'unowned-precommit') await expect(admission).rejects.toThrow('author inventory signer unavailable');
    else await expect(admission).resolves.toEqual(original);
    expect(preflight).toHaveBeenCalledTimes(state === 'unowned-precommit' ? 1 : 0);
    expect(await store.query(`CONSTRUCT { ?s ?p ?o } WHERE { GRAPH <${contextGraphMetaUri(CG)}> { ?s ?p ?o } }`)).toEqual(before);
    expect(await store.countQuads(finalized.graphUri)).toBe(state === 'committed-missing-layer' ? 0 : 1);
    expect(await store.countQuads(finalized.sharedGraphUri)).toBe(state === 'committed-missing-layer' ? 1 : 0);
    expect(await agent.promoteQueue.list()).toHaveLength(state === 'bound-precommit' ? 1 : 0);
    await store.close();
  });

  it('retires a producer-certified first-attempt size rejection and permits discard', async () => {
    const {store, agent, publisher} = await setup();
    const name = 'oversized';
    await publisher.assertionCreate(CG, name, AUTHOR);
    await publisher.assertionWrite(CG, name, AUTHOR, Array.from({length:80},(_,i)=>({subject:'urn:large',predicate:`urn:value:${i}`,object:JSON.stringify('x'.repeat(55_000))})));
    const seal = await finalizeRootlessAssertionForTest({publisher,store,contextGraphId:CG,name,agentAddress:AUTHOR});
    daemonState.promoteWorkerAvailable = true;
    await expect(durableSynchronousShare(agent, CG, name, {agentAddress:AUTHOR}))
      .rejects.toMatchObject({code:'SWM_GOSSIP_PAYLOAD_TOO_LARGE'});
    const [job] = await agent.promoteQueue.list();
    expect(job.state).toBe('failed');
    expect(job.attempt.lastError).toMatchObject({classification:'cap_exceeded',retryable:false,
      diagnosticCode:'PROMOTE_NO_EFFECT_REJECTION',noEffectProof:{sealDigest:job.request.recoveryBinding!.sealDigest,
        operationId:job.request.recoveryBinding!.intent.operationId}});
    expect(await store.countQuads(seal.sharedGraphUri)).toBe(0);
    await expect(agent.assertion.discard(CG, name, {agentAddress:AUTHOR})).resolves.toBeUndefined();
    expect(await store.countQuads(seal.graphUri)).toBe(0);
    const reopened=new TripleStoreAsyncPromoteQueue(store);
    await expect(reopened.recover(job.jobId)).rejects.toThrow('retired no-effect rejection');
    expect(await reopened.clearTerminalJob(job.jobId)).toEqual({outcome:'cleared'});
    await store.close();
  });

  it('does not retire an arbitrary cap-like failure without a producer certificate', async () => {
    const {store,agent} = await setup();
    daemonState.promoteWorkerAvailable = true;
    const assertion=agent.assertion;
    vi.spyOn(agent,'assertion','get').mockReturnValue({...assertion,promote:async()=>{
      throw Object.assign(new Error('payload too large'),{code:'SWM_GOSSIP_PAYLOAD_TOO_LARGE',noEffectProof:{}});
    }});
    const error=await durableSynchronousShare(agent,CG,NAME,{agentAddress:AUTHOR}).catch(e=>e);
    expect(error.observation.state).toBe('inspection-required');
    const job=await agent.promoteQueue.getStatus(error.observation.jobId);
    expect(job!.attempt.lastError!.noEffectProof).toBeUndefined();
    await expect(assertion.discard(CG,NAME,{agentAddress:AUTHOR})).rejects.toMatchObject({code:'KA_PROMOTE_RECOVERY_REQUIRED'});
    expect(await agent.promoteQueue.clearTerminalJob(job!.jobId)).toMatchObject({outcome:'rejected'});
    await store.close();
  });

  it('executes the admitted fields inline and in the worker despite later HTTP option mutation', async () => {
    const {store,agent}=await setup(); daemonState.promoteWorkerAvailable=true; store.remaining=1;
    const options={agentAddress:AUTHOR,subGraphName:undefined as string|undefined,curatorAckTimeoutMs:1234};
    const queue=agent.promoteQueue, enqueue=queue.enqueueAndClaim.bind(queue);
    vi.spyOn(queue,'enqueueAndClaim').mockImplementation(async(request,worker)=>{
      const job=await enqueue(request,worker); options.agentAddress=`0x${'22'.repeat(20)}`;options.subGraphName='mutated';return job;
    });
    const assertion=agent.assertion, promote=vi.fn(assertion.promote);
    vi.spyOn(agent,'assertion','get').mockReturnValue({...assertion,promote});
    const error=await durableSynchronousShare(agent,CG,NAME,options).catch(e=>e);
    expect(error.observation.state).toBe('pending');
    const original=await queue.getStatus(error.observation.jobId);
    const supervisor=createPromoteWorkerSupervisor({agent,workerConcurrency:1,pollIntervalMs:10,log:()=>undefined});
    try { await supervisor.start(); await vi.waitFor(async()=>expect((await queue.getStatus(original!.jobId))?.state).toBe('succeeded')); }
    finally {await supervisor.stop();}
    expect(promote).toHaveBeenCalledTimes(2);
    for(const [cg,name,opts] of promote.mock.calls){expect([cg,name]).toEqual([CG,NAME]);expect(opts).toMatchObject({agentAddress:AUTHOR,entities:'all',recoveryBinding:original!.request.recoveryBinding});expect(opts!.subGraphName).toBeUndefined();}
    expect(promote.mock.calls[0][2]!.curatorAckTimeoutMs).toBe(1234);
    expect(promote.mock.calls[1][2]!.curatorAckTimeoutMs).toBeUndefined();
    await store.close();
  });

  it.each([true, false])('returns a defined HTTP conflict for concurrent prepared shares (owner readable=%s)', async readable => {
    const { store, agent, publisher } = await setup();
    daemonState.promoteWorkerAvailable = true;
    const assertion = agent.assertion;
    let calls = 0, releaseSecond!: () => void, bothPrepared!: () => void;
    const ready = new Promise<void>(resolve => { bothPrepared = resolve; });
    const secondGate = new Promise<void>(resolve => { releaseSecond = resolve; });
    vi.spyOn(agent, 'assertion', 'get').mockReturnValue({ ...assertion, prepareDurableShare: async (...args) => {
      const index = ++calls, prepared = await assertion.prepareDurableShare(...args);
      if (index === 1) await ready;
      else { bothPrepared(); await secondGate; }
      return prepared;
    } });
    const { post, close } = await serveShares(agent);
    try {
      const winner = post();
      await vi.waitFor(() => expect(calls).toBe(1));
      const stale = post();
      const success = await winner;
      expect(success.status).toBe(200);
      const original = await success.json();
      const jobs = await agent.promoteQueue.list();
      // OT-RFC-73 P8a: the owner is read through the selector's own key, never by listing the whole context graph.
      const wide = vi.spyOn(agent.promoteQueue, 'list'), lookup = vi.spyOn(agent.promoteQueue, 'listForSelector');
      if (!readable) lookup.mockRejectedValue(new Error('queue observation unavailable'));
      releaseSecond();
      const conflict = await stale, body = await conflict.json();
      expect(conflict.status).toBe(409);
      expect(jobs).toHaveLength(1);
      expect(body).toMatchObject({ code: 'SHARE_ADMISSION_STALE', retryable: false });
      expect(lookup).toHaveBeenCalledTimes(1);
      expect(lookup).toHaveBeenCalledWith(expect.objectContaining({ contextGraphId: CG, assertionName: NAME, agentAddress: jobs[0].request.agentAddress, subGraphName: undefined }));
      expect(wide).not.toHaveBeenCalled();
      if (readable) expect(body).toMatchObject({ recoveryState: 'completed', recoveryJobId: jobs[0].jobId });
      else expect(body).not.toHaveProperty('recoveryJobId');
      expect(body).not.toHaveProperty('recoveryBinding'); expect(body).not.toHaveProperty('claimToken');
      expect(jobs[0].request.recoveryBinding?.intent.operationId).toBe(original.shareOperationId);
      expect(await publisher.hasSwmShareComplete(CG, NAME, AUTHOR)).toBe(true);
      await expect(agent.resolveFinalizedAssertionVmPublishIntent(CG, NAME, { agentAddress: AUTHOR })).resolves.toBeDefined();
    } finally {
      releaseSecond(); await close(); await store.close();
    }
  });

  it('rejects a stale prepared admission without revoking the completed winner', async()=>{
    const {store,agent,publisher}=await setup();
    const first=await agent.assertion.prepareDurableShare(CG,NAME,{agentAddress:AUTHOR});
    const second=await agent.assertion.prepareDurableShare(CG,NAME,{agentAddress:AUTHOR});
    expect(first.recoveryBinding.intent.operationId).not.toBe(second.recoveryBinding.intent.operationId);
    const job=await agent.assertion.admitDurableShare({contextGraphId:CG,assertionName:NAME,entities:'all',...first},'winner');
    expect((await runPromoteJob({job,queue:agent.promoteQueue,workerId:'winner',now:Date.now,
      heartbeatIntervalMs:60_000,log:()=>undefined,runPromote:()=>agent.assertion.promote(CG,NAME,first)})).outcome).toBe('succeeded');
    const publishable=await agent.resolveFinalizedAssertionVmPublishIntent(CG,NAME,{agentAddress:AUTHOR});
    await expect(agent.assertion.admitDurableShare({contextGraphId:CG,assertionName:NAME,entities:'all',...second},'stale'))
      .rejects.toMatchObject({code:'KA_PROMOTE_RECOVERY_BINDING_CONFLICT'});
    expect(await publisher.hasSwmShareComplete(CG,NAME,AUTHOR)).toBe(true);
    expect(await agent.resolveFinalizedAssertionVmPublishIntent(CG,NAME,{agentAddress:AUTHOR})).toEqual(publishable);
    expect(await agent.promoteQueue.list()).toHaveLength(1);
    expect((await agent.promoteQueue.getStatus(job.jobId))?.state).toBe('succeeded');
    await store.close();
  });

  it('fails before content mutation when atomic queue persistence is refused', async () => {
    const { store, agent, finalized } = await setup();
    daemonState.promoteWorkerAvailable = true;
    const assertion = agent.assertion;
    const promote = vi.fn(assertion.promote);
    vi.spyOn(agent, 'assertion', 'get').mockReturnValue({ ...assertion, promote });
    vi.spyOn(store, 'replaceSubject').mockRejectedValue(new UnsupportedTripleStoreCapabilityError('replaceSubject'));
    const error = await durableSynchronousShare(agent, CG, NAME, { agentAddress: AUTHOR }).catch(e => e);
    expect(error).toBeInstanceOf(DurableShareFailure);
    expect(error.cause).toBeInstanceOf(PromoteAdmissionUncertainError);
    expect(error.observation).toEqual({ state: 'admission-unconfirmed', jobId: error.cause.jobId });
    expect(await agent.promoteQueue.getStatus(error.cause.jobId)).toBeNull();
    expect(promote).not.toHaveBeenCalled();
    expect(await store.countQuads(finalized.sharedGraphUri)).toBe(0);
    expect(await store.countQuads(finalized.graphUri)).toBe(1);
    await store.close();
  });

  it('answers that the disk is full when the job could not be saved, without the path', async () => {
    const { store, agent, finalized } = await setup();
    daemonState.promoteWorkerAvailable = true;
    vi.spyOn(store, 'replaceSubject').mockRejectedValue(Object.assign(
      new Error("ENOSPC: no space left on device, open '/srv/node-home/store.nq.tmp'"), { code: 'ENOSPC' }));
    const error = await durableSynchronousShare(agent, CG, NAME, { agentAddress: AUTHOR }).catch(e => e);
    const answer = classifySynchronousShareFailure(error, { contextGraphId: CG, name: NAME, phase: 'swm-share' });
    expect(answer).toMatchObject({ status: 503, headers: { 'Retry-After': '1' }, body: {
      code: 'SHARE_ADMISSION_UNCERTAIN', retryable: true, recoveryState: 'admission-unconfirmed',
      error: "Durable share admission could not be confirmed: the node's disk is full",
    } });
    expect(JSON.stringify(answer)).not.toMatch(/node-home|ENOSPC/);
    expect(await store.countQuads(finalized.sharedGraphUri)).toBe(0);
    await store.close();
  });

  it('recovers an admission whose atomic write committed but its acknowledgement was lost', async () => {
    const { store, agent, finalized } = await setup();
    let now = Date.now();
    const q = new TripleStoreAsyncPromoteQueue(store, { now: () => now, leaseMs: 100 });
    daemonState.promoteWorkerAvailable = true;
    vi.spyOn(agent, 'promoteQueue', 'get').mockReturnValue(q);
    const assertion = agent.assertion;
    const promote = vi.fn(assertion.promote);
    vi.spyOn(agent, 'assertion', 'get').mockReturnValue({ ...assertion, promote });
    const replace = store.replaceSubject.bind(store);
    vi.spyOn(store, 'replaceSubject').mockImplementationOnce(async (...args) => {
      await replace(...args); throw new Error('acknowledgement lost');
    });
    const error = await durableSynchronousShare(agent, CG, NAME, { agentAddress: AUTHOR }).catch(e => e);
    expect(error).toBeInstanceOf(DurableShareFailure);
    expect(error.cause).toBeInstanceOf(PromoteAdmissionUncertainError);
    expect(error.observation).toEqual({ state: 'admission-unconfirmed', jobId: error.cause.jobId });
    const persisted = await q.getStatus(error.cause.jobId);
    expect(persisted?.state).toBe('running');
    expect(promote).not.toHaveBeenCalled();
    expect(await store.countQuads(finalized.sharedGraphUri)).toBe(0);
    expect(await store.countQuads(finalized.graphUri)).toBe(1);
    now += 101;
    const reopened = new TripleStoreAsyncPromoteQueue(store, { now: () => now, leaseMs: 100 });
    const reclaimed = await reopened.claimNext('new');
    expect(reclaimed?.jobId).toBe(error.cause.jobId);
    expect(reclaimed?.request.recoveryBinding).toEqual(persisted.request.recoveryBinding);
    expect(await assertion.promote(CG, NAME, { agentAddress: AUTHOR, recoveryBinding: reclaimed.request.recoveryBinding })).toMatchObject({
      promotedCount: 1, shareOperationId: persisted.request.recoveryBinding.intent.operationId,
    });
    await store.close();
  });
});

/**
 * OT-RFC-73 P8a: the winner of a stale prepared admission is found under the selector's own uniqueness key. A selector names the sub-graph too, so a
 * share into a sub-graph looks its owner up under that sub-graph and not under the context graph's default. A queue without the key-scoped lookup falls
 * back to the context-graph listing. The queue here is a stand-in that records what the route asks of it, so each branch runs.
 */
describe('durable synchronous share: finding the winner of a stale admission', () => {
  const SUB = 'sg-1', OPERATION = 'op-winner';
  const ownerJob = (jobId: string, subGraphName: string | undefined, operationId = OPERATION) => ({
    jobId, state: 'succeeded',
    request: { contextGraphId: CG, assertionName: NAME, agentAddress: AUTHOR, subGraphName, recoveryBinding: { intent: { operationId } } },
  });
  function lostRace(queue: Record<string, unknown>) {
    daemonState.promoteWorkerAvailable = true;
    const prepared = { agentAddress: AUTHOR, recoveryBinding: { intent: { operationId: 'op-stale' } } };
    const agent = {
      promoteQueue: { enqueueAndClaim: vi.fn(), effectiveLeaseMs: 60_000, getStatus: vi.fn(async (jobId: string) => (jobId === 'winner' ? ownerJob('winner', SUB) : null)), ...queue },
      assertion: { prepareDurableShare: vi.fn(async () => prepared), admitDurableShare: vi.fn(async () => { throw new PromoteStaleAdmissionError(OPERATION); }) },
    };
    return agent as unknown as Parameters<typeof durableSynchronousShare>[0] & { promoteQueue: Record<string, ReturnType<typeof vi.fn>> };
  }

  it('reads the owner of a share into a sub-graph under that sub-graph, and picks the job of the winning operation in it', async () => {
    const listForSelector = vi.fn(async () => [ownerJob('decoy-default', undefined), ownerJob('decoy-operation', SUB, 'op-other'), ownerJob('winner', SUB)]);
    const list = vi.fn(async () => []);
    const agent = lostRace({ listForSelector, list });
    const failure = await durableSynchronousShare(agent, CG, NAME, { agentAddress: AUTHOR, subGraphName: SUB }).catch(e => e);
    expect(failure).toBeInstanceOf(DurableShareFailure);
    expect(failure.observation).toEqual({ state: 'completed', jobId: 'winner' });
    expect(listForSelector).toHaveBeenCalledTimes(1);
    expect(listForSelector).toHaveBeenCalledWith({ contextGraphId: CG, assertionName: NAME, agentAddress: AUTHOR, subGraphName: SUB });
    expect(list).not.toHaveBeenCalled();
  });

  it('does not take a winner stored under the default sub-graph for the owner of a sub-graph share', async () => {
    const agent = lostRace({ listForSelector: vi.fn(async () => [ownerJob('winner', undefined)]) });
    const failure = await durableSynchronousShare(agent, CG, NAME, { agentAddress: AUTHOR, subGraphName: SUB }).catch(e => e);
    expect(failure).toBeInstanceOf(PromoteStaleAdmissionError);
  });

  it('falls back to the context-graph listing for a queue without the key-scoped lookup, and still matches on the sub-graph', async () => {
    const list = vi.fn(async () => [ownerJob('decoy-default', undefined), ownerJob('winner', SUB)]);
    const agent = lostRace({ list });
    expect(agent.promoteQueue['listForSelector']).toBeUndefined();
    const failure = await durableSynchronousShare(agent, CG, NAME, { agentAddress: AUTHOR, subGraphName: SUB }).catch(e => e);
    expect(failure).toBeInstanceOf(DurableShareFailure);
    expect(failure.observation).toEqual({ state: 'completed', jobId: 'winner' });
    expect(list).toHaveBeenCalledTimes(1);
    expect(list).toHaveBeenCalledWith({ contextGraphId: CG });
  });

  it.each(['listForSelector', 'list'])('reports the stale admission as it is when the owner cannot be read (%s)', async (reader) => {
    const agent = lostRace({ [reader]: vi.fn(async () => { throw new Error('queue observation unavailable'); }) });
    const failure = await durableSynchronousShare(agent, CG, NAME, { agentAddress: AUTHOR, subGraphName: SUB }).catch(e => e);
    expect(failure).toBeInstanceOf(PromoteStaleAdmissionError);
  });
});
