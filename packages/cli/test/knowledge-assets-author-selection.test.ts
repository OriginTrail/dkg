import { describe, expect, it, vi } from 'vitest';
import { createServer } from 'node:http';
import { ApiClient } from '../src/api-client.js';
import { KnowledgeAssetClient } from '../src/knowledge-asset-client.js';
import { createVmUpdateAuthorCheck } from '../src/knowledge-asset-vm-admission.js';
import { PUBLISH_PRICING_POLICY_UPDATE_UNSUPPORTED_CODE } from '@origintrail-official/dkg-publisher';
import { createKnowledgeAssetRouteHarness, CG_ID, ASSERTION_NAME } from './_helpers/knowledge-asset-route.js';

describe('knowledge asset author-selection', () => {
  const harness = createKnowledgeAssetRouteHarness();
  const { startWith, post, postRoot } = harness;

  // GH#1786 — the resident-author selector. The load-bearing property is that it can
  // never be silently dropped: a dropped selector publishes the WRONG author with a
  // success status and real TRAC/gas spent.
  describe('GH#1786 selectedAuthorAgentAddress', () => {
    const SELECTED = '0x00000000000000000000000000000000000000b7';
    const selectorToken = 'curator-token';
    const curatorAddress = '0x00000000000000000000000000000000000000c1';

    it('vm/publish forwards the selector AND still forwards the token as the caller', async () => {
      const seen: any[] = [];
      await startWith({}, {
        resolveAgentByToken: (t?: string) => (t === selectorToken ? curatorAddress : undefined),
        publishFromFinalizedAssertion: async (_cg: string, _n: string, opts: any) => {
          seen.push(opts);
          return { status: 'confirmed', seal: { authorAddress: SELECTED } };
        },
      }, { requestToken: selectorToken, requestAgentAddress: curatorAddress });

      const res = await post('vm/publish', {
        contextGraphId: CG_ID,
        selectedAuthorAgentAddress: SELECTED,
      });

      expect(res.status).toBe(200);
      // Both identities present: the selector picks the AUTHOR while the token stays
      // the CALLER, so CG registration / curator stamping is unchanged (GH#1778).
      expect(seen[0]).toMatchObject({
        selectedAuthorAgentAddress: SELECTED,
        callerAgentAddress: curatorAddress,
      });
    });

    it('keeps the selector on the CG-registration retry, not just the first attempt', async () => {
      // The retry re-runs author resolution from scratch, so a per-call-site selector
      // would be dropped here and publish the wrong author with HTTP 200 — and this is
      // precisely a curator's FIRST publish into a not-yet-registered CG.
      const seen: any[] = [];
      let attempts = 0;
      await startWith({}, {
        resolveAgentByToken: (t?: string) => (t === selectorToken ? curatorAddress : undefined),
        ensureRegisteredForPublish: async () => {},
        publishFromFinalizedAssertion: async (_cg: string, _n: string, opts: any) => {
          seen.push(opts);
          attempts += 1;
          if (attempts === 1) {
            throw Object.assign(new Error('cg not registered'), { code: 'CG_NOT_REGISTERED' });
          }
          return { status: 'confirmed', seal: { authorAddress: SELECTED } };
        },
      }, { requestToken: selectorToken, requestAgentAddress: curatorAddress });

      const expectedAuthorDigest = '0x' + 'ab'.repeat(32);
      const res = await post('vm/publish-pinned', {
        contextGraphId: CG_ID,
        selectedAuthorAgentAddress: SELECTED, expectedAuthorDigest, expectedShareOperationId: 'share-1',
      });

      expect(res.status).toBe(200);
      expect(seen).toHaveLength(2);
      for (const attempt of seen) expect(attempt).toMatchObject({
        selectedAuthorAgentAddress: SELECTED, expectedAuthorDigest, expectedShareOperationId: 'share-1',
        callerAgentAddress: curatorAddress,
      });
    });

    it('does not retry an HTTP 404 from pinned publish as an ordinary publish', async () => {
      const paths: string[] = [];
      const server = createServer((req, res) => {
        paths.push(req.url!);
        req.resume();
        res.writeHead(req.url?.endsWith('/vm/publish-pinned') ? 404 : 200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unknown verb' }));
      });
      await new Promise<void>((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
      try {
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('missing loopback port');
        const client = new ApiClient(address.port, 'test-token');
        await expect(client.knowledgeAssetPublish(CG_ID, ASSERTION_NAME, {
          expectedAuthorDigest: '0x' + 'ab'.repeat(32), expectedShareOperationId: 'share-1',
        })).rejects.toMatchObject({ httpStatus: 404 });
        expect(paths).toEqual([`/api/knowledge-assets/${encodeURIComponent(ASSERTION_NAME)}/vm/publish-pinned`]);
      } finally {
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    });

    it('never falls back to the legacy daemon publish verb when pinned', async () => {
      const submit = vi.fn();
      const legacyPost = vi.fn(async (path: string) => {
        if (path.endsWith('/vm/publish')) return submit();
        throw new Error('404 unknown verb');
      });
      const client = new KnowledgeAssetClient({ post: legacyPost, get: vi.fn(), postForm: vi.fn(), del: vi.fn() });
      const created: { authorDigest?: string } = {};
      await expect(client.knowledgeAssetPublish(CG_ID, ASSERTION_NAME, { expectedAuthorDigest: created.authorDigest }))
        .rejects.toThrow('expectedAuthorDigest');
      expect(legacyPost).not.toHaveBeenCalled();
      const pin = { expectedAuthorDigest: '0x' + 'ab'.repeat(32), expectedShareOperationId: 'share-1' };
      await expect(client.knowledgeAssetPublish(CG_ID, ASSERTION_NAME, pin)).rejects.toThrow('404');
      expect(legacyPost).toHaveBeenCalledTimes(1);
      expect(submit).not.toHaveBeenCalled();
      await expect(client.createKnowledgeAsset(CG_ID, ASSERTION_NAME, { alsoPublishVm: true, ...pin })).rejects.toThrow('expectedAuthorDigest');
      await expect(client.createKnowledgeAsset(CG_ID, ASSERTION_NAME, { alsoPublishVm: { ...pin, epochs: 1 } })).rejects.toThrow('expectedAuthorDigest');
      await expect(client.knowledgeAssetPublishAsync(CG_ID, ASSERTION_NAME, { ...pin, selectedAuthorAgentAddress: SELECTED })).rejects.toThrow('expectedAuthorDigest');
      expect(legacyPost).toHaveBeenCalledTimes(1);
      await client.knowledgeAssetPublish(CG_ID, ASSERTION_NAME);
      expect(submit).toHaveBeenCalledOnce();
    });

    it('rejects digest pins outside pinned publish before any mutation or enqueue', async () => {
      const resolveFinalizedAssertionVmPublishIntent = vi.fn();
      const enqueueKnowledgeAssetVmPublish = vi.fn();
      const publishFromFinalizedAssertion = vi.fn();
      const createAssertion = vi.fn();
      await startWith({ create: createAssertion }, { resolveFinalizedAssertionVmPublishIntent, publishFromFinalizedAssertion },
        {}, { enqueueKnowledgeAssetVmPublish });
      const expectedAuthorDigest = '0x' + 'ab'.repeat(32);
      const pair = { expectedAuthorDigest, expectedShareOperationId: 'share-1' };
      for (const verb of ['vm/publish-async', 'vm/publish']) {
        for (const pin of [{ expectedAuthorDigest }, pair]) {
          expect((await post(verb, { contextGraphId: CG_ID, ...pin })).status).toBe(400);
        }
      }
      for (const fields of [{ alsoPublishVm: true, expectedAuthorDigest }, { alsoPublishVm: { expectedAuthorDigest } },
        { alsoPublishVm: true, ...pair }, { alsoPublishVm: { ...pair, epochs: 1 } }]) {
        const quads = [{ subject: 'urn:paper', predicate: 'urn:title', object: '"Draft"', graph: '' }];
        const result = await postRoot({ contextGraphId: CG_ID, name: ASSERTION_NAME, quads, ...fields });
        expect(result.status).toBe(400);
        expect(result.body.error).toContain('expectedAuthorDigest');
      }
      for (const spy of [resolveFinalizedAssertionVmPublishIntent, enqueueKnowledgeAssetVmPublish,
        publishFromFinalizedAssertion, createAssertion]) expect(spy).not.toHaveBeenCalled();
    });

    it('rejects invalid or nested digest pins before submission', async () => {
      const publishFromFinalizedAssertion = vi.fn();
      await startWith({}, { publishFromFinalizedAssertion });
      const valid = '0x' + 'ab'.repeat(32);
      const pair = { expectedAuthorDigest: valid, expectedShareOperationId: 'share-1' };
      for (const fields of [
        { ...pair, expectedAuthorDigest: 'invalid' }, { ...pair, expectedShareOperationId: '  ' },
        { ...pair, options: { expectedAuthorDigest: valid } }, { ...pair, options: { expectedShareOperationId: 'share-1' } },
        {}, { expectedAuthorDigest: valid }, { expectedShareOperationId: 'share-1' },
        { expectedAuthorDigest: valid, options: { expectedShareOperationId: 'share-1' } }, { expectedAuthorDigest: valid, options: { expectedAuthorDigest: valid } },
        { expectedAuthorDigest: null }, { expectedAuthorDigest: 'invalid' },
        { options: { expectedAuthorDigest: '0x' + '12'.repeat(32) } }]) {
        expect((await post('vm/publish-pinned', { contextGraphId: CG_ID, ...fields })).status).toBe(400);
      }
      expect(publishFromFinalizedAssertion).not.toHaveBeenCalled();
    });

    it('vm/publish-async forwards the selector and echoes the resolved author', async () => {
      const seen: any[] = [];
      await startWith({}, {
        resolveFinalizedAssertionVmPublishIntent: async (_cg: string, _n: string, opts: any) => {
          seen.push(opts);
          return {
            contextGraphId: CG_ID,
            name: ASSERTION_NAME,
            agentAddress: SELECTED,
            shareOperationId: 'share-selected',
            roots: ['urn:test:selected-root'],
            seal: {
              merkleRoot: `0x${'12'.repeat(32)}`,
              authorAddress: SELECTED,
              signature: { r: `0x${'34'.repeat(32)}`, vs: `0x${'56'.repeat(32)}` },
              schemeVersion: 1,
            },
            sealChainId: '31337',
            sealKav10Address: '0x2222222222222222222222222222222222222222',
            sealFinalizedAtIso: '2026-01-01T00:00:00.000Z',
            sealMerkleRoot: `0x${'12'.repeat(32)}`,
            intentKey: `sha256:${'cb'.repeat(32)}`,
          };
        },
        preflightKnowledgeAssetVmPublishSnapshot: async () => {},
      }, {}, {
        enqueueKnowledgeAssetVmPublish: async () => 'job-selected',
      });

      const res = await post('vm/publish-async', {
        contextGraphId: CG_ID,
        selectedAuthorAgentAddress: SELECTED,
      });

      expect(res.status).toBe(202);
      expect(seen[0]).toMatchObject({ selectedAuthorAgentAddress: SELECTED });
      // Echoed so a client can verify who will be published, and can detect a daemon
      // that ignored the selector entirely.
      expect(res.body.agentAddress).toBe(SELECTED);
    });

    for (const lane of ['vm/publish', 'vm/publish-async'] as const) {
      it(`${lane} maps update-only pricing misuse to 409 and performs no async enqueue`, async () => {
        const attempted: string[] = [];
        const unsupportedUpdate = () => {
          attempted.push(lane);
          throw Object.assign(
            new Error('pricingPolicy is currently supported only for initial VM publications, not updates'),
            { code: PUBLISH_PRICING_POLICY_UPDATE_UNSUPPORTED_CODE },
          );
        };
        const enqueued: unknown[] = [];
        await startWith({}, {
          publishFromFinalizedAssertion: unsupportedUpdate,
          resolveFinalizedAssertionVmPublishIntent: unsupportedUpdate,
        }, {}, {
          enqueueKnowledgeAssetVmPublish: async (intent: unknown) => {
            enqueued.push(intent);
            return 'job-should-not-exist';
          },
        });

        const res = await post(lane, {
          contextGraphId: CG_ID,
          options: { pricingPolicy: 'full-content' },
        });

        expect(res.status).toBe(409);
        expect(res.body.code).toBe(PUBLISH_PRICING_POLICY_UPDATE_UNSUPPORTED_CODE);
        expect(String(res.body.error)).toMatch(/initial VM publications/);
        expect(attempted).toEqual([lane]);
        expect(enqueued).toHaveLength(0);
      });

      it(`${lane} answers a non-resident selection with 409 + candidates, not a generic 500`, async () => {
        const candidates = [SELECTED, '0x00000000000000000000000000000000000000b8'];
        const notResident = () => {
          // The message deliberately contains "is not finalized" and "Invalid" so a
          // MIS-ORDERED mapping would be swallowed by the precondition branch (sync)
          // or the message-keyed 400 (async) and this test would fail.
          throw Object.assign(
            new Error('selected author is not finalized — Invalid selection'),
            { code: 'ASSERTION_AUTHOR_NOT_RESIDENT', candidates },
          );
        };
        await startWith({}, {
          publishFromFinalizedAssertion: notResident,
          resolveFinalizedAssertionVmPublishIntent: notResident,
        });

        const res = await post(lane, {
          contextGraphId: CG_ID,
          selectedAuthorAgentAddress: SELECTED,
        });

        expect(res.status).toBe(409);
        expect(res.body.code).toBe('ASSERTION_AUTHOR_NOT_RESIDENT');
        expect(res.body.candidates).toEqual(candidates);
      });

      // NOTE: this pins the route's error MAPPING (given the agent raises the code, the lane
      // answers 409 and enqueues nothing). It does NOT claim the async lane detects the
      // condition in production — with wallet selection deferred the agent deliberately does
      // not raise it there, which the `does not pre-refuse` test below pins instead.
      it(`${lane} maps a raised PUBLISH_AUTHOR_NOT_CUSTODIAL to 409 and enqueues nothing`, async () => {
        const notCustodial = () => {
          throw Object.assign(
            new Error('cannot re-sign UpdateAuthorAttestation for author'),
            { code: 'PUBLISH_AUTHOR_NOT_CUSTODIAL' },
          );
        };
        const enqueued: unknown[] = [];
        await startWith({}, {
          publishFromFinalizedAssertion: notCustodial,
          resolveFinalizedAssertionVmPublishIntent: notCustodial,
        }, {}, {
          enqueueKnowledgeAssetVmPublish: async (intent: unknown) => {
            enqueued.push(intent);
            return 'job-should-not-exist';
          },
        });

        const res = await post(lane, {
          contextGraphId: CG_ID,
          selectedAuthorAgentAddress: SELECTED,
        });

        expect(res.status).toBe(409);
        expect(res.body.code).toBe('PUBLISH_AUTHOR_NOT_CUSTODIAL');
        // The async lane must refuse BEFORE accepting a job that is known to fail.
        expect(enqueued).toHaveLength(0);
      });

      // GH#3294 — the agent raises it only on the queued lane, for a KA whose seal and
      // share this node holds without the author's lifecycle record (a curator's view).
      it(`${lane} maps a raised ASYNC_PUBLISH_FOREIGN_AUTHOR to 409 and enqueues nothing`, async () => {
        const foreignAuthor = () => {
          throw Object.assign(
            new Error('this node holds the seal and the share of the author, not its lifecycle record'),
            { code: 'ASYNC_PUBLISH_FOREIGN_AUTHOR' },
          );
        };
        const enqueued: unknown[] = [];
        await startWith({}, {
          publishFromFinalizedAssertion: foreignAuthor,
          resolveFinalizedAssertionVmPublishIntent: foreignAuthor,
        }, {}, {
          enqueueKnowledgeAssetVmPublish: async (intent: unknown) => {
            enqueued.push(intent);
            return 'job-should-not-exist';
          },
        });

        const res = await post(lane, {
          contextGraphId: CG_ID,
          selectedAuthorAgentAddress: SELECTED,
        });

        expect(res.status).toBe(409);
        expect(res.body.code).toBe('ASYNC_PUBLISH_FOREIGN_AUTHOR');
        expect(enqueued).toHaveLength(0);
      });

      // `null` included deliberately: a present-but-null selector is a common client
      // serialization of "nothing selected", and treating it as absent would fall back
      // to normal author resolution and could publish a different author with 200.
      for (const malformed of ['not-an-address', null, 42, {}] as const) {
        it(`${lane} rejects a malformed selector (${JSON.stringify(malformed)})`, async () => {
          const calls: unknown[] = [];
          await startWith({}, {
            publishFromFinalizedAssertion: async () => {
              calls.push('published');
              return { status: 'confirmed', seal: { authorAddress: SELECTED } };
            },
            resolveFinalizedAssertionVmPublishIntent: async () => {
              calls.push('enqueued');
              throw new Error('should not be reached');
            },
          });
          const res = await post(lane, {
            contextGraphId: CG_ID,
            selectedAuthorAgentAddress: malformed,
          });
          expect(res.status).toBe(400);
          expect(res.body.error).toMatch(/must be a 0x-prefixed 20-byte EVM address/);
          expect(calls).toHaveLength(0);
        });
      }

      it(`${lane} rejects a selector nested inside "options" instead of silently dropping it`, async () => {
        const calls: any[] = [];
        await startWith({}, {
          publishFromFinalizedAssertion: async (_cg: string, _n: string, opts: any) => {
            calls.push(opts);
            return { status: 'confirmed', seal: { authorAddress: SELECTED } };
          },
          resolveFinalizedAssertionVmPublishIntent: async (_cg: string, _n: string, opts: any) => {
            calls.push(opts);
            throw new Error('should not be reached');
          },
        });

        const res = await post(lane, {
          contextGraphId: CG_ID,
          options: { selectedAuthorAgentAddress: SELECTED },
        });

        expect(res.status).toBe(400);
        expect(res.body.error).toMatch(/must be supplied at the top level/);
        // Refused before any publish attempt — no wrong-author spend.
        expect(calls).toHaveLength(0);
      });
    }

    it.each([
      { scenario: 'all candidates refuse', candidates: ['refuse', 'refuse'], update: true, status: 409, probes: 2 },
      { scenario: 'the second wallet can sign', candidates: ['refuse', 'sign'], update: true, status: 202, probes: 2 },
      { scenario: 'the first signer is available', candidates: ['sign', 'refuse'], update: true, status: 202, probes: 1 },
      { scenario: 'unknown capability', candidates: ['refuse', 'unknown'], update: true, status: 202, probes: 2 },
      { scenario: 'no candidates known', candidates: [], update: true, status: 202, probes: 0 },
      { scenario: 'no active runtime', candidates: undefined, update: true, status: 202, probes: 0 },
      { scenario: 'initial mint', candidates: ['refuse'], update: false, status: 202, probes: 0 },
    ])('vm/publish-async checks the selected author before enqueue when $scenario', async ({ candidates, update, status, probes }) => {
      const resolveSigner = vi.fn(async (_author: string, candidate: string) => {
        if (candidate === 'unknown') throw new Error('lookup unavailable');
        if (candidate === 'refuse') throw Object.assign(new Error('cannot sign update'), { code: 'PUBLISH_AUTHOR_NOT_CUSTODIAL' });
        return { kind: 'publisher', publisher: candidate };
      });
      const checkVmUpdateAuthor = candidates && createVmUpdateAuthorCheck(
        new Map(candidates.map((value, index) => [String(index), value])),
      );
      const snapshot = vi.fn(async () => {});
      const enqueue = vi.fn(async () => 'job-deferred');
      await startWith({}, {
        resolveFinalizedAssertionVmPublishIntent: async (_cg: string, _n: string, opts: any) => {
          expect(opts.selectedAuthorAgentAddress).toBe(SELECTED);
          expect(opts.publisherOverride).toBeUndefined();
          return {
            contextGraphId: CG_ID,
            name: ASSERTION_NAME,
            ...(update ? { vmCurrentAssertion: 'ab'.repeat(32) } : {}),
            agentAddress: SELECTED,
            shareOperationId: 'share-deferred',
            roots: ['urn:test:deferred-root'],
            seal: {
              merkleRoot: `0x${'12'.repeat(32)}`,
              authorAddress: SELECTED,
              signature: { r: `0x${'34'.repeat(32)}`, vs: `0x${'56'.repeat(32)}` },
              schemeVersion: 1,
            },
            sealChainId: '31337',
            sealKav10Address: '0x2222222222222222222222222222222222222222',
            sealFinalizedAtIso: '2026-01-01T00:00:00.000Z',
            sealMerkleRoot: `0x${'12'.repeat(32)}`,
            intentKey: `sha256:${'cc'.repeat(32)}`,
          };
        },
        _resolveUpdateAttestationSigner: resolveSigner,
        preflightKnowledgeAssetVmPublishSnapshot: snapshot,
      }, {}, { enqueueKnowledgeAssetVmPublish: enqueue }, checkVmUpdateAuthor ? { checkVmUpdateAuthor } : null);

      const res = await post('vm/publish-async', { contextGraphId: CG_ID, selectedAuthorAgentAddress: SELECTED });
      expect(res.status).toBe(status);
      expect(resolveSigner.mock.calls).toEqual((candidates ?? []).slice(0, probes).map(wallet => [SELECTED, wallet]));
      if (status === 409) {
        expect(res.body.code).toBe('PUBLISH_AUTHOR_NOT_CUSTODIAL');
        expect(snapshot).not.toHaveBeenCalled();
        expect(enqueue).not.toHaveBeenCalled();
      } else {
        expect(res.body.agentAddress).toBe(SELECTED);
        expect(snapshot).toHaveBeenCalledOnce();
        expect(enqueue).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ agentAddress: SELECTED, shareOperationId: 'share-deferred' }),
          expect.any(Object),
        );
      }
    });

    it('create+alsoPublishVm rejects the selector in both positions, before any mutation', async () => {
      // A 400 returned AFTER creating/finalizing would be a much worse regression than no
      // 400 at all, and status-only assertions cannot tell the two apart.
      const sideEffects: string[] = [];
      await startWith({}, {
        createAssertion: async () => { sideEffects.push('create'); return {}; },
        writeAssertion: async () => { sideEffects.push('write'); return {}; },
        finalizeAssertion: async () => { sideEffects.push('finalize'); return {}; },
        promoteAssertion: async () => { sideEffects.push('promote'); return {}; },
        shareAssertionToSharedMemory: async () => { sideEffects.push('share'); return {}; },
        publishFromFinalizedAssertion: async () => { sideEffects.push('publish'); return {}; },
      });
      const topLevel = await postRoot({
        contextGraphId: CG_ID,
        name: ASSERTION_NAME,
        quads: [{ subject: 'urn:s', predicate: 'urn:p', object: '"o"' }],
        alsoPublishVm: true,
        selectedAuthorAgentAddress: SELECTED,
      });
      expect(topLevel.status).toBe(400);
      expect(topLevel.body.error).toMatch(/not accepted when creating a knowledge asset/);

      const nested = await postRoot({
        contextGraphId: CG_ID,
        name: ASSERTION_NAME,
        quads: [{ subject: 'urn:s', predicate: 'urn:p', object: '"o"' }],
        alsoPublishVm: { selectedAuthorAgentAddress: SELECTED },
      });
      expect(nested.status).toBe(400);
      expect(nested.body.error).toMatch(/not accepted when creating a knowledge asset/);
      // Refused as a request-shape error: nothing was created, finalized or published.
      expect(sideEffects).toEqual([]);
    });
  });
});
