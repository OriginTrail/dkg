import { describe, expect, it } from 'vitest';
import { TripleStoreAsyncPromoteQueue } from '@origintrail-official/dkg-publisher';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ethers } from 'ethers';
import type { DKGAgent } from '@origintrail-official/dkg-agent';
import { generateEd25519Keypair, GRAPH_KA_CONTENT_SCOPE_VERSION, PUBLISH_AUTHOR_NOT_CUSTODIAL_CODE, formatPublishAuthorNotCustodialMessage } from '@origintrail-official/dkg-core';
import { RpcEndpointsExhaustedError } from '@origintrail-official/dkg-chain';
import { createTripleStore } from '@origintrail-official/dkg-storage';
import { daemonState } from '../src/daemon/state.js';
import { addPublisherWallet } from '../src/publisher-wallets.js';
import { createPublisherRuntimeFromAgent } from '../src/publisher-runner.js';
import { createKnowledgeAssetVmPublishHandler } from '../src/daemon/lifecycle.js';
import { classifyPromoteError } from '../src/daemon/worker/async-promote-worker.js';
import { attachCommittedShare, inventoryHandoffPendingFailure } from '../../agent/dist/internal/promote/inventory-recovery-failure.js';
import { createKnowledgeAssetRouteHarness, CG_ID, ASSERTION_NAME, ROOTLESS_AUTHOR, seedRootlessPublicSnapshot, AMBIGUOUS_AUTHORS, throwAmbiguousAuthor } from './_helpers/knowledge-asset-route.js';

const SELECTED_AUTHOR = '0x00000000000000000000000000000000000000b2';
/** What `update()` raises before it sends anything when the chain names another owner. */
const notCurrentOwner = () => Object.assign(
  new Error(`precomputedUpdateAttestation author ${SELECTED_AUTHOR} is not the current owner 0x00000000000000000000000000000000000000d4 of Knowledge Asset 7.`),
  { code: 'KA_UPDATE_AUTHOR_NOT_OWNER' });
/** And when no endpoint answers that question. */
const ownerNotRead = () => new RpcEndpointsExhaustedError(
  'DKGKnowledgeAssets.ownerOf failed on all configured RPC endpoints: 429 Too Many Requests', { rpcUrls: [] });

