/**
 * GH#3044 — a synchronous publish to a private graph whose recipient
 * authority would not hold still answers a retryable 503, as a share does,
 * instead of a generic 500. The publish has already read it again within its
 * bound; the failure is raised before anything is signed or sent.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import { handleKnowledgeAssetsRoutes } from '../src/daemon/routes/knowledge-assets.js';
import {
  createContextGraphAuthorityError,
  createRecipientAuthorityChangedError,
} from '../../agent/src/internal/context-graph-authority/context-graph-authority.js';
import { LiftJobPendingChainProofError } from '@origintrail-official/dkg-publisher';
import { requestAuthentication } from './_helpers/request-authentication.js';
import { ApiClient } from '../src/api-client.js';

const CG_ID = 'publish-authority-cg';
const ASSERTION_NAME = 'private-asset';

describe('POST /api/knowledge-assets/:name/vm/publish — a briefly unavailable graph authority', () => {
  let server: Server | undefined;
  let baseUrl: string;

  afterEach(async () => {
    vi.restoreAllMocks();
    if (server) {
      await new Promise<void>((resolve, reject) => {
        server!.close((err) => (err ? reject(err) : resolve()));
      });
      server = undefined;
    }
  });

  async function startWithPublishFailure(failure: unknown) {
    return startWithPublish(async () => { throw failure; });
  }

  async function startWithPublish(publish: (...args: any[]) => Promise<any>) {
    const agent = {
      async listContextGraphs() {
        return [{ id: CG_ID, uri: `did:dkg:context-graph:${CG_ID}`, name: CG_ID, subscribed: true, synced: true }];
      },
      async contextGraphExists(cgId: string) {
        return cgId === CG_ID;
      },
      resolveAgentByToken: () => undefined,
      publishFromFinalizedAssertion: publish,
      ensureRegisteredForPublish: vi.fn(async () => undefined),
    };
    server = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      try {
        await handleKnowledgeAssetsRoutes({
          req, res, agent,
          publisherControl: {}, publisherRuntime: null, config: {}, startedAt: Date.now(),
          dashDb: { insertNotification: () => 1 }, opWallets: {}, network: {}, tracker: {}, memoryManager: {},
          bridgeAuthToken: undefined, nodeVersion: 'test', nodeCommit: 'test',
          catchupTracker: { jobs: new Map(), latestByContextGraph: new Map() },
          extractionRegistry: {}, fileStore: {}, extractionStatus: new Map(), assertionImportLocks: new Map(),
          vectorStore: {}, embeddingProvider: null, validTokens: new Set(), apiHost: '127.0.0.1', apiPortRef: { value: 0 },
          url, path: url.pathname, requestAgentAddress: 'did:dkg:agent:test',
          authentication: requestAuthentication({ kind: 'anonymous' }),
          emitMemoryGraphChanged: () => {}, emitNotification: () => {},
        } as any);
        if (!res.writableEnded) { res.statusCode = 404; res.end(); }
      } catch (err: any) {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: `Unhandled: ${err?.message ?? err}` }));
      }
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const addr = server!.address();
    if (!addr || typeof addr === 'string') throw new Error('server did not bind');
    baseUrl = `http://127.0.0.1:${addr.port}`;
    return agent;
  }

  async function postPublish() {
    const res = await fetch(`${baseUrl}/api/knowledge-assets/${ASSERTION_NAME}/vm/publish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ contextGraphId: CG_ID }),
    });
    return { status: res.status, retryAfter: res.headers.get('retry-after'), body: await res.json().catch(() => null) };
  }

  function daemonEvents(stderr: { mock: { calls: unknown[][] } }): Array<Record<string, unknown>> {
    return stderr.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.startsWith('[DKG-Daemon] '))
      .map((line) => JSON.parse(line.slice('[DKG-Daemon] '.length)));
  }

  it('answers 503 when the registration before the first publish could not look the name up', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const publish = vi.fn(async () => {
      throw Object.assign(new Error('context graph is not registered on-chain'), { code: 'CG_NOT_REGISTERED' });
    });
    const agent = await startWithPublish(publish);
    agent.ensureRegisteredForPublish.mockRejectedValueOnce(createContextGraphAuthorityError(
      'Could not check on chain, so nothing was sent.', { reason: 'chain-name-binding-unavailable' },
    ));

    const { status, retryAfter, body } = await postPublish();

    expect(status).toBe(503);
    expect(retryAfter).toBe('1');
    expect(body).toMatchObject({ code: 'CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE', retryable: true });
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it('answers 400 and publishes nothing when somebody else has registered the name', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const publish = vi.fn(async () => {
      throw Object.assign(new Error('context graph is not registered on-chain'), { code: 'CG_NOT_REGISTERED' });
    });
    const agent = await startWithPublish(publish);
    agent.ensureRegisteredForPublish.mockRejectedValueOnce(
      Object.assign(new Error('Its name is on chain as 7.'), { code: 'CONTEXT_GRAPH_NAME_TAKEN' }),
    );

    const { status, body } = await postPublish();

    expect(status).toBe(400);
    expect(body).toEqual({ code: 'CONTEXT_GRAPH_NAME_TAKEN', error: expect.stringContaining('Its name is on chain as 7.') });
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it('answers a retryable 503 with Retry-After when the authority moved while recipient keys resolved', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    await startWithPublishFailure(createRecipientAuthorityChangedError(CG_ID, 'revision-moved'));

    const res = await postPublish();
    expect(res.status).toBe(503);
    expect(res.retryAfter).toBe('1');
    expect(res.body).toEqual({
      code: 'CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE',
      error: `Context graph "${CG_ID}" private authority changed while recipient keys were resolving`,
      retryable: true,
    });
    expect(daemonEvents(stderr)).toContainEqual({
      event: 'knowledge_asset_publish_authority_unavailable',
      code: 'CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE',
      causeReason: 'chain-participant-authority-unavailable',
      causeSite: 'revision-moved',
      contextGraphId: CG_ID,
      name: ASSERTION_NAME,
    });
  });

  it('answers the 503 for any authority outage that heals on its own, without an endpoint in the text', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    await startWithPublishFailure(Object.assign(createContextGraphAuthorityError(
      `Context graph "${CG_ID}" access policy read via https://rpc.internal.example timed out`,
      { reason: 'chain-access-policy-timeout' },
    ), { site: 'not-a-site' }));

    const res = await postPublish();
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ code: 'CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE', retryable: true });
    expect(res.body.error).toBe(`Context graph "${CG_ID}" access policy read via [rpc] timed out`);
    const [event] = daemonEvents(stderr).filter((logged) => logged.event === 'knowledge_asset_publish_authority_unavailable');
    expect(event).toMatchObject({ causeReason: 'chain-access-policy-timeout' });
    expect(event).not.toHaveProperty('causeSite');
  });

  it.each([42, { endpoint: 'https://rpc.internal.example/secret' }, null, undefined])(
    'accepts a serialized marker with a non-string message (%j)', async message => {
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      await startWithPublishFailure({
        code: 'CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE', reason: 'chain-access-policy-timeout',
        message, site: { privateDiagnostic: 'do not serialize' },
      });
      const res = await postPublish();
      expect(res).toEqual({ status: 503, retryAfter: '1', body: {
        code: 'CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE',
        error: 'Context graph authority is temporarily unavailable', retryable: true,
      } });
      const [event] = daemonEvents(stderr).filter(logged => logged.event === 'knowledge_asset_publish_authority_unavailable');
      expect(event).not.toHaveProperty('causeSite');
    },
  );

  it('ignores unreadable optional diagnostics on an otherwise valid authority marker', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const marker = { code: 'CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE', reason: 'chain-access-policy-timeout' };
    for (const field of ['message', 'site']) Object.defineProperty(marker, field, {
      get() { throw new Error('unreadable diagnostic'); },
    });
    await startWithPublishFailure(marker);
    const res = await postPublish();
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ code: marker.code, error: 'Context graph authority is temporarily unavailable', retryable: true });
  });

  it('uses the typed authority reason even when its text resembles a publish precondition', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    await startWithPublishFailure({ code: 'CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE',
      reason: 'chain-access-policy-timeout', message: 'Authority is not finalized yet', site: 'revision-moved' });
    const res = await postPublish();
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ code: 'CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE', retryable: true });
  });

  it.each(['throwing diagnostic', 'precondition-like text'])(
    'classifies authority errors after automatic registration with %s', async diagnostic => {
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      const marker = { code: 'CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE',
        reason: 'chain-access-policy-timeout', message: 'Authority is not finalized yet' };
      if (diagnostic === 'throwing diagnostic') Object.defineProperty(marker, 'message', {
        get() { throw new Error('unreadable diagnostic'); },
      });
      const publish = vi.fn()
        .mockRejectedValueOnce(Object.assign(new Error('Graph requires registration'), { code: 'CG_NOT_REGISTERED' }))
        .mockRejectedValueOnce(marker);
      const agent = await startWithPublish(publish);

      const res = await postPublish();
      expect(res).toEqual({ status: 503, retryAfter: '1', body: {
        code: marker.code, retryable: true,
        error: diagnostic === 'throwing diagnostic'
          ? 'Context graph authority is temporarily unavailable' : 'Authority is not finalized yet',
      } });
      expect(agent.ensureRegisteredForPublish).toHaveBeenCalledExactlyOnceWith(CG_ID, {
        callerAgentAddress: 'did:dkg:agent:test',
      });
      expect(publish).toHaveBeenCalledTimes(2);
      expect(publish.mock.calls[1]).toEqual(publish.mock.calls[0]);
      expect(daemonEvents(stderr)).toContainEqual(expect.objectContaining({
        event: 'knowledge_asset_publish_authority_unavailable',
        causeReason: 'chain-access-policy-timeout', contextGraphId: CG_ID, name: ASSERTION_NAME,
      }));
    },
  );

  it('answers a publish that Shared Memory still held back with a 503 that says what to do', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const cause = 'RFC-64 legacy SWM boundary retirement is in progress; retry promotion '
      + '(fence raised by receiver-lease on the graph, up 30124 ms)';
    const publish = vi.fn(async () => {
      throw Object.assign(new Error(cause), { code: 'RFC64_LEGACY_SWM_BOUNDARY_RETIREMENT_IN_PROGRESS' });
    });
    await startWithPublish(publish);

    const res = await postPublish();
    expect(res).toEqual({ status: 503, retryAfter: '5', body: {
      code: 'RFC64_LEGACY_SWM_BOUNDARY_RETIREMENT_IN_PROGRESS',
      error: 'The node is still applying earlier changes to Shared Memory, so this publish has not started '
        + 'and nothing was sent to the chain for it. Send the same publish again.',
      retryable: true,
    } });
    expect(publish).toHaveBeenCalledTimes(1);
    expect(daemonEvents(stderr)).toContainEqual({
      event: 'knowledge_asset_publish_staging_fenced',
      code: 'RFC64_LEGACY_SWM_BOUNDARY_RETIREMENT_IN_PROGRESS',
      cause, contextGraphId: CG_ID, name: ASSERTION_NAME,
    });
  });

  it('asks for another try while the node publishes other content of the asset', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const error = 'This node is publishing did:dkg:x right now. No second transaction was sent.';
    await startWithPublish(vi.fn(async () => {
      throw Object.assign(new Error(error), { code: 'KNOWLEDGE_ASSET_PUBLISH_IN_PROGRESS' });
    }));
    expect(await postPublish()).toEqual({ status: 503, retryAfter: '5', body: {
      code: 'KNOWLEDGE_ASSET_PUBLISH_IN_PROGRESS', error, retryable: true,
    } });
  });

  it.each([true, false])('names the queued job whose transaction is open (retryable: %s)', async (retryable) => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    await startWithPublish(vi.fn(async () => {
      throw new LiftJobPendingChainProofError('The queued publish job-1 has sent a transaction.', 'job-1', retryable);
    }));
    expect(await postPublish()).toEqual({ status: 503, retryAfter: retryable ? '5' : null, body: {
      code: 'LIFT_JOB_PENDING_CHAIN_PROOF', error: 'The queued publish job-1 has sent a transaction.', retryable, existingJobId: 'job-1',
    } });
  });

  it('says that a repeat publishes the newer content when the publish gave way to a share', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    await startWithPublish(vi.fn(async () => {
      throw Object.assign(new Error('shared again'), {
        code: 'RFC64_LEGACY_SWM_BOUNDARY_RETIREMENT_IN_PROGRESS', sharedDuringWait: true,
      });
    }));
    expect(await postPublish()).toEqual({ status: 503, retryAfter: '5', body: {
      code: 'RFC64_LEGACY_SWM_BOUNDARY_RETIREMENT_IN_PROGRESS',
      error: 'The asset was shared again while this publish waited for the node, so this publish has not started '
        + 'and nothing was sent to the chain for it. Send the same publish again to publish the newer content.',
      retryable: true,
    } });
  });

  it('keeps an authority failure that needs a change a server error', async () => {
    await startWithPublishFailure(createContextGraphAuthorityError(
      `Context graph "${CG_ID}" participant authority is invalid`,
      { reason: 'chain-participant-authority-invalid' },
    ));

    const res = await postPublish();
    expect(res.status).toBe(500);
    expect(res.retryAfter).toBeNull();
    expect(res.body).toEqual({ error: `Context graph "${CG_ID}" participant authority is invalid` });
  });

  it('the real client retries the real route on pre-submit authority failure, keeping the same asset', async () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const submitted: string[] = [];
    const publish = vi.fn(async (_graph: string, name: string) => {
      if (publish.mock.calls.length === 1) throw createRecipientAuthorityChangedError(CG_ID, 'revision-moved');
      submitted.push(name);
      return { kaId: '42', status: 'confirmed', onChainResult: { txHash: '0xreceipt', blockNumber: 1 } };
    });
    await startWithPublish(publish);
    const result = await new ApiClient(baseUrl).knowledgeAssetPublish(CG_ID, ASSERTION_NAME);
    expect(result).toMatchObject({ kaId: '42', txHash: '0xreceipt' });
    expect(publish).toHaveBeenCalledTimes(2);
    expect(publish.mock.calls.map(([graph, name]) => [graph, name])).toEqual([
      [CG_ID, ASSERTION_NAME], [CG_ID, ASSERTION_NAME],
    ]);
    expect(submitted).toEqual([ASSERTION_NAME]);
  });

  it.each(['receipt lookup failed', 'CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE'])('does not repeat a submitted publish after %s', async code => {
    const submitted: string[] = [];
    const publish = vi.fn(async (_graph: string, name: string) => {
      submitted.push(name);
      // A later read/receipt error gives no evidence that another submission is safe.
      throw Object.assign(new Error(code), { code, retryable: true });
    });
    await startWithPublish(publish);
    await expect(new ApiClient(baseUrl).knowledgeAssetPublish(CG_ID, ASSERTION_NAME)).rejects.toThrow(code);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(submitted).toEqual([ASSERTION_NAME]);
  });
});
