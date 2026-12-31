import { bindUnstartedPromoteJob, classifyQueuedSharePreparation } from '../src/bind-promote-recovery.js';
import { literal, uniquenessKey, PROMOTE_UNIQUENESS_KEY, PROMOTE_STATE, PROMOTE_PAYLOAD } from '../src/async-promote-queue-utils.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { TypedEventBus, generateEd25519Keypair, assertionLifecycleUri, contextGraphAssertionUri, contextGraphMetaUri, contextGraphSharedMemoryMetaUri,
  ASSERTION_SEAL_PREDICATES, SwmGossipPayloadTooLargeError } from '@origintrail-official/dkg-core';
import { GraphManager, OxigraphStore } from '@origintrail-official/dkg-storage';
import { DKGPublisher, TripleStoreAsyncPromoteQueue, getPromoteFailureDisposition } from '../src/index.js';
import { resolveKnowledgeAssetWorkspaceHead, storeKnowledgeAssetOperationPublicQuads, storeKnowledgeAssetWorkspaceHead } from '../src/workspace-resolution.js';
import { finalizeRootlessAssertionForTest } from './_helpers/rootless-lifecycle.js';
const CG = 'bound-mutation', NAME = 'asset', AUTHOR = `0x${'11'.repeat(20)}`;
const triples = [{subject:'urn:asset',predicate:'urn:value',object:'"original"'}];
const stores: OxigraphStore[] = [];
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(stores.splice(0).map(store => store.close())); });
async function setup() {
  const store = new OxigraphStore(); stores.push(store);
  const keypair = await generateEd25519Keypair();
  const readOwner = TripleStoreAsyncPromoteQueue.ownershipReader(store, {graphUri:'urn:test:bound-control'});
  const reopen = () => new DKGPublisher({store,promoteOwnershipReader:readOwner,chain:new MockChainAdapter(),eventBus:new TypedEventBus(),keypair});
  const publisher = reopen();
  await publisher.assertionCreate(CG, NAME, AUTHOR);
  await publisher.assertionWrite(CG, NAME, AUTHOR, triples);
  const seal = await finalizeRootlessAssertionForTest({publisher,store,contextGraphId:CG,name:NAME,agentAddress:AUTHOR});
  const queue = new TripleStoreAsyncPromoteQueue(store, { graphUri:'urn:test:bound-control', backoff:()=>0 });
  const binding = await publisher.prepareAssertionPromoteRecovery(CG, NAME, AUTHOR, undefined, true);
  if ('completedResult' in binding) throw new Error('Expected an unshared seal');
  const request = {contextGraphId:CG,assertionName:NAME,agentAddress:AUTHOR,entities:'all' as const,recoveryBinding:binding};
  return {store,publisher,reopen,queue,request,seal};
}
describe('bound ownership extends the publisher lifecycle mutation fence', () => {
  it.each(['acknowledged', 'not-written', 'lost-ack'])('binds the original leased job atomically (%s)', async outcome => {
    const { publisher, queue, request, store } = await setup();
    const jobId = await queue.enqueue({ ...request, recoveryBinding: undefined });
    const original = (await queue.claimNext('worker'))!;
    const replace = store.replaceSubject.bind(store);
    const writer = vi.spyOn(store, 'replaceSubject').mockImplementation(async (...args) => {
      if (outcome === 'not-written') throw new Error('store unavailable');
      await replace(...args);
      if (outcome === 'lost-ack') throw new Error('acknowledgement lost');
    });
    const authority = { assertCurrent: vi.fn(async () => undefined), run: async <T>(fn: () => Promise<T>) => fn() };
    const binding = publisher.admitPreparedAssertionShare(request,
      () => queue.bindRecovery(jobId, original.lease!.claimToken, request.recoveryBinding), authority);
    if (outcome === 'acknowledged') await expect(binding).resolves.toMatchObject({ jobId, request });
    else await expect(binding).rejects.toMatchObject({ name: 'PromoteAdmissionUncertainError', jobId });
    writer.mockRestore();
    const persisted = (await queue.getStatus(jobId))!;
    expect(persisted.lease).toEqual(original.lease);
    expect(persisted.attempt).toEqual(original.attempt);
    expect(persisted.commitMarker).toEqual(original.commitMarker);
    expect(persisted.request.recoveryBinding).toEqual(outcome === 'not-written' ? undefined : request.recoveryBinding);
    expect(authority.assertCurrent).toHaveBeenCalled();
    expect(await queue.list()).toHaveLength(1);
    if (outcome !== 'not-written') {
      expect(classifyQueuedSharePreparation(persisted)).toBe('bound');
      await expect(queue.bindRecovery(jobId, original.lease!.claimToken, request.recoveryBinding)).rejects.toThrow('unstarted');
    }
  });

  it('refuses binding after promotion starts or with another claim token without altering the job', async () => {
    const { queue, request } = await setup();
    const id = await queue.enqueue({ ...request, recoveryBinding: undefined });
    const job = (await queue.claimNext('worker'))!;
    await expect(queue.bindRecovery(id, 'wrong-token', request.recoveryBinding)).rejects.toMatchObject({ name: 'PromoteJobLeaseError' });
    expect(await queue.getStatus(id)).toEqual(job);
    await queue.recordCommitMarker(id, job.lease!.claimToken, 'promoteStarted');
    const started = await queue.getStatus(id);
    await expect(queue.bindRecovery(id, job.lease!.claimToken, request.recoveryBinding)).rejects.toThrow('unstarted');
    expect(await queue.getStatus(id)).toEqual(started);
  });

  it.each(['old-format', 'missing-lane', 'subset', 'blank-lane', 'missing-marker', 'committed-marker'])('does not invent replay authority for %s', async mode => {
    const { queue, request } = await setup();
    await queue.enqueue({ ...request, recoveryBinding: undefined });
    const job = (await queue.claimNext('worker'))!;
    if (mode === 'old-format') job.formatVersion = 3;
    if (mode === 'missing-lane') delete job.request.agentAddress;
    if (mode === 'subset') job.request.entities = ['urn:asset'];
    if (mode === 'blank-lane') job.request.agentAddress = ' ';
    if (mode === 'missing-marker') delete job.commitMarker;
    if (mode === 'committed-marker') job.commitMarker!.swmInserted = true;
    const before = structuredClone(job);
    if (mode === 'old-format' || mode === 'missing-lane') expect(classifyQueuedSharePreparation(job)).toBe('legacy');
    else expect(() => classifyQueuedSharePreparation(job)).toThrow('unstarted');
    expect(() => bindUnstartedPromoteJob(job, request.recoveryBinding, Date.now())).toThrow('unstarted');
    expect(job).toEqual(before);
  });

  it('keeps a failed bound owner in async admission observations until its obligation completes', async () => {
    const { queue, request } = await setup();
    const job = await queue.enqueueAndClaim(request, 'owner');
    await queue.fail(job.jobId, job.lease!.claimToken, {
      message: 'tail incomplete', retryable: false, classification: 'fatal', recordedAt: Date.now(),
    });
    await expect(queue.enqueue({ ...request, recoveryBinding: undefined })).rejects.toMatchObject({
      existingJobId: job.jobId, observedAdmission: true,
    });
    await expect(queue.clearTerminalJob(job.jobId)).resolves.toEqual({ outcome: 'rejected', reason: 'nonterminal' });
  });

  it('checks new-operation capability before admission without imposing it on committed recovery', async () => {
    const { publisher, store, queue, request, seal } = await setup();
    const unavailable = new Error('inventory signer unavailable');
    const preflight = vi.fn(async () => { throw unavailable; });
    await expect(publisher.prepareAssertionPromoteRecovery(CG, NAME, AUTHOR, undefined, true, preflight)).rejects.toBe(unavailable);
    expect(preflight).toHaveBeenCalledTimes(1);
    expect(await queue.list()).toHaveLength(0);
    expect(await store.countQuads(seal.graphUri)).toBe(1);
    expect(await store.countQuads(seal.sharedGraphUri)).toBe(0);
    const job = await queue.enqueueAndClaim(request, 'owner');
    await publisher.assertionPromote(CG, NAME, AUTHOR, { recoveryBinding: request.recoveryBinding });
    // A stored operation does not say who named its access policy. The access of its private part was recorded with it.
    expect(await publisher.prepareAssertionPromoteRecovery(CG, NAME, AUTHOR, undefined, true, preflight))
      .toEqual({ ...request.recoveryBinding, accessPolicyNamed: undefined });
    expect(preflight).toHaveBeenCalledTimes(1);
    expect((await queue.getStatus(job.jobId))?.request.recoveryBinding).toEqual(request.recoveryBinding);
  });

  it.each(['running', 'failed_retrying', 'failed'])('refuses resealing behind an unfinished %s owner after publisher cleanup', async state => {
    const { publisher, store, queue, request, seal } = await setup();
    const job = await queue.enqueueAndClaim(request, 'owner');
    await publisher.assertionPromote(CG, NAME, AUTHOR, { recoveryBinding: request.recoveryBinding });
    if (state !== 'running') await queue.fail(job.jobId, job.lease!.claimToken, {
      classification: state === 'failed' ? 'fatal' : 'transient', retryable: state !== 'failed',
      message: 'inventory handoff incomplete', recordedAt: Date.now(),
    });
    const restore = vi.fn(() => publisher.materializeCanonicalWorkingMemory(CG,
      seal.kaUal, seal.assertionVersion, seal.publicQuads));
    await expect(publisher.prepareAssertionShareSeal(CG, NAME, AUTHOR, undefined, restore))
      .rejects.toMatchObject({ code: 'KA_PROMOTE_RECOVERY_REQUIRED', recoveryJobId: job.jobId });
    expect(restore).not.toHaveBeenCalled();
    expect(await store.countQuads(seal.graphUri)).toBe(0);
    expect(await store.countQuads(seal.sharedGraphUri)).toBe(1);
    expect((await queue.getStatus(job.jobId))?.request.recoveryBinding).toEqual(request.recoveryBinding);
  });

  it('returns the original canonical finalization result when no owner exists', async () => {
    const { publisher, store, seal } = await setup();
    const result = await publisher.prepareAssertionShareSeal(CG, NAME, AUTHOR, undefined,
      () => publisher.materializeCanonicalWorkingMemory(CG, seal.kaUal, seal.assertionVersion, seal.publicQuads));
    expect(result).toBe(seal.graphUri);
    expect(await store.countQuads(seal.graphUri)).toBe(1);
    expect(await store.countQuads(seal.sharedGraphUri)).toBe(0);
  });

  it('persists a real fresh oversized rejection as a retired owner without changing SWM', async () => {
    const {publisher,store,queue}=await setup();const name='too-large';
    await publisher.assertionCreate(CG,name,AUTHOR);
    await publisher.assertionWrite(CG,name,AUTHOR,Array.from({length:80},(_,i)=>({subject:'urn:large',predicate:`urn:p:${i}`,object:JSON.stringify('x'.repeat(55_000))})));
    const seal=await finalizeRootlessAssertionForTest({publisher,store,contextGraphId:CG,name,agentAddress:AUTHOR});
    const binding=await publisher.prepareAssertionPromoteRecovery(CG,name,AUTHOR,{publisherPeerId:'12D3KooWRecovery'},false);
    if('completedResult' in binding)throw new Error('Expected fresh binding');
    const request={contextGraphId:CG,assertionName:name,agentAddress:AUTHOR,entities:'all' as const,recoveryBinding:binding};
    const job=await queue.enqueueAndClaim(request,'inline');await queue.recordCommitMarker(job.jobId,job.lease!.claimToken,'promoteStarted');
    const error=await publisher.assertionPromote(CG,name,AUTHOR,{recoveryBinding:binding}).catch(e=>e);
    const result=getPromoteFailureDisposition(error);
    if(result?.classification!=='cap_exceeded')throw new Error('Expected certified cap rejection');
    expect(await queue.fail(job.jobId,job.lease!.claimToken,{classification:result.classification,retryable:result.retryable,
      diagnosticCode:result.diagnostic.code,noEffectProof:result.noEffectProof,message:error.message,recordedAt:Date.now()})).toMatchObject({retiredNoEffect:true});
    expect(await store.countQuads(seal.sharedGraphUri)).toBe(0);
    await publisher.assertionDiscard(CG,name,AUTHOR);
    await expect(queue.recover(job.jobId)).rejects.toThrow('retired no-effect rejection');
    expect(await queue.clearTerminalJob(job.jobId)).toEqual({outcome:'cleared'});
  });

  it.each(['intent', 'swm', 'intent-and-swm'])('does not certify rejection with %s before the outer commit marker', async persisted => {
    const {publisher,store,queue}=await setup(); const name='partial-too-large';
    await publisher.assertionCreate(CG,name,AUTHOR);
    await publisher.assertionWrite(CG,name,AUTHOR,Array.from({length:80},(_,i)=>({subject:'urn:large',predicate:`urn:p:${i}`,object:JSON.stringify('x'.repeat(55_000))})));
    const seal=await finalizeRootlessAssertionForTest({publisher,store,contextGraphId:CG,name,agentAddress:AUTHOR});
    const binding=await publisher.prepareAssertionPromoteRecovery(CG,name,AUTHOR,{publisherPeerId:'12D3KooWRecovery'},false);
    if('completedResult' in binding)throw new Error('Expected fresh binding');
    const request={contextGraphId:CG,assertionName:name,agentAddress:AUTHOR,entities:'all' as const,recoveryBinding:binding};
    const job=await queue.enqueueAndClaim(request,'inline');
    await queue.recordCommitMarker(job.jobId,job.lease!.claimToken,'promoteStarted');
    // Persist the actual producer's partial-commit records; leave queue.swmInserted false.
    if(persisted.includes('intent'))await store.insert([
      {subject:assertionLifecycleUri(CG,AUTHOR,name),predicate:'http://dkg.io/ontology/shareOperationId',object:JSON.stringify(binding.intent.operationId),graph:contextGraphMetaUri(CG)},
      {subject:assertionLifecycleUri(CG,AUTHOR,name),predicate:'http://dkg.io/ontology/promoteOperationIntent',object:JSON.stringify(JSON.stringify(binding.intent)),graph:contextGraphMetaUri(CG)},
    ]);
    if(persisted.includes('swm'))await store.insert(seal.publicQuads.map(q=>({...q,graph:seal.sharedGraphUri})));
    const error=await publisher.assertionPromote(CG,name,AUTHOR,{recoveryBinding:binding}).catch(e=>e);
    const disposition=getPromoteFailureDisposition(error);
    expect(error).toBeInstanceOf(SwmGossipPayloadTooLargeError);
    const noEffectProof=disposition?.classification==='cap_exceeded'?disposition.noEffectProof:undefined;
    expect(noEffectProof).toBeUndefined();
    expect((await queue.getStatus(job.jobId))?.commitMarker).toMatchObject({promoteStarted:true,swmInserted:false});
    const failed=await queue.fail(job.jobId,job.lease!.claimToken,{classification:'cap_exceeded',
      retryable:false,diagnosticCode:error.code,noEffectProof,
      message:error.message,recordedAt:Date.now()});
    expect(failed).not.toHaveProperty('retiredNoEffect',true);
    expect(await queue.clearTerminalJob(job.jobId)).toMatchObject({outcome:'rejected'});
    await expect(publisher.assertionDiscard(CG,name,AUTHOR)).rejects.toMatchObject({code:'KA_PROMOTE_RECOVERY_REQUIRED',recoveryJobId:job.jobId});
    expect(await store.countQuads(seal.sharedGraphUri)).toBe(persisted.includes('swm')?80:0);
  });

  it('preserves a completed competing operation when a stale binding reaches admission', async()=>{
    const {publisher,queue,request}=await setup();
    const stale=await publisher.prepareAssertionPromoteRecovery(CG,NAME,AUTHOR,undefined,true);
    if('completedResult' in stale)throw new Error('Expected a second prepared binding');
    await publisher.assertionPromote(CG,NAME,AUTHOR,{recoveryBinding:request.recoveryBinding});
    const late={...request,recoveryBinding:stale};
    await expect(publisher.admitPreparedAssertionShare(late,()=>queue.enqueueAndClaim(late,'late')))
      .rejects.toMatchObject({code:'KA_PROMOTE_RECOVERY_BINDING_CONFLICT'});
    expect(await publisher.hasSwmShareComplete(CG,NAME,AUTHOR)).toBe(true);
    expect(await queue.list()).toEqual([]);
  });

  it.each(['corrupt','missing','changed'])('revokes a completed publisher certificate for %s persisted bound authority', async fault=>{
    const {publisher,store,request}=await setup();
    await publisher.assertionPromote(CG,NAME,AUTHOR,{recoveryBinding:request.recoveryBinding});
    expect(await publisher.hasSwmShareComplete(CG,NAME,AUTHOR)).toBe(true);
    const pattern={graph:contextGraphMetaUri(CG),subject:assertionLifecycleUri(CG,AUTHOR,NAME),predicate:'http://dkg.io/ontology/promoteOperationIntent'};
    await store.deleteByPattern(pattern);
    if(fault!=='missing')await store.insert([{...pattern,object:JSON.stringify(fault==='corrupt'?'not-json':JSON.stringify({
      ...request.recoveryBinding.intent,timestampMs:request.recoveryBinding.intent.timestampMs+1}))}]);
    await expect(publisher.assertionPromote(CG,NAME,AUTHOR,{recoveryBinding:request.recoveryBinding})).rejects.toThrow();
    expect(await publisher.hasSwmShareComplete(CG,NAME,AUTHOR)).toBe(false);
  });

  it('does not acquire authority over a different graph when another queue is constructed', async () => {
    const {publisher,request,store}=await setup();
    const unrelated=new TripleStoreAsyncPromoteQueue(store,{graphUri:'urn:unrelated-control'});
    await unrelated.enqueueAndClaim(request,'unrelated');
    await publisher.assertionPromote(CG,NAME,AUTHOR,{recoveryBinding:request.recoveryBinding});
    expect(await publisher.assertionPullFrom(CG,NAME,AUTHOR,'swm')).toMatchObject({seeded:1});
  });
  it.each(['wrong-binding','later-attempt','committed'])('does not retire %s ownership from an invalid no-effect receipt', async kind => {
    const {publisher,queue,request}=await setup();
    let job=await queue.enqueueAndClaim(request,'inline');
    if(kind==='later-attempt'){
      await queue.fail(job.jobId,job.lease!.claimToken,{classification:'transient',retryable:true,message:'read interrupted',recordedAt:Date.now()});
      job=(await queue.claimNext('retry'))!;
    }
    if(kind==='committed')await queue.recordCommitMarker(job.jobId,job.lease!.claimToken,'swmInserted');
    await queue.fail(job.jobId,job.lease!.claimToken,{classification:'cap_exceeded',retryable:false,message:'too large',recordedAt:Date.now(),
      diagnosticCode:'PROMOTE_NO_EFFECT_REJECTION',noEffectProof:{sealDigest:request.recoveryBinding.sealDigest,
        operationId:kind==='wrong-binding'?'different-operation':request.recoveryBinding.intent.operationId}});
    expect(await queue.clearTerminalJob(job.jobId)).toMatchObject({outcome:'rejected'});
    await expect(publisher.assertionDiscard(CG,NAME,AUTHOR)).rejects.toMatchObject({code:'KA_PROMOTE_RECOVERY_REQUIRED',recoveryJobId:job.jobId});
  });

  it('keeps completed content sealed across a fresh publisher and terminal hold, then permits reopening after success', async () => {
    const {publisher,reopen,queue,request,store,seal} = await setup();
    const job = await publisher.admitPreparedAssertionShare(request,()=>queue.enqueueAndClaim(request,'inline'));
    const first = await publisher.assertionPromote(CG,NAME,AUTHOR,{recoveryBinding:request.recoveryBinding});
    expect(first.promotedCount).toBe(1);
    await queue.fail(job.jobId,job.lease!.claimToken,{classification:'fatal',retryable:false,message:'inspection',recordedAt:Date.now()});
    const restarted = reopen();
    await expect(restarted.assertionPullFrom(CG,NAME,AUTHOR,'swm')).rejects.toMatchObject({code:'KA_PROMOTE_RECOVERY_REQUIRED',recoveryJobId:job.jobId});
    await expect(restarted.assertionWrite(CG,NAME,AUTHOR,triples)).rejects.toMatchObject({code:'KA_PROMOTE_RECOVERY_REQUIRED'});
    expect(await store.countQuads(seal.sharedGraphUri)).toBe(1);
    await queue.recover(job.jobId); const claimed = await queue.claimNext('worker');
    const replay = await restarted.assertionPromote(CG,NAME,AUTHOR,{recoveryBinding:request.recoveryBinding});
    expect(replay).toMatchObject({promotedCount:0,shareOperationId:first.shareOperationId});
    await queue.recordCommitMarker(job.jobId,claimed!.lease!.claimToken,'swmInserted');
    await queue.succeed(job.jobId,claimed!.lease!.claimToken,{promotedCount:0,succeededAt:Date.now()});
    expect(await restarted.assertionPullFrom(CG,NAME,AUTHOR,'swm')).toMatchObject({seeded:1});
  });
  it('rejects admission if a completed asset was reopened after binding preparation', async () => {
    const {publisher,queue,request} = await setup();
    await publisher.assertionPromote(CG,NAME,AUTHOR,{recoveryBinding:request.recoveryBinding});
    await publisher.assertionPullFrom(CG,NAME,AUTHOR,'swm');
    await expect(publisher.admitPreparedAssertionShare(request,()=>queue.enqueueAndClaim(request,'inline')))
      .rejects.toMatchObject({code:'KA_PROMOTE_RECOVERY_BINDING_CONFLICT'});
    expect(await queue.list()).toEqual([]);
  });
  it('ignores ownership predicates in untrusted user content but refuses unreadable trusted ownership', async () => {
    const {publisher,queue,request,store} = await setup();
    const quads = [
      {subject:'urn:attacker',predicate:PROMOTE_UNIQUENESS_KEY,object:literal(uniquenessKey(request)),graph:'urn:other-author:working-memory'},
      {subject:'urn:attacker',predicate:PROMOTE_STATE,object:'"queued"',graph:'urn:other-author:working-memory'},
      {subject:'urn:attacker',predicate:PROMOTE_PAYLOAD,object:literal('{}'),graph:'urn:other-author:working-memory'},
    ];
    const attacker = `0x${'22'.repeat(20)}`;
    await publisher.assertionCreate(CG,'attacker',attacker);
    await publisher.assertionWrite(CG,'attacker',attacker,quads.map(q=>({subject:q.subject,predicate:q.predicate,object:q.object})));
    await publisher.assertionPromote(CG,NAME,AUTHOR,{recoveryBinding:request.recoveryBinding});
    expect(await publisher.assertionPullFrom(CG,NAME,AUTHOR,'swm')).toMatchObject({seeded:1});
    await store.insert(quads.map(q=>({...q,graph:'urn:test:bound-control'})));
    await expect(publisher.assertionWrite(CG,NAME,AUTHOR,triples)).rejects.toMatchObject({code:'KA_PROMOTE_RECOVERY_REQUIRED'});
    await expect(queue.enqueue(request)).rejects.toThrow('ownership record is unreadable');
  });
  it('does not block a different storage author lane with a genuine bound owner', async () => {
    const {publisher,queue,request} = await setup();
    await queue.enqueueAndClaim({...request,agentAddress:`0x${'22'.repeat(20)}`},'other-author');
    await publisher.assertionPromote(CG,NAME,AUTHOR,{recoveryBinding:request.recoveryBinding});
    expect(await publisher.assertionPullFrom(CG,NAME,AUTHOR,'swm')).toMatchObject({seeded:1});
  });
  it('does not extend bound ownership rules to an ordinary queued job', async () => {
    const {publisher,queue,request} = await setup();
    await publisher.assertionPromote(CG,NAME,AUTHOR,{recoveryBinding:request.recoveryBinding});
    const {recoveryBinding:_,...ordinary}=request;
    await queue.enqueue(ordinary);
    expect(await publisher.assertionPullFrom(CG,NAME,AUTHOR,'swm')).toMatchObject({seeded:1});
  });
});

