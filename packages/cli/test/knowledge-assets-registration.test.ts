import { describe, expect, it } from 'vitest';
import { ChainRpcTransportError } from '@origintrail-official/dkg-chain';
import { createKnowledgeAssetRouteHarness, CG_ID, UINT72_OVERFLOW_DECIMAL } from './_helpers/knowledge-asset-route.js';

describe('knowledge asset registration', () => {
  const harness = createKnowledgeAssetRouteHarness();
  const { startWith, post, postRoot } = harness;

  // #1116 follow-up (reviewer 🟡 #2): the /vm/publish auto-register branch must
  // complete the register-then-RETRY sequence — publishFromFinalizedAssertion
  // throws CG_NOT_REGISTERED, the route registers ONCE, then RE-CALLS
  // publishFromFinalizedAssertion and returns THAT result. The live-daemon test
  // can only assert "5xx + not 'not registered'", which a regression that
  // registers then fails-before-retry would still pass. This pins the exact
  // call order with a fake agent.
  describe('vm/publish auto-register retry sequence', () => {
    it('atomic create+alsoPublishVm forces the token-scoped storage lane over caller publish options', async () => {
      const token = 'agent-token-atomic';
      const tokenAgentAddress = `0x${'cd'.repeat(20)}`;
      const attackerAgentAddress = `0x${'aa'.repeat(20)}`;
      const seenOpts: unknown[] = [];

      await startWith(
        {
          create: async () => 'did:dkg:assertion:atomic-agent-publish',
          write: async () => undefined,
          finalize: async () => ({
            assertionUri: 'did:dkg:assertion:atomic-agent-publish',
            merkleRoot: new Uint8Array(32),
            authorAddress: tokenAgentAddress,
            schemeVersion: 1,
            chainId: 1n,
            kav10Address: `0x${'ef'.repeat(20)}`,
            eip712Digest: `0x${'12'.repeat(32)}`,
          }),
        },
        {
          resolveAgentByToken: (t?: string) => (t === token ? tokenAgentAddress : undefined),
          async publishFromFinalizedAssertion(_cg: string, _name: string, opts: unknown) {
            seenOpts.push(opts);
            return {
              status: 'confirmed',
              ual: 'did:dkg:test/1/44',
              kaId: '44',
              v10ACKs: [
                { peerId: ' 12D3KooWStorageCore1 ' },
                { peerId: '12D3KooWStorageCore1' },
                { peerId: '12D3KooWStorageCore2' },
              ],
              seal: { authorAddress: tokenAgentAddress },
            };
          },
        },
        { requestToken: token, requestAgentAddress: tokenAgentAddress },
      );

      const res = await postRoot({
        contextGraphId: CG_ID,
        name: 'atomic-agent-publish',
        quads: [{
          subject: 'did:dkg:test:AtomicAgentPublish',
          predicate: 'http://schema.org/name',
          object: '"Atomic"',
          graph: '',
        }],
        finalize: true,
        alsoPublishVm: {
          agentAddress: attackerAgentAddress,
          clearAfter: false,
          pricingPolicy: 'full-content',
        },
      });

      expect(res.status).toBe(201);
      expect(res.body.status).toBe('vm-confirmed');
      expect(res.body.storageAckPeerIds).toEqual([
        '12D3KooWStorageCore1',
        '12D3KooWStorageCore2',
      ]);
      expect(seenOpts).toHaveLength(1);
      expect(seenOpts[0]).toMatchObject({
        agentAddress: tokenAgentAddress,
        clearSharedMemoryAfter: false,
        pricingPolicy: 'full-content',
      });
    });

    it('atomic create+alsoPublishVm strips caller storage-lane overrides on default-lane requests', async () => {
      const attackerAgentAddress = `0x${'aa'.repeat(20)}`;
      const seenOpts: Record<string, unknown>[] = [];

      await startWith(
        {
          create: async () => 'did:dkg:assertion:atomic-default-publish',
          write: async () => undefined,
          finalize: async () => ({
            assertionUri: 'did:dkg:assertion:atomic-default-publish',
            merkleRoot: new Uint8Array(32),
            authorAddress: `0x${'ef'.repeat(20)}`,
            schemeVersion: 1,
            chainId: 1n,
            kav10Address: `0x${'ef'.repeat(20)}`,
            eip712Digest: `0x${'34'.repeat(32)}`,
          }),
        },
        {
          async publishFromFinalizedAssertion(_cg: string, _name: string, opts: Record<string, unknown>) {
            seenOpts.push(opts);
            return {
              status: 'confirmed',
              ual: 'did:dkg:test/1/45',
              kaId: '45',
              seal: { authorAddress: `0x${'ef'.repeat(20)}` },
            };
          },
        },
      );

      const res = await postRoot({
        contextGraphId: CG_ID,
        name: 'atomic-default-publish',
        subGraphName: 'real-subgraph',
        quads: [{
          subject: 'did:dkg:test:AtomicDefaultPublish',
          predicate: 'http://schema.org/name',
          object: '"Atomic default"',
          graph: '',
        }],
        finalize: true,
        alsoPublishVm: {
          agentAddress: attackerAgentAddress,
          subGraphName: 'evil-subgraph',
          epochs: '2',
          clearAfter: false,
        },
      });

      expect(res.status).toBe(201);
      expect(res.body.status).toBe('vm-confirmed');
      expect(seenOpts).toHaveLength(1);
      expect(seenOpts[0]).toMatchObject({
        subGraphName: 'real-subgraph',
        publishEpochs: 2,
        clearSharedMemoryAfter: false,
      });
      expect(Object.prototype.hasOwnProperty.call(seenOpts[0], 'agentAddress')).toBe(false);
      expect(Object.prototype.hasOwnProperty.call(seenOpts[0], 'authorAgentAddress')).toBe(false);
    });

    it('atomic create+alsoPublishVm rejects forbidden finalized-publish shape before mutation', async () => {
      const createCalls: unknown[] = [];

      await startWith({
        create: async (...args: unknown[]) => {
          createCalls.push(args);
          return 'did:dkg:assertion:should-not-create';
        },
        write: async () => undefined,
        finalize: async () => {
          throw new Error('finalize should not be called');
        },
      });

      const res = await postRoot({
        contextGraphId: CG_ID,
        name: 'atomic-invalid-publish-shape',
        quads: [{
          subject: 'did:dkg:test:InvalidPublishShape',
          predicate: 'http://schema.org/name',
          object: '"Invalid shape"',
          graph: '',
        }],
        finalize: true,
        alsoPublishVm: {
          authorAgentAddress: `0x${'aa'.repeat(20)}`,
          selection: { rootEntities: ['urn:only-this'] },
        },
      });

      expect(res.status).toBe(400);
      expect(String(res.body.error)).toContain('authorAgentAddress');
      expect(createCalls).toHaveLength(0);
    });

    it('atomic create+alsoPublishVm rejects partial selection before mutation', async () => {
      const createCalls: unknown[] = [];

      await startWith({
        create: async (...args: unknown[]) => {
          createCalls.push(args);
          return 'did:dkg:assertion:should-not-create';
        },
        write: async () => undefined,
        finalize: async () => {
          throw new Error('finalize should not be called');
        },
      });

      const res = await postRoot({
        contextGraphId: CG_ID,
        name: 'atomic-invalid-publish-selection',
        quads: [{
          subject: 'did:dkg:test:InvalidPublishSelection',
          predicate: 'http://schema.org/name',
          object: '"Invalid selection"',
          graph: '',
        }],
        finalize: true,
        alsoPublishVm: {
          selection: { rootEntities: ['urn:only-this'] },
        },
      });

      expect(res.status).toBe(400);
      expect(String(res.body.error)).toContain('selection');
      expect(createCalls).toHaveLength(0);
    });

    it('atomic create+alsoPublishVm rejects assertionName before mutation', async () => {
      const createCalls: unknown[] = [];

      await startWith({
        create: async (...args: unknown[]) => {
          createCalls.push(args);
          return 'did:dkg:assertion:should-not-create';
        },
        write: async () => undefined,
        finalize: async () => {
          throw new Error('finalize should not be called');
        },
      });

      const res = await postRoot({
        contextGraphId: CG_ID,
        name: 'atomic-invalid-publish-assertion-name',
        quads: [{
          subject: 'did:dkg:test:InvalidPublishAssertionName',
          predicate: 'http://schema.org/name',
          object: '"Invalid assertionName"',
          graph: '',
        }],
        finalize: true,
        alsoPublishVm: {
          assertionName: 'other-assertion',
        },
      });

      expect(res.status).toBe(400);
      expect(String(res.body.error)).toContain('assertionName');
      expect(createCalls).toHaveLength(0);
    });

    it('atomic create+alsoPublishVm rejects malformed publish controls before mutation', async () => {
      const createCalls: unknown[] = [];

      await startWith({
        create: async (...args: unknown[]) => {
          createCalls.push(args);
          return 'did:dkg:assertion:should-not-create';
        },
        write: async () => undefined,
        finalize: async () => {
          throw new Error('finalize should not be called');
        },
      });

      const res = await postRoot({
        contextGraphId: CG_ID,
        name: 'atomic-invalid-publish-controls',
        quads: [{
          subject: 'did:dkg:test:InvalidPublishControls',
          predicate: 'http://schema.org/name',
          object: '"Invalid controls"',
          graph: '',
        }],
        finalize: true,
        alsoPublishVm: {
          publishEpochs: [2],
        },
      });

      expect(res.status).toBe(400);
      expect(String(res.body.error)).toContain('publishEpochs');
      expect(createCalls).toHaveLength(0);

      const identityRes = await postRoot({
        contextGraphId: CG_ID,
        name: 'atomic-invalid-publish-identity',
        quads: [{
          subject: 'did:dkg:test:InvalidPublishIdentity',
          predicate: 'http://schema.org/name',
          object: '"Invalid identity"',
          graph: '',
        }],
        finalize: true,
        alsoPublishVm: {
          publisherNodeIdentityIdOverride: [0],
        },
      });

      expect(identityRes.status).toBe(400);
      expect(String(identityRes.body.error)).toContain('publisherNodeIdentityIdOverride');
      expect(createCalls).toHaveLength(0);

      const unsafeNumericIdentityRes = await postRoot({
        contextGraphId: CG_ID,
        name: 'atomic-unsafe-numeric-publish-identity',
        quads: [{
          subject: 'did:dkg:test:UnsafeNumericPublishIdentity',
          predicate: 'http://schema.org/name',
          object: '"Unsafe numeric identity"',
          graph: '',
        }],
        finalize: true,
        alsoPublishVm: {
          publisherNodeIdentityIdOverride: Number.MAX_SAFE_INTEGER + 1,
        },
      });

      expect(unsafeNumericIdentityRes.status).toBe(400);
      expect(String(unsafeNumericIdentityRes.body.error)).toContain('publisherNodeIdentityIdOverride');
      expect(String(unsafeNumericIdentityRes.body.error)).toContain('safe integer');
      expect(createCalls).toHaveLength(0);

      const unsafeIdentityRes = await postRoot({
        contextGraphId: CG_ID,
        name: 'atomic-unsafe-publish-identity',
        quads: [{
          subject: 'did:dkg:test:UnsafePublishIdentity',
          predicate: 'http://schema.org/name',
          object: '"Unsafe identity"',
          graph: '',
        }],
        finalize: true,
        alsoPublishVm: {
          publisherNodeIdentityIdOverride: UINT72_OVERFLOW_DECIMAL,
        },
      });

      expect(unsafeIdentityRes.status).toBe(400);
      expect(String(unsafeIdentityRes.body.error)).toContain('publisherNodeIdentityIdOverride');
      expect(String(unsafeIdentityRes.body.error)).toContain('uint72');
      expect(createCalls).toHaveLength(0);

      const pricingPolicyRes = await postRoot({
        contextGraphId: CG_ID,
        name: 'atomic-invalid-pricing-policy',
        quads: [{
          subject: 'did:dkg:test:InvalidPricingPolicy',
          predicate: 'http://schema.org/name',
          object: '"Invalid pricing policy"',
          graph: '',
        }],
        finalize: true,
        alsoPublishVm: {
          pricingPolicy: 'unsupported',
        },
      });

      expect(pricingPolicyRes.status).toBe(400);
      expect(String(pricingPolicyRes.body.error)).toContain('pricingPolicy');
      expect(createCalls).toHaveLength(0);
    });

    it('passes the token caller hint into finalized publish calls', async () => {
      const token = 'agent-token-a';
      const tokenAgentAddress = `0x${'ab'.repeat(20)}`;
      const seenOpts: unknown[] = [];

      await startWith(
        {},
        {
          resolveAgentByToken: (t?: string) => (t === token ? tokenAgentAddress : undefined),
          async publishFromFinalizedAssertion(_cg: string, _name: string, opts: unknown) {
            seenOpts.push(opts);
            return {
              status: 'confirmed',
              ual: 'did:dkg:test/1/43',
              kaId: '43',
              v10ACKs: [{ peerId: '12D3KooWStorageCore3' }],
              seal: { authorAddress: tokenAgentAddress },
            };
          },
        },
        { requestToken: token, requestAgentAddress: tokenAgentAddress },
      );

      const res = await post('vm/publish', { contextGraphId: CG_ID });

      expect(res.status).toBe(200);
      expect(res.body.storageAckPeerIds).toEqual(['12D3KooWStorageCore3']);
      expect(seenOpts).toHaveLength(1);
      expect(seenOpts[0]).toMatchObject({ callerAgentAddress: tokenAgentAddress });
    });

    it('standalone vm/publish accepts uint72 publisher identity overrides into publish options', async () => {
      const seenOpts: unknown[] = [];

      await startWith(
        {},
        {
          async publishFromFinalizedAssertion(_cg: string, _name: string, opts: unknown) {
            seenOpts.push(opts);
            return { status: 'confirmed', ual: 'did:dkg:test/1/46', kaId: '46' };
          },
        },
      );

      const res = await post('vm/publish', {
        contextGraphId: CG_ID,
        options: {
          publisherNodeIdentityIdOverride: '0',
        },
      });

      expect(res.status).toBe(200);
      expect(seenOpts).toHaveLength(1);
      expect(seenOpts[0]).toMatchObject({
        publisherNodeIdentityIdOverride: 0n,
      });
    });

    it('standalone vm/publish rejects publisher identity overrides above uint72 before publish', async () => {
      const publishCalls: unknown[] = [];

      await startWith(
        {},
        {
          async publishFromFinalizedAssertion(_cg: string, _name: string, opts: unknown) {
            publishCalls.push(opts);
            throw new Error('publish should not be called');
          },
        },
      );

      const res = await post('vm/publish', {
        contextGraphId: CG_ID,
        options: {
          publisherNodeIdentityIdOverride: UINT72_OVERFLOW_DECIMAL,
        },
      });

      expect(res.status).toBe(400);
      expect(String(res.body.error)).toContain('publisherNodeIdentityIdOverride');
      expect(String(res.body.error)).toContain('uint72');
      expect(publishCalls).toHaveLength(0);
    });

    it('standalone vm/publish rejects malformed conflicting clear-memory aliases before publish', async () => {
      const publishCalls: unknown[] = [];

      await startWith(
        {},
        {
          async publishFromFinalizedAssertion(_cg: string, _name: string, opts: unknown) {
            publishCalls.push(opts);
            throw new Error('publish should not be called');
          },
        },
      );

      const res = await post('vm/publish', {
        contextGraphId: CG_ID,
        options: {
          clearAfter: false,
          clearSharedMemoryAfter: 'true',
        },
      });

      expect(res.status).toBe(400);
      expect(String(res.body.error)).toContain('clearSharedMemoryAfter');
      expect(String(res.body.error)).toContain('boolean');
      expect(publishCalls).toHaveLength(0);
    });

    it('standalone vm/publish rejects partial selection before publish', async () => {
      const publishCalls: unknown[] = [];

      await startWith(
        {},
        {
          async publishFromFinalizedAssertion(_cg: string, _name: string, opts: unknown) {
            publishCalls.push(opts);
            return { status: 'confirmed', ual: 'did:dkg:test/1/45', kaId: '45' };
          },
        },
      );

      const cases = [
        { contextGraphId: CG_ID, selection: { rootEntities: ['urn:only-this'] } },
        { contextGraphId: CG_ID, options: { selection: { rootEntities: ['urn:only-this'] } } },
      ];

      for (const body of cases) {
        const res = await post('vm/publish', body);
        expect(res.status).toBe(400);
        expect(String(res.body.error)).toContain('selection');
      }
      expect(publishCalls).toHaveLength(0);
    });

    it('on CG_NOT_REGISTERED: registers ONCE between TWO publish calls and returns the retry result', async () => {
      const calls: string[] = [];
      let publishCount = 0;

      await startWith(
        {}, // no `assertion` methods needed for vm/publish
        {
          async publishFromFinalizedAssertion(_cg: string, _name: string, _opts: unknown) {
            publishCount += 1;
            calls.push(`publish#${publishCount}`);
            if (publishCount === 1) {
              // First attempt: the CG isn't registered on-chain yet.
              throw Object.assign(
                new Error(`Context graph "${CG_ID}" is not registered on-chain. Run 'dkg context-graph register' first.`),
                { code: 'CG_NOT_REGISTERED' },
              );
            }
            // Retry (after register): confirmed publish.
            return { status: 'confirmed', ual: 'did:dkg:test/1/42', kaId: '42', seal: { authorAddress: '0x00000000000000000000000000000000000000a1' } };
          },
          async ensureRegisteredForPublish(_cg: string, _opts: unknown) {
            calls.push('register');
            // success — the CG is now registered.
          },
        },
      );

      const res = await post('vm/publish', { contextGraphId: CG_ID });

      // Exact call order: publish (throws) → register (once) → publish (succeeds).
      expect(calls).toEqual(['publish#1', 'register', 'publish#2']);
      expect(publishCount).toBe(2);
      expect(calls.filter((c) => c === 'register').length).toBe(1);

      // The response reflects the SECOND (success) call, NOT the first 409.
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('confirmed');
      expect(res.body.ual).toBe('did:dkg:test/1/42');
      expect(String(res.body.error ?? '')).not.toMatch(/not registered on-chain/i);
    });

    it.each(['the publish', 'the auto-register'])('answers a first publish with 503 when too few RPC endpoints answer the name lookup of %s', async (step) => {
      const message = 'resolveContextGraphIdByNameHash: incomplete registry high-water coverage; 1 of 3 backends responded, need 2.';
      const tooFew = () => new ChainRpcTransportError(
        'RPC_ENDPOINT_MAJORITY_UNAVAILABLE', message, { rpcUrls: ['https://rpc.example/v2/KEY'] },
      );
      await startWith({}, {
        async publishFromFinalizedAssertion() {
          if (step === 'the publish') throw tooFew();
          throw Object.assign(new Error(`Context graph "${CG_ID}" is not registered on-chain.`), { code: 'CG_NOT_REGISTERED' });
        },
        async ensureRegisteredForPublish() { throw tooFew(); },
      });

      const res = await post('vm/publish', { contextGraphId: CG_ID });

      expect(res.status).toBe(503);
      expect(res.body).toEqual({ error: message, code: 'RPC_ENDPOINT_MAJORITY_UNAVAILABLE' });
    });

    it('if auto-register itself fails, returns 400 and does NOT retry the publish', async () => {
      const calls: string[] = [];
      let publishCount = 0;

      await startWith(
        {},
        {
          async publishFromFinalizedAssertion() {
            publishCount += 1;
            calls.push(`publish#${publishCount}`);
            throw Object.assign(new Error(`Context graph "${CG_ID}" is not registered on-chain.`), { code: 'CG_NOT_REGISTERED' });
          },
          async ensureRegisteredForPublish() {
            calls.push('register');
            throw new Error('insufficient TRAC to register context graph');
          },
        },
      );

      const res = await post('vm/publish', { contextGraphId: CG_ID });

      // Only ONE publish attempt — no retry after a failed register.
      expect(calls).toEqual(['publish#1', 'register']);
      expect(publishCount).toBe(1);
      expect(res.status).toBe(400);
      expect(String(res.body.error)).toMatch(/could not be auto-registered on-chain/i);
    });
  });
});