describe('knowledge asset author-errors', () => {
  const harness = createKnowledgeAssetRouteHarness();
  const { startWith, post, postRoot } = harness;

  it.each(['standalone', 'one-shot', 'one-shot-with-vm'])('answers a committed share with a pending catalog handoff during an authoring-lane transition (%s)', async mode => {
    let vmCalls = 0;
    const pendingHandoff = () => attachCommittedShare(
      inventoryHandoffPendingFailure('inactive-lane', 'Durable share inventory remains pending: inactive-lane'),
      { promotedCount: 1, sealed: true, publishReady: true, shareOperationId: 'committed-operation' });
    await startWith({
      create: async () => 'did:dkg:assertion:transition', write: async () => {},
      finalize: async () => ({ merkleRoot: new Uint8Array(32), authorAddress: ROOTLESS_AUTHOR }),
      promote: async () => { throw pendingHandoff(); },
    }, { publishFromFinalizedAssertion: async () => {
      vmCalls++;
      return { status: 'confirmed', onChainResult: { status: 'confirmed' } };
    } });
    const response = mode === 'standalone'
      ? await fetch(`${harness.baseUrl}/api/knowledge-assets/${ASSERTION_NAME}/swm/share`, { method: 'POST',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ contextGraphId: CG_ID }) })
      : await fetch(`${harness.baseUrl}/api/knowledge-assets`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ contextGraphId: CG_ID, name: ASSERTION_NAME, finalize: true, alsoShareSwm: true,
          ...(mode === 'one-shot-with-vm' ? { alsoPublishVm: true } : {}),
          quads: [{ subject: 'urn:s', predicate: 'urn:p', object: '"v"' }] }) });
    const body = await response.json();
    expect(response.status).toBe(mode === 'standalone' ? 200 : 201);
    expect(response.headers.get('retry-after')).toBeNull();
    expect(body).toMatchObject({ swmShared: true, promotedCount: 1, sealed: true, publishReady: true,
      shareOperationId: 'committed-operation', catalogHandoff: { state: 'pending', reason: 'inactive-lane', recoveryJobId: expect.any(String) } });
    const jobId = body.catalogHandoff.recoveryJobId;
    expect(body.catalogHandoff.recoveryStatusUrl).toBe(`/api/knowledge-assets/swm/share-jobs/${jobId}`);
    if (mode !== 'standalone') expect(body.status).toBe(mode === 'one-shot' ? 'swm-shared' : 'vm-confirmed');
    expect(vmCalls).toBe(mode === 'one-shot-with-vm' ? 1 : 0);
    for (const field of ['partial', 'phase', 'failedPhase', 'retryAction', 'recoveryState', 'code', 'error', 'errors']) {
      expect(body).not.toHaveProperty(field);
    }
    expect(classifyPromoteError(pendingHandoff(), { boundRecovery: true })).toMatchObject({ classification: 'transient',
      retryable: true, diagnostic: { code: 'PROMOTE_RETRYABLE_FAILURE' } });
    const queue = new TripleStoreAsyncPromoteQueue(harness.shareStore!);
    expect(await queue.getStatus(jobId)).toMatchObject({ state: 'failed_retrying',
      attempt: { lastError: { diagnosticCode: 'PROMOTE_RETRYABLE_FAILURE', retryable: true } } });
    expect(await queue.clearTerminalJob(jobId)).toEqual({ outcome: 'rejected', reason: 'nonterminal' });
    const repeat = await post('swm/share', { contextGraphId: CG_ID });
    expect(repeat.status).toBe(503);
    expect(repeat.body).toMatchObject({ code: 'SHARE_OWNER_CONFLICT', recoveryState: 'pending', recoveryJobId: jobId });
    expect(repeat.body).not.toHaveProperty('catalogHandoff');
  });

  it('one-shot create: names a publish that Shared Memory still held back as retryable', async () => {
    const code = 'RFC64_LEGACY_SWM_BOUNDARY_RETIREMENT_IN_PROGRESS';
    await startWith({
      create: async () => 'did:dkg:assertion:held-back', write: async () => {},
      finalize: async () => ({ merkleRoot: new Uint8Array(32), authorAddress: ROOTLESS_AUTHOR }),
      promote: async () => ({ promotedCount: 1, sealed: true, publishReady: true, shareOperationId: 'shared' }),
    }, { publishFromFinalizedAssertion: async () => {
      throw Object.assign(new Error('retirement is in progress'), { code });
    } });
    const response = await fetch(`${harness.baseUrl}/api/knowledge-assets`, { method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contextGraphId: CG_ID, name: ASSERTION_NAME, finalize: true, alsoShareSwm: true,
        alsoPublishVm: true, quads: [{ subject: 'urn:s', predicate: 'urn:p', object: '"v"' }] }) });
    expect(response.status).toBe(207);
    expect((await response.json()).errors).toEqual([{ phase: 'vm-publish', code, retryable: true,
      error: expect.stringContaining('Send the same publish again') }]);
  });

  it('wm/finalize: uses the token-canonical storage lane and author when body author differs only by case', async () => {
    const token = 'agent-token-finalize-case';
    const tokenAgentAddress = `0x${'cd'.repeat(20)}`;
    const mixedCaseAuthor = `0x${'CD'.repeat(20)}`;
    const finalizeCalls: Array<{ contextGraphId: unknown; name: unknown; opts: any }> = [];

    await startWith(
      {
        finalize: async (contextGraphId: unknown, name: unknown, opts: any) => {
          finalizeCalls.push({ contextGraphId, name, opts });
          return {
            assertionUri: 'did:dkg:assertion:case-finalize',
            merkleRoot: new Uint8Array(32),
            authorAddress: tokenAgentAddress,
            schemeVersion: 1,
            chainId: 1n,
            kav10Address: `0x${'ef'.repeat(20)}`,
            eip712Digest: `0x${'12'.repeat(32)}`,
          };
        },
      },
      {
        resolveAgentByToken: (t?: string) => (t === token ? tokenAgentAddress : undefined),
      },
      { requestToken: token, requestAgentAddress: tokenAgentAddress },
    );

    const res = await post('wm/finalize', {
      contextGraphId: CG_ID,
      authorAgentAddress: mixedCaseAuthor,
    });

    expect(res.status).toBe(200);
    expect(finalizeCalls).toHaveLength(1);
    expect(finalizeCalls[0]?.opts?.agentAddress).toBe(tokenAgentAddress);
    expect(finalizeCalls[0]?.opts?.authorAgentAddress).toBe(tokenAgentAddress);
  });

  it('wm/finalize: node/admin author signer does not change the storage lane', async () => {
    const authorAgentAddress = `0x${'ab'.repeat(20)}`;
    const finalizeCalls: Array<{ contextGraphId: unknown; name: unknown; opts: any }> = [];

    await startWith({
      finalize: async (contextGraphId: unknown, name: unknown, opts: any) => {
        finalizeCalls.push({ contextGraphId, name, opts });
        return {
          assertionUri: 'did:dkg:assertion:admin-author-finalize',
          merkleRoot: new Uint8Array(32),
          authorAddress: authorAgentAddress,
          schemeVersion: 1,
          chainId: 1n,
          kav10Address: `0x${'ef'.repeat(20)}`,
          eip712Digest: `0x${'12'.repeat(32)}`,
        };
      },
    });

    const res = await post('wm/finalize', {
      contextGraphId: CG_ID,
      authorAgentAddress,
    });

    expect(res.status).toBe(200);
    expect(finalizeCalls).toHaveLength(1);
    expect(finalizeCalls[0]?.opts?.agentAddress).toBeUndefined();
    expect(finalizeCalls[0]?.opts?.authorAgentAddress).toBe(authorAgentAddress);
  });

  it('wm/finalize: node/admin pre-signed author does not change the storage lane', async () => {
    const preSignedAuthor = `0x${'ab'.repeat(20)}`;
    const finalizeCalls: Array<{ contextGraphId: unknown; name: unknown; opts: any }> = [];

    await startWith({
      finalize: async (contextGraphId: unknown, name: unknown, opts: any) => {
        finalizeCalls.push({ contextGraphId, name, opts });
        return {
          assertionUri: 'did:dkg:assertion:presigned-finalize',
          merkleRoot: new Uint8Array(32),
          authorAddress: preSignedAuthor,
          schemeVersion: 1,
          chainId: 1n,
          kav10Address: `0x${'ef'.repeat(20)}`,
          eip712Digest: `0x${'12'.repeat(32)}`,
        };
      },
    });

    const res = await post('wm/finalize', {
      contextGraphId: CG_ID,
      preSignedAuthorAttestation: {
        address: preSignedAuthor,
        reservedKaId: '1',
        signature: {
          r: `0x${'01'.repeat(32)}`,
          vs: `0x${'02'.repeat(32)}`,
        },
      },
    });

    expect(res.status).toBe(200);
    expect(finalizeCalls).toHaveLength(1);
    expect(finalizeCalls[0]?.opts?.agentAddress).toBeUndefined();
    expect(finalizeCalls[0]?.opts?.preSignedAuthorAttestation?.address).toBe(preSignedAuthor);
  });

  it('atomic create uses a node/admin pre-signed author and exact reserved slot as the fresh storage lane', async () => {
    const preSignedAuthor = `0x${'ab'.repeat(20)}`;
    const reservedKaId = (BigInt(preSignedAuthor) << 96n) | 27n;
    const createCalls: any[] = [];
    const writeCalls: any[] = [];
    const finalizeCalls: any[] = [];

    await startWith({
      history: async () => null,
      create: async (...args: any[]) => {
        createCalls.push(args);
        return 'did:dkg:assertion:presigned-atomic';
      },
      write: async (...args: any[]) => { writeCalls.push(args); },
      finalize: async (...args: any[]) => {
        finalizeCalls.push(args);
        return {
          assertionUri: 'did:dkg:assertion:presigned-atomic',
          merkleRoot: new Uint8Array(32),
          authorAddress: preSignedAuthor,
          schemeVersion: 1,
          chainId: 1n,
          kav10Address: `0x${'ef'.repeat(20)}`,
          eip712Digest: `0x${'12'.repeat(32)}`,
        };
      },
    });

    const res = await postRoot({
      contextGraphId: CG_ID,
      name: 'presigned-atomic',
      quads: [{ subject: 'urn:s', predicate: 'urn:p', object: '"o"', graph: '' }],
      finalize: true,
      preSignedAuthorAttestation: {
        address: preSignedAuthor,
        reservedKaId: reservedKaId.toString(),
        signature: {
          r: `0x${'01'.repeat(32)}`,
          vs: `0x${'02'.repeat(32)}`,
        },
      },
    });

    expect(res.status).toBe(201);
    expect(createCalls[0]?.[2]).toMatchObject({
      agentAddress: preSignedAuthor,
      reservedKaId,
    });
    expect(writeCalls[0]?.[3]).toMatchObject({ agentAddress: preSignedAuthor });
    expect(finalizeCalls[0]?.[2]).toMatchObject({
      agentAddress: preSignedAuthor,
      preSignedAuthorAttestation: {
        address: preSignedAuthor,
        reservedKaId,
      },
    });
  });

  it('swm/share selects a resident pre-signed author lane without changing authorship', async () => {
    const selected = `0x${'7b'.repeat(20)}`;
    const stored = ethers.getAddress(selected);
    const calls: any[] = [];
    await startWith({
      history: async () => ({ agentAddress: stored }),
      promote: async (...args: any[]) => {
        calls.push(args);
        return { promotedCount: 1, sealed: true, publishReady: true };
      },
    });

    const res = await post('swm/share', {
      contextGraphId: CG_ID,
      selectedAuthorAgentAddress: selected,
    });

    expect(res.status).toBe(200);
    expect(calls[0]?.[2]).toMatchObject({
      agentAddress: stored,
      authorAgentAddress: stored,
    });
  });

  it('swm/share-async keeps the selected resident author lane in the queued job', async () => {
    const selected = `0x${'7c'.repeat(20)}`;
    const stored = ethers.getAddress(selected);
    const calls: any[] = [];
    daemonState.promoteWorkerAvailable = true;
    await startWith({
      history: async () => ({ agentAddress: stored }),
      promoteAsync: async (...args: any[]) => {
        calls.push(args);
        return { jobId: 'selected-author-share' };
      },
    });

    const res = await post('swm/share-async', {
      contextGraphId: CG_ID,
      selectedAuthorAgentAddress: selected,
    });

    expect(res.status).toBe(200);
    expect(calls[0]?.[2]).toMatchObject({
      agentAddress: stored,
      authorAgentAddress: stored,
    });
  });

  it.each(['swm/share', 'swm/share-async'])('%s rejects another author lane for an agent-scoped caller', async (verb) => {
    const caller = `0x${'7d'.repeat(20)}`;
    const token = 'scoped-share-token';
    let calls = 0;
    daemonState.promoteWorkerAvailable = true;
    await startWith({
      promote: async () => { calls++; return { promotedCount: 1 }; },
      promoteAsync: async () => { calls++; return { jobId: 'unexpected' }; },
    }, {
      resolveAgentByToken: (candidate?: string) => candidate === token ? caller : undefined,
    }, { requestToken: token, requestAgentAddress: caller });
    const res = await post(verb, {
      contextGraphId: CG_ID,
      selectedAuthorAgentAddress: `0x${'7e'.repeat(20)}`,
    });
    expect(res.status).toBe(403);
    expect(calls).toBe(0);
  });

  it('vm/publish-async: AMBIGUOUS_ASSERTION_AUTHOR → 409 { code, candidates }', async () => {
    await startWith({}, {
      resolveFinalizedAssertionVmPublishIntent: async () => throwAmbiguousAuthor(),
    });
    const res = await post('vm/publish-async', { contextGraphId: CG_ID });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('AMBIGUOUS_ASSERTION_AUTHOR');
    expect(res.body.candidates).toEqual(AMBIGUOUS_AUTHORS);
  });

  it('vm/publish: AMBIGUOUS_ASSERTION_AUTHOR → 409 { code, candidates }', async () => {
    await startWith({}, {
      publishFromFinalizedAssertion: async () => throwAmbiguousAuthor(),
    });
    const res = await post('vm/publish', { contextGraphId: CG_ID });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('AMBIGUOUS_ASSERTION_AUTHOR');
    expect(res.body.candidates).toEqual(AMBIGUOUS_AUTHORS);
  });

  it('vm/publish: a former owner of the asset gets a 403 with the code', async () => {
    await startWith({}, { publishFromFinalizedAssertion: async () => { throw notCurrentOwner(); } });
    const res = await post('vm/publish', { contextGraphId: CG_ID });
    expect({ status: res.status, body: res.body })
      .toEqual({ status: 403, body: { code: 'KA_UPDATE_AUTHOR_NOT_OWNER', error: notCurrentOwner().message } });
  });

  it('create and publish in one call: a former owner of the asset gets the code with the message', async () => {
    await startWith({
      history: async () => null, create: async () => 'urn:assertion', write: async () => {},
      finalize: async () => ({ merkleRoot: new Uint8Array(32), authorAddress: SELECTED_AUTHOR }),
      promote: async () => ({ promotedCount: 1, sealed: true, publishReady: true, shareOperationId: 'share-1' }),
    }, { publishFromFinalizedAssertion: async () => { throw notCurrentOwner(); } });
    const res = await postRoot({
      contextGraphId: CG_ID, name: ASSERTION_NAME, alsoShareSwm: true, alsoPublishVm: true,
      quads: [{ subject: 'urn:s', predicate: 'urn:p', object: '"o"', graph: '' }],
    });
    expect({ status: res.status, errors: res.body.errors }).toEqual({ status: 207,
      errors: [{ phase: 'vm-publish', code: 'KA_UPDATE_AUTHOR_NOT_OWNER', error: notCurrentOwner().message }] });
  });

  it.each([
    ['the owner publishes', async () => ({ status: 'confirmed', onChainResult: { txHash: '0xtx' } }), { status: 200, code: undefined }],
    ['the chain does not say who the owner is', async () => { throw ownerNotRead(); }, { status: 503, code: 'RPC_ENDPOINTS_EXHAUSTED' }],
  ])('vm/publish: no refusal when %s', async (_when, publishFromFinalizedAssertion, expected) => {
    await startWith({}, { publishFromFinalizedAssertion });
    const res = await post('vm/publish', { contextGraphId: CG_ID });
    expect({ status: res.status, code: res.body.code }).toEqual(expected);
  });

  // GH#1786 — the PRODUCTION handler boundary for the post-202 contract. The
  // publisher-level test in async-lift-broadcast-durability.test.ts injects its own
  // `execute` stub, so a regression inside `createKnowledgeAssetVmPublishHandler`
  // (dropping or re-wrapping the structured code on the rethrow path) would leave that
  // test green while the real worker mis-classified the failure as retryable. This drives
  // the REAL handler: only `publishQueuedKnowledgeAssetVmPublish` is faked.
  it.each([
    // Exactly what the agent raises when the claiming wallet is neither custodial for
    // the selected author nor the publisher EOA — coded, message from the shared core
    // formatter plus this surface's remediation.
    ['a non-custodial author', () => Object.assign(
      new Error(
        `${formatPublishAuthorNotCustodialMessage(SELECTED_AUTHOR)} Use the /api/update `
          + `route with a pre-signed UpdateAuthorAttestation instead.`,
      ),
      { code: PUBLISH_AUTHOR_NOT_CUSTODIAL_CODE },
    )],
    ['a former owner of the asset', () => notCurrentOwner()],
  ])('queued vm/publish-async records %s as terminal authority_forbidden, never retried', async (_who, refusal) => {
    const dataDir = await mkdtemp(join(tmpdir(), 'dkg-ka-vm-not-custodial-'));
    const wallet = ethers.Wallet.createRandom();
    const store = await createTripleStore({ backend: 'oxigraph' });
    const keypair = await generateEd25519Keypair();
    await addPublisherWallet(dataDir, wallet.privateKey);

    const rootless = await seedRootlessPublicSnapshot(store, {
      shareOperationId: 'share-not-custodial-rootless',
      subject: 'urn:test:not-custodial-subject',
      object: '"Not Custodial Rootless"',
    });

    const intent = {
      contextGraphId: CG_ID,
      name: ASSERTION_NAME,
      // The SELECTED foreign author (GH#1786); the curator enqueued it.
      agentAddress: SELECTED_AUTHOR,
      callerAgentAddress: '0x00000000000000000000000000000000000000c3',
      shareOperationId: rootless.shareOperationId,
      roots: [],
      contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION,
      kaUal: rootless.kaUal,
      assertionVersion: '1',
      publicTripleCount: rootless.publicTripleCount,
      privateTripleCount: 0,
      seal: {
        merkleRoot: `0x${'12'.repeat(32)}` as `0x${string}`,
        authorAddress: ROOTLESS_AUTHOR as `0x${string}`,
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
      intentKey: `sha256:${'ab'.repeat(32)}`,
      kaNumber: rootless.kaNumber,
      reservedUal: rootless.kaUal,
    };

    let publishAttempts = 0;
    let registerAttempts = 0;
    const fakeAgent = {
      getDefaultAgentAddress: () => '0x00000000000000000000000000000000000000a1',
      async ensureRegisteredForPublish() {
        registerAttempts += 1;
      },
      async publishQueuedKnowledgeAssetVmPublish() {
        publishAttempts += 1;
        throw refusal();
      },
    };

    const runtime = await createPublisherRuntimeFromAgent({
      dataDir,
      store,
      keypair,
      chainBase: undefined,
      runnerOptions: { pollIntervalMs: 10, errorBackoffMs: 10 },
      knowledgeAssetVmPublishHandler: {
        execute: createKnowledgeAssetVmPublishHandler(fakeAgent as unknown as DKGAgent).execute,
      },
    });

    try {
      const jobId = await runtime.publisher.enqueueKnowledgeAssetVmPublish(intent);
      const processed = await runtime.publisher.processNext(wallet.address);

      expect(processed?.jobId).toBe(jobId);
      expect(processed?.status).toBe('failed');
      // Authority, not transport — and explicitly NOT the retryable default.
      expect(processed?.failure?.code).toBe('authority_forbidden');
      expect(processed?.failure?.code).not.toBe('rpc_unavailable');
      expect(processed?.failure?.retryable).toBe(false);
      expect(processed?.failure?.resolution).toBe('fail_job');
      // No transaction was ever sent — the refusal happens while building the attestation,
      // before the pre-send write-ahead. State and phase must both say validation, and the
      // record must carry no broadcast/tx metadata claiming otherwise.
      expect(processed?.failure?.failedFromState).toBe('validated');
      expect(processed?.failure?.phase).toBe('validation');
      expect(processed?.broadcast).toBeUndefined();
      expect(processed?.inclusion).toBeUndefined();

      // The real handler rethrew VERBATIM instead of treating this as the
      // CG-not-registered case: one publish attempt, no auto-registration.
      expect(publishAttempts).toBe(1);
      expect(registerAttempts).toBe(0);

      // Stored-job readback — what an operator polling the job actually sees.
      const persisted = await runtime.publisher.getStatus(jobId);
      expect(persisted?.status).toBe('failed');
      expect(persisted?.failure?.code).toBe('authority_forbidden');
      expect(persisted?.failure?.retryable).toBe(false);
      expect(persisted?.failure?.resolution).toBe('fail_job');
      expect(persisted?.failure?.failedFromState).toBe('validated');
      expect(persisted?.failure?.phase).toBe('validation');
      expect(persisted?.broadcast).toBeUndefined();
      expect(persisted?.inclusion).toBeUndefined();

      // Never retried: nothing to recover, and the job stays terminal.
      expect(await runtime.publisher.recover()).toBe(0);
      expect((await runtime.publisher.getStatus(jobId))?.status).toBe('failed');
      expect(publishAttempts).toBe(1);
    } finally {
      await runtime.stop();
      await store.close();
    }
  });
});