describe('a refused draft change names the recovery check that failed (#2902)', () => {
  const DKG = 'http://dkg.io/ontology/';
  const meta = contextGraphMetaUri(CG), swmMeta = contextGraphSharedMemoryMetaUri(CG);
  const lifecycle = assertionLifecycleUri(CG, AUTHOR, NAME), activeSeal = contextGraphAssertionUri(CG, AUTHOR, NAME);
  type Shared = Awaited<ReturnType<typeof setup>> & { head: string; operationId: string; record: string };
  const everything = (store: OxigraphStore) => store.query('SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } } ORDER BY ?g ?s ?p ?o');
  const drop = (store: OxigraphStore, graph: string, subject: string, predicate?: string) =>
    store.deleteByPattern({ graph, subject, ...(predicate ? { predicate } : {}) });
  async function replace(store: OxigraphStore, graph: string, subject: string, predicate: string, object: string) {
    await drop(store, graph, subject, predicate);
    await store.insert([{ graph, subject, predicate, object }]);
  }
  /** A share that completed, whose job no longer owns the asset. */
  async function shared(): Promise<Shared> {
    const fixture = await setup();
    const { shareOperationId } = await fixture.publisher.assertionPromote(CG, NAME, AUTHOR, { recoveryBinding: fixture.request.recoveryBinding });
    return { ...fixture, operationId: shareOperationId!, head: `${fixture.seal.kaUal}#dkg-swm-head`, record: `urn:dkg:share:${CG}:${shareOperationId}` };
  }
  /** A different share, stored the way a completed one is, becomes the asset's current head. */
  async function supersede({ store, seal }: Shared, assertionVersion: string) {
    const other = { store, graphManager: new GraphManager(store), contextGraphId: CG, kaUal: seal.kaUal, assertionVersion, shareOperationId: 'another-share' };
    await storeKnowledgeAssetOperationPublicQuads({ ...other, quads: seal.publicQuads, publisherPeerId: 'test-peer' });
    await storeKnowledgeAssetWorkspaceHead(other);
  }
  /** A sync adds a newer record of the same share under another id. The head then names both and selects the newer one. */
  async function addEqualShare({ store, seal, head, operationId }: Shared) {
    const asset = { store, graphManager: new GraphManager(store), contextGraphId: CG, kaUal: seal.kaUal };
    const { publisherPeerId, accessPolicy, allowedPeers } = (await resolveKnowledgeAssetWorkspaceHead(asset))!;
    await storeKnowledgeAssetOperationPublicQuads({ ...asset, assertionVersion: '1', shareOperationId: 'equal-share', quads: seal.publicQuads,
      publisherPeerId, accessPolicy, allowedPeers, timestamp: new Date(Date.now() + 60_000) });
    await store.insert([{ graph: swmMeta, subject: head, predicate: `${DKG}shareOperationId`, object: '"equal-share"' }]);
    expect((await resolveKnowledgeAssetWorkspaceHead(asset))!.operationAliases.map(alias => alias.shareOperationId)).toEqual(['equal-share', operationId]);
  }
  const integer = (value: number) => `"${value}"^^<http://www.w3.org/2001/XMLSchema#integer>`;
  const consumePointer = async ({ store }: Shared) => {
    await drop(store, meta, lifecycle, `${DKG}shareOperationId`);
    await drop(store, meta, lifecycle, `${DKG}promoteOperationIntent`);
  };

  it.each<[string, string, (f: Shared) => Promise<unknown>]>([
    ['the lifecycle does not say SWM', 'share-not-recorded', f => replace(f.store, meta, lifecycle, `${DKG}memoryLayer`, '"WM"')],
    ['an intent has lost its operation id', 'share-operation-id-invalid', f => drop(f.store, meta, lifecycle, `${DKG}shareOperationId`)],
    ['two operation ids are recorded', 'share-operation-id-invalid', f => f.store.insert([
      { graph: meta, subject: lifecycle, predicate: `${DKG}shareOperationId`, object: '"another-share"' }])],
    ['the active seal is gone', 'active-seal-unavailable', async f => {
      for (const predicate of Object.values(ASSERTION_SEAL_PREDICATES)) await drop(f.store, meta, activeSeal, predicate);
    }],
    ['the active seal lost only its root', 'active-seal-unavailable', f => drop(f.store, meta, activeSeal, ASSERTION_SEAL_PREDICATES.ASSERTION_MERKLE_ROOT)],
    ['the active seal has the legacy scope', 'active-seal-legacy', async f => {
      await drop(f.store, meta, activeSeal, ASSERTION_SEAL_PREDICATES.CONTENT_SCOPE_VERSION);
      await f.store.insert([{ graph: meta, subject: activeSeal, predicate: ASSERTION_SEAL_PREDICATES.ASSERTION_ROOT_ENTITY, object: 'urn:asset' }]);
    }],
    ['the completion marker is missing', 'completion-marker-missing', f => f.publisher.clearSwmShareComplete(CG, NAME, AUTHOR)],
    ['the SWM head is missing', 'swm-head-missing', f => drop(f.store, swmMeta, f.head)],
    ['the operation id was consumed and the SWM head is missing', 'swm-head-missing', async f => {
      await consumePointer(f);
      await drop(f.store, swmMeta, f.head);
    }],
    ['another share of the same version is the SWM head', 'swm-head-mismatch', f => supersede(f, '1')],
    ['a share of a newer version is the SWM head', 'swm-head-mismatch', f => supersede(f, '2')],
    ['the SWM head lost its operation id', 'share-tail-corrupt', f => drop(f.store, swmMeta, f.head, `${DKG}shareOperationId`)],
    ['the SWM head has an empty operation id', 'share-tail-corrupt', f => replace(f.store, swmMeta, f.head, `${DKG}shareOperationId`, '""')],
    ['the SWM head names a share that has no record', 'share-tail-corrupt', f => replace(f.store, swmMeta, f.head, `${DKG}shareOperationId`, '"another-share"')],
    ['the SWM head version contradicts its graph', 'share-tail-corrupt', f => replace(f.store, swmMeta, f.head, `${DKG}assertionVersion`, integer(2))],
    ['the operation record lost its digest', 'share-tail-corrupt', f => drop(f.store, swmMeta, f.record, `${DKG}publicQuadsDigest`)],
    ['the operation record is gone', 'share-tail-corrupt', f => drop(f.store, swmMeta, f.record)],
    ['an intact record and SWM head are not of the sealed version', 'share-tail-mismatch',
      f => replace(f.store, meta, activeSeal, ASSERTION_SEAL_PREDICATES.ASSERTION_VERSION, integer(2))],
    ['the recorded share is not the selected one of an SWM head that is not of the sealed version', 'share-tail-mismatch', async f => {
      await addEqualShare(f);
      await replace(f.store, meta, activeSeal, ASSERTION_SEAL_PREDICATES.ASSERTION_VERSION, integer(2));
    }],
  ])('when %s: %s', async (_case, recoveryReason, damage) => {
    const f = await shared();
    await damage(f);
    const before = await everything(f.store);
    for (const change of [
      () => f.publisher.assertionDiscard(CG, NAME, AUTHOR),
      () => f.publisher.assertionPullFrom(CG, NAME, AUTHOR, 'swm'),
    ]) {
      const error = await change().catch(e => e);
      expect(error).toMatchObject({ code: 'KA_PROMOTE_RECOVERY_REQUIRED', recoveryReason });
      expect(error.message).toBe(`Assertion "${NAME}" has an unfinished promote; retry assertionPromote before mutating its draft`
        + ` (recovery reason: ${recoveryReason})`);
    }
    expect(await everything(f.store)).toEqual(before);
  });

  it('still refuses with the recovery code when the store cannot be read for the reason', async () => {
    const f = await shared();
    await drop(f.store, swmMeta, f.head);
    const query = f.store.query.bind(f.store);
    let failed = 0;
    vi.spyOn(f.store, 'query').mockImplementation(async (sparql, options) => {
      if (options?.source === 'publisher.promoteRecoveryReason') { failed += 1; throw new Error('store unavailable'); }
      return query(sparql, options);
    });
    await expect(f.publisher.assertionDiscard(CG, NAME, AUTHOR))
      .rejects.toMatchObject({ code: 'KA_PROMOTE_RECOVERY_REQUIRED', recoveryReason: 'share-tail-mismatch' });
    expect(failed).toBe(1);
  });

  it.each(['recorded', 'consumed'])('permits the next change of a complete share without reading for a reason (operation id %s)', async pointer => {
    const f = await shared();
    if (pointer === 'consumed') await consumePointer(f);
    const query = vi.spyOn(f.store, 'query');
    await expect(f.publisher.assertionPullFrom(CG, NAME, AUTHOR, 'swm')).resolves.toMatchObject({ seeded: 1 });
    expect(query.mock.calls.filter(([, options]) => options?.source === 'publisher.promoteRecoveryReason')).toEqual([]);
  });

  it('names a share job that still owns the asset, or cannot be read', async () => {
    const { publisher, queue, request, store } = await setup();
    const job = await queue.enqueueAndClaim(request, 'owner');
    await publisher.assertionPromote(CG, NAME, AUTHOR, { recoveryBinding: request.recoveryBinding });
    await expect(publisher.assertionDiscard(CG, NAME, AUTHOR)).rejects.toMatchObject({
      code: 'KA_PROMOTE_RECOVERY_REQUIRED', recoveryReason: 'share-job-unfinished', recoveryJobId: job.jobId });
    await store.insert([
      { subject: 'urn:damaged', predicate: PROMOTE_UNIQUENESS_KEY, object: literal(uniquenessKey(request)), graph: 'urn:test:bound-control' },
      { subject: 'urn:damaged', predicate: PROMOTE_STATE, object: '"queued"', graph: 'urn:test:bound-control' },
      { subject: 'urn:damaged', predicate: PROMOTE_PAYLOAD, object: literal('{}'), graph: 'urn:test:bound-control' },
    ]);
    await expect(publisher.assertionDiscard(CG, NAME, AUTHOR)).rejects.toMatchObject({
      code: 'KA_PROMOTE_RECOVERY_REQUIRED', recoveryReason: 'share-job-unreadable' });
  });

  it('names an admitted share that lost its immutable intent', async () => {
    const { publisher, queue, request, store } = await setup();
    const job = await queue.enqueueAndClaim(request, 'owner');
    await publisher.assertionPromote(CG, NAME, AUTHOR, { recoveryBinding: request.recoveryBinding });
    await drop(store, meta, lifecycle, `${DKG}promoteOperationIntent`);
    await expect(publisher.prepareAssertionPromoteRecovery(CG, NAME, AUTHOR, undefined, true)).rejects.toMatchObject({
      code: 'KA_PROMOTE_RECOVERY_REQUIRED', recoveryReason: 'share-intent-missing', recoveryJobId: job.jobId });
  });
});
