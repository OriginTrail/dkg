// SPDX-License-Identifier: Apache-2.0
/**
 * What the routes answer to a share or a publish that waits for the nodes of
 * members on the graph's list of node ids: 409 with a code of its own, and the
 * text that names the members and the way out.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ContextGraphNodeListIncompleteError } from '@origintrail-official/dkg-agent';
import { TripleStoreAsyncLiftPublisher } from '@origintrail-official/dkg-publisher';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { createKnowledgeAssetVmPublishHandler } from '../src/daemon/lifecycle.js';
import type { RequestContext } from '../src/daemon/routes/context.js';
import { handleKnowledgeAssetsRoutes } from '../src/daemon/routes/knowledge-assets.js';
import { daemonState } from '../src/daemon/state.js';
import { classifyPromoteError, safePromoteErrorIdentity } from '../src/daemon/worker/async-promote-error-classification.js';
import { kaVmPublishRequest, stageKnowledgeAssetShareSnapshot } from '../../../scripts/testing/ka-vm-publish.js';
import { withDurableShareOwner } from './_helpers/durable-share-owner.js';
import { requestAuthentication } from './_helpers/request-authentication.js';

const CODE = 'CONTEXT_GRAPH_NODE_LIST_INCOMPLETE';
const MEMBERS = [`0x${'11'.repeat(20)}`, `0x${'22'.repeat(20)}`];
const incomplete = () => new ContextGraphNodeListIncompleteError({
  contextGraphId: 'cg-1', graph: 'Private context graph', member: 'DKG agent', agentAddresses: MEMBERS,
});
const stores: OxigraphStore[] = [];
afterEach(async () => {
  daemonState.promoteWorkerAvailable = false;
  await Promise.all(stores.splice(0).map((store) => store.close()));
});

async function post(rawPath: string, body: object, agentParts: object): Promise<{ status: number; body: any }> {
  const answer = { status: 0, body: '' };
  const res = {
    writeHead(status: number) { answer.status = status; return res; },
    end(text?: string) { answer.body = text ?? ''; },
  };
  const agent = withDurableShareOwner({
    probeContextGraphWritePreflight: async () => ({
      storeAvailable: true, exists: true, hasLocalContent: true, declarationFound: true, accessPolicy: 'public', callerAuthorized: true,
    }),
    ...agentParts,
  }, stores);
  const url = new URL(`http://127.0.0.1${rawPath}`);
  await handleKnowledgeAssetsRoutes({
    url, path: url.pathname, res, agent, authentication: requestAuthentication({ kind: 'anonymous' }),
    req: { method: 'POST', url: rawPath, __dkgPrebufferedBody: Buffer.from(JSON.stringify({ contextGraphId: 'cg-1', ...body })) },
  } as unknown as RequestContext);
  return { status: answer.status, body: JSON.parse(answer.body) };
}

describe('a share or publish while members have no node on the graph\'s list', () => {
  it('is answered with 409, the code, every member and the way out on the share route', async () => {
    const { status, body } = await post('/api/knowledge-assets/report/swm/share', {}, {
      assertion: { promote: async () => { throw incomplete(); } },
    });
    expect(status).toBe(409);
    expect(body).toMatchObject({ code: CODE });
    for (const member of MEMBERS) expect(body.error).toContain(member);
    expect(body.error).toContain('POST /api/context-graph/invite');
  });

  it('is reported with the same code when an asset is created and shared at once', async () => {
    const { status, body } = await post('/api/knowledge-assets', {
      name: 'report', alsoShareSwm: true, quads: [{ subject: 'urn:s', predicate: 'urn:p', object: '"value"' }],
    }, {
      assertion: {
        history: async () => null, create: async () => 'urn:assertion', write: async () => {},
        finalize: async () => ({ merkleRoot: new Uint8Array(32), authorAddress: MEMBERS[0] }),
        promote: async () => { throw incomplete(); },
      },
    });
    expect(status).toBe(207);
    expect(body.errors).toMatchObject([{ phase: 'swm-share', code: CODE, error: expect.stringContaining(MEMBERS[1]!) }]);
  });

  it('is reported with the same code when an asset is created, shared and published at once', async () => {
    const { status, body } = await post('/api/knowledge-assets', {
      name: 'report', alsoShareSwm: true, alsoPublishVm: true, quads: [{ subject: 'urn:s', predicate: 'urn:p', object: '"value"' }],
    }, {
      assertion: {
        history: async () => null, create: async () => 'urn:assertion', write: async () => {},
        finalize: async () => ({ merkleRoot: new Uint8Array(32), authorAddress: MEMBERS[0] }),
        promote: async () => ({ promotedCount: 1, sealed: true, publishReady: true, shareOperationId: 'share-1' }),
      },
      publishFromFinalizedAssertion: async () => { throw incomplete(); },
    });
    expect(status).toBe(207);
    expect(body.errors).toMatchObject([{ phase: 'vm-publish', code: CODE, error: expect.stringContaining(MEMBERS[1]!) }]);
  });

  it.each([
    ['409 with the code', incomplete, 409, CODE],
    ['500 for any other failure, as before', () => new Error('execution reverted'), 500, undefined],
  ])('is answered with %s on the publish route', async (_what, failure, status, code) => {
    const answer = await post('/api/knowledge-assets/report/vm/publish', {}, {
      publishFromFinalizedAssertion: vi.fn(async () => { throw failure(); }),
    });
    expect(answer.status, JSON.stringify(answer.body)).toBe(status);
    expect(answer.body.code).toBe(code);
  });

  it('ends a queued publish for good, and a new request starts over', async () => {
    const store = new OxigraphStore();
    stores.push(store);
    let now = 1_000;
    let tries = 0;
    const { execute } = createKnowledgeAssetVmPublishHandler({
      async publishQueuedKnowledgeAssetVmPublish() { tries += 1; throw incomplete(); },
    } as any);
    const publisher = new TripleStoreAsyncLiftPublisher(store, {
      now: () => now, idGenerator: () => `job-${now}`, knowledgeAssetVmPublishHandler: { execute },
    });
    await stageKnowledgeAssetShareSnapshot({ store });
    await publisher.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest());
    const job = await publisher.processNext('wallet-1');
    for (let day = 0; day < 3; day += 1) {
      now += 24 * 60 * 60 * 1_000;
      await publisher.processNext('wallet-1');
    }
    expect(tries, 'the queue does not try it again by itself').toBe(1);
    expect(job).toMatchObject({
      status: 'failed',
      failure: { code: 'authority_forbidden', failedFromState: 'validated', retryable: false, resolution: 'fail_job' },
    });
    for (const member of MEMBERS) expect(job?.failure?.message).toContain(member);
    expect(job?.failure?.message).toContain('This job has ended. When the reason is gone, queue the publish again.');
    expect(job?.broadcast).toBeUndefined();
    expect(await publisher.retry(), 'a request to retry failed jobs leaves it, too').toBe(0);
    const requested = await publisher.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest());
    expect((await publisher.processNext('wallet-1'))?.jobId).toBe(requested);
    expect(tries).toBe(2);
  });

  it('ends a queued share for good, with its name and code in the log', () => {
    expect(classifyPromoteError(incomplete())).toEqual({ classification: 'fatal', retryable: false });
    expect(safePromoteErrorIdentity(incomplete(), 'name')).toBe('ContextGraphNodeListIncompleteError');
    expect(safePromoteErrorIdentity(incomplete(), 'code')).toBe(CODE);
  });
});
