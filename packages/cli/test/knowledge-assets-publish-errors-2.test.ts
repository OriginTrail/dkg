import { describe, expect, it } from 'vitest';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ethers } from 'ethers';
import type { DKGAgent } from '@origintrail-official/dkg-agent';
import { generateEd25519Keypair, GRAPH_KA_CONTENT_SCOPE_VERSION } from '@origintrail-official/dkg-core';
import { createTripleStore } from '@origintrail-official/dkg-storage';
import { addPublisherWallet } from '../src/publisher-wallets.js';
import { createPublisherRuntimeFromAgent } from '../src/publisher-runner.js';
import { createKnowledgeAssetVmPublishHandler } from '../src/daemon/lifecycle.js';
import { createKnowledgeAssetRouteHarness, CG_ID, ASSERTION_NAME, ROOTLESS_AUTHOR, seedRootlessPublicSnapshot } from './_helpers/knowledge-asset-route.js';

describe('knowledge asset publish-errors', () => {
  const harness = createKnowledgeAssetRouteHarness();
  const { startWith, post } = harness;

  it('vm/publish-async binds the queued intent to the bearer-token agent namespace', async () => {
    const token = 'alice-token';
    const tokenAgentAddress = '0x00000000000000000000000000000000000000a2';
    const seenResolveOptions: any[] = [];
    const enqueuedIntents: any[] = [];

    await startWith({}, {
      resolveAgentByToken: (t?: string) => (t === token ? tokenAgentAddress : undefined),
      resolveFinalizedAssertionVmPublishIntent: async (_contextGraphId: string, _name: string, opts: any) => {
        seenResolveOptions.push(opts);
        return {
          contextGraphId: CG_ID,
          name: ASSERTION_NAME,
          // GH#1778 — the route forwards the token as a CALLER hint; the author
          // is resolved from that (here the caller IS the author).
          agentAddress: opts.callerAgentAddress,
          shareOperationId: 'share-token-agent',
          roots: ['urn:test:token-agent-root'],
          seal: {
            merkleRoot: `0x${'12'.repeat(32)}`,
            authorAddress: tokenAgentAddress,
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
          intentKey: `sha256:${'ca'.repeat(32)}`,
        };
      },
      preflightKnowledgeAssetVmPublishSnapshot: async (intent: unknown) => {
        expect(intent).toMatchObject({ agentAddress: tokenAgentAddress });
      },
    }, { requestToken: token, requestAgentAddress: tokenAgentAddress }, {
      enqueueKnowledgeAssetVmPublish: async (intent: unknown) => {
        enqueuedIntents.push(intent);
        return 'job-token-agent';
      },
    });

    const res = await post('vm/publish-async', { contextGraphId: CG_ID });

    expect(res.status).toBe(202);
    expect(res.body.jobId).toBe('job-token-agent');
    expect(seenResolveOptions).toHaveLength(1);
    expect(seenResolveOptions[0]).toMatchObject({ callerAgentAddress: tokenAgentAddress });
    expect(enqueuedIntents[0]).toMatchObject({ agentAddress: tokenAgentAddress });
  });

  it('vm/publish-async stamps the AUTHENTICATED enqueuer as admission metadata, beside the intent', async () => {
    // 🟡 3824743785 — this stamp is the authorization basis for the destructive by-id force-clear,
    // and until now only publisher-level tests exercised it, constructing the field themselves. If
    // this route line were dropped, those stayed green while every NODE-TOKEN job lost the clear
    // the daemon advertises to it — the exact dead end GH#2270's follow-up set out to remove.
    //
    // The node-token shape is the one under test: `resolveAgentByToken` yields nothing (the author
    // hint is deliberately absent for a node token), yet the request still has an authenticated
    // identity.
    const NODE_OWNER = '0x00000000000000000000000000000000000000n0'.toLowerCase();
    const enqueueCalls: Array<{ intent: any; admission: any }> = [];

    await startWith({}, {
      resolveAgentByToken: () => undefined,
      resolveFinalizedAssertionVmPublishIntent: async () => ({
        contextGraphId: CG_ID,
        name: ASSERTION_NAME,
        shareOperationId: 'share-node-token',
        roots: ['urn:test:node-token-root'],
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
        intentKey: `sha256:${'db'.repeat(32)}`,
      }),
      preflightKnowledgeAssetVmPublishSnapshot: async () => {},
    }, { requestAgentAddress: NODE_OWNER }, {
      enqueueKnowledgeAssetVmPublish: async (intent: unknown, admission: unknown) => {
        enqueueCalls.push({ intent, admission });
        return 'job-node-token';
      },
    });

    const res = await post('vm/publish-async', { contextGraphId: CG_ID });

    expect(res.status).toBe(202);
    expect(enqueueCalls).toHaveLength(1);
    // The stamp reaches the queue, for a caller that has NO author hint at all.
    expect(enqueueCalls[0]?.admission).toEqual({ admittedByAgentAddress: NODE_OWNER });
    // Discriminating half (🟡 3824743779): it travels BESIDE the request, never inside it. If the
    // principal leaked back into the payload, execution and recovery would carry an authorization
    // identity they have no use for, and the generic clear boundary would go back to casting.
    expect(enqueueCalls[0]?.intent).not.toHaveProperty('admittedByAgentAddress');
    // And it did not become an author-selection input: a node token still resolves no author hint,
    // so what gets published is unchanged.
    expect(enqueueCalls[0]?.intent).not.toHaveProperty('callerAgentAddress');
  });

  it('returns a stale-intent conflict for a replaced synchronous share', async () => {
    await startWith({}, {
      publishFromFinalizedAssertion: async () => {
        throw Object.assign(new Error('The staged share changed'), { code: 'PUBLISH_INTENT_STALE' });
      },
    });
    const res = await post('vm/publish', { contextGraphId: CG_ID });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('PUBLISH_INTENT_STALE');
  });

  it('surfaces the local-chain skip reason from vm/publish (#1299)', async () => {
    await startWith({}, {
      publishFromFinalizedAssertion: async () => ({ status: 'tentative', localChainSkipReason: 'no-chain' }),
    });
    const res = await post('vm/publish', { contextGraphId: CG_ID });
    expect(res.status).toBe(502);
    expect(res.body.error).toContain('VM publish stayed local');
    expect(res.body.error).toContain('chain configuration');
  });

  it('vm/publish-async enqueue is processable by createPublisherRuntimeFromAgent', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'dkg-ka-vm-runtime-'));
    const wallet = ethers.Wallet.createRandom();
    const store = await createTripleStore({ backend: 'oxigraph' });
    const keypair = await generateEd25519Keypair();
    await addPublisherWallet(dataDir, wallet.privateKey);

    const rootless = await seedRootlessPublicSnapshot(store, {
      shareOperationId: 'share-runtime-rootless',
      subject: 'urn:test:runtime-subject',
      object: '"Runtime Rootless"',
    });

    const intent = {
      contextGraphId: CG_ID,
      name: ASSERTION_NAME,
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
      intentKey: `sha256:${'cd'.repeat(32)}`,
      kaNumber: rootless.kaNumber,
      reservedUal: rootless.kaUal,
    };
    const executorCalls: any[] = [];
    const preflighted: any[] = [];
    const runtime = await createPublisherRuntimeFromAgent({
      dataDir,
      store,
      keypair,
      chainBase: undefined,
      runnerOptions: { pollIntervalMs: 10, errorBackoffMs: 10 },
      knowledgeAssetVmPublishHandler: {
        execute: async (input) => {
          executorCalls.push(input);
          return {
            status: 'tentative',
            ual: 'did:dkg:local/runtime-route',
            merkleRoot: ethers.getBytes(input.request.sealMerkleRoot),
            kaManifest: [],
          } as any;
        },
      },
    });

    try {
      await startWith({}, {
        resolveFinalizedAssertionVmPublishIntent: async () => intent,
        preflightKnowledgeAssetVmPublishSnapshot: async (request: unknown) => {
          preflighted.push(request);
        },
      }, {}, runtime.publisher as any);

      const res = await post('vm/publish-async', { contextGraphId: CG_ID });
      expect(res.status).toBe(202);
      expect(res.body.status).toBe('accepted');
      expect(res.body.shareOperationId).toBe(rootless.shareOperationId);
      expect(preflighted).toEqual([intent]);

      const processed = await runtime.publisher.processNext(wallet.address);
      expect(processed?.jobId).toBe(res.body.jobId);
      expect(processed?.status).toBe('finalized');
      expect(executorCalls).toHaveLength(1);
      expect(executorCalls[0].request).toMatchObject({
        contextGraphId: CG_ID,
        name: ASSERTION_NAME,
        shareOperationId: rootless.shareOperationId,
        roots: [],
        contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION,
        kaUal: rootless.kaUal,
      });
      expect(typeof executorCalls[0].publisher.publish).toBe('function');
    } finally {
      await runtime.stop();
      await store.close();
    }
  });

  it('queued vm/publish-async execution auto-registers once and retries the same job', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'dkg-ka-vm-runtime-register-'));
    const wallet = ethers.Wallet.createRandom();
    const store = await createTripleStore({ backend: 'oxigraph' });
    const keypair = await generateEd25519Keypair();
    await addPublisherWallet(dataDir, wallet.privateKey);

    const rootless = await seedRootlessPublicSnapshot(store, {
      shareOperationId: 'share-auto-register-rootless',
      subject: 'urn:test:auto-register-subject',
      object: '"Auto Register Rootless"',
    });

    const intent = {
      contextGraphId: CG_ID,
      name: ASSERTION_NAME,
      // agentAddress = resolved AUTHOR; callerAgentAddress = enqueuing operator.
      agentAddress: '0x00000000000000000000000000000000000000b2',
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
      intentKey: `sha256:${'ef'.repeat(32)}`,
      kaNumber: rootless.kaNumber,
      reservedUal: rootless.kaUal,
    };
    const calls: string[] = [];
    const publisherOverrides: unknown[] = [];
    let publishAttempts = 0;
    const fakeAgent = {
      getDefaultAgentAddress: () => '0x00000000000000000000000000000000000000a1',
      async ensureRegisteredForPublish(_cg: string, opts: Record<string, unknown>) {
        calls.push(`register:${opts.callerAgentAddress}`);
      },
      async publishQueuedKnowledgeAssetVmPublish(request: typeof intent, _publishOptions: unknown, opts: Record<string, unknown>) {
        publishAttempts += 1;
        calls.push(`publish#${publishAttempts}`);
        expect(request.agentAddress).toBe('0x00000000000000000000000000000000000000b2');
        expect(opts.publisherOverride).toBeDefined();
        publisherOverrides.push(opts.publisherOverride);
        if (publishAttempts === 1) {
          throw Object.assign(
            new Error(`Context graph "${request.contextGraphId}" is not registered on-chain.`),
            { code: 'CG_NOT_REGISTERED' },
          );
        }
        return {
          status: 'confirmed' as const,
          kaId: 42n,
          ual: 'did:dkg:test/1/42',
          merkleRoot: ethers.getBytes(request.sealMerkleRoot),
          kaManifest: [],
          onChainResult: {
            batchId: 42n,
            startKAId: 42n,
            endKAId: 42n,
            txHash: `0x${'ab'.repeat(32)}`,
            blockNumber: 7,
            blockTimestamp: 1700000007,
            publisherAddress: wallet.address,
          },
        };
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
      expect(processed?.status).toBe('finalized');
      expect(calls).toEqual([
        'publish#1',
        // GH#1778 — CG auto-registration stamps the curator with the ENQUEUING
        // CALLER (callerAgentAddress = ...c3), matching the sync vm/publish lane,
        // NOT the intent's resolved author (agentAddress = ...b2).
        'register:0x00000000000000000000000000000000000000c3',
        'publish#2',
      ]);
      expect(publishAttempts).toBe(2);
      expect(publisherOverrides).toHaveLength(2);
      expect(publisherOverrides[0]).toBe(publisherOverrides[1]);
      expect(typeof (publisherOverrides[0] as { publish?: unknown }).publish).toBe('function');
      expect(String((publisherOverrides[0] as { publisherAddress?: string }).publisherAddress).toLowerCase()).toBe(
        wallet.address.toLowerCase(),
      );
    } finally {
      await runtime.stop();
      await store.close();
    }
  });
});
