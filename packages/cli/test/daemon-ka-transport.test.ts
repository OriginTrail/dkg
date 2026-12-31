// SPDX-License-Identifier: Apache-2.0
// Route-level coverage of the chain-RPC transport-status mapping on the named
// KA VM publish catch (#1329 review). This route has its own catch with
// route-specific branches BEFORE the shared classifyChainRpcTransportStatus
// call, so a route regression would not be caught by the helper unit test alone.
// Driven in-process via handleKnowledgeAssetsRoutes with a stub agent — no
// daemon / storage / native deps.
import { afterEach, describe, it, expect, vi } from 'vitest';
vi.mock('@origintrail-official/dkg-publisher', () => import('../../publisher/src/index.js'));
import { ChainRpcTransportError } from '@origintrail-official/dkg-chain';
import {
  StoreOperationTimeoutError,
  StoreSchedulerBusyError,
} from '@origintrail-official/dkg-storage';
import { classifyExactSwmGraphReplaceFailure } from '../../publisher/test/_helpers/promote-replay-safety.js';
import { handleKnowledgeAssetsRoutes } from '../src/daemon/routes/knowledge-assets.js';
import { handleMemoryRoutes } from '../src/daemon/routes/memory.js';
import type { RequestContext } from '../src/daemon/routes/context.js';
import { requestAuthentication } from './_helpers/request-authentication.js';

import { withDurableShareOwner } from './_helpers/durable-share-owner.js';
import { daemonState } from '../src/daemon/state.js';
import type { OxigraphStore } from '@origintrail-official/dkg-storage';
const shareStores: OxigraphStore[] = [];
afterEach(async () => {
  daemonState.promoteWorkerAvailable = false;
  await Promise.all(shareStores.splice(0).map(store => store.close()));
});

function fakeRes() {
  const res: any = { statusCode: 0, body: '', headers: {} };
  res.writeHead = (status: number, headers?: any) => { res.statusCode = status; if (headers) Object.assign(res.headers, headers); return res; };
  res.setHeader = (k: string, v: any) => { res.headers[k] = v; };
  res.getHeader = (k: string) => res.headers[k];
  res.end = (body?: string) => { if (body !== undefined) res.body = body; };
  return res;
}

function runKaCtx(
  method: string,
  rawPath: string,
  agent: any,
  body?: unknown,
  ctxOverrides: Partial<RequestContext> = {},
) {
  const res = fakeRes();
  const req: any = { method, url: rawPath };
  if (body !== undefined) req.__dkgPrebufferedBody = Buffer.from(JSON.stringify(body));
  const url = new URL(`http://127.0.0.1${rawPath}`);
  const tokenAgentAddress = ctxOverrides.requestToken
    ? agent.resolveAgentByToken?.(ctxOverrides.requestToken)
    : undefined;
  const ctx = {
    req,
    res,
    agent,
    path: url.pathname,
    url,
    authentication: tokenAgentAddress
      ? requestAuthentication({ kind: 'agent', agentAddress: tokenAgentAddress })
      : requestAuthentication({ kind: 'anonymous' }),
    ...ctxOverrides,
  } as unknown as RequestContext;
  return { res, done: handleKnowledgeAssetsRoutes(ctx) };
}

function runMemoryCtx(method: string, rawPath: string, agent: any, body?: unknown) {
  const res = fakeRes();
  const req: any = { method, url: rawPath };
  if (body !== undefined) req.__dkgPrebufferedBody = Buffer.from(JSON.stringify(body));
  const url = new URL(`http://127.0.0.1${rawPath}`);
  const ctx = {
    req, res, agent, path: url.pathname, url,
    authentication: requestAuthentication({ kind: 'anonymous' }),
  } as unknown as RequestContext;
  return { res, done: handleMemoryRoutes(ctx) };
}

// A write-preflight probe that fast-accepts a public, locally-writable CG, so
// resolveRequiredWriteContextGraphId returns the id without listContextGraphs.
// `storeAvailable: true` is the required store-availability discriminant — a
// healthy store answered every read, so its facts below are definitive and the
// fast-accept predicate trusts them.
const ACCEPT_PROBE = {
  storeAvailable: true,
  exists: true,
  hasLocalContent: true,
  declarationFound: true,
  accessPolicy: 'public',
  callerAuthorized: true,
};
function publishAgent(extra: Record<string, unknown>) {
  return withDurableShareOwner({ probeContextGraphWritePreflight: async () => ACCEPT_PROBE, ...extra }, shareStores);
}

const STORE_FAILURE_CASES = [
  {
    label: 'store timeout',
    makeError: (operation: string) => new StoreOperationTimeoutError({
      backend: 'oxigraph-server',
      operation,
      timeoutMs: 30_000,
    }),
    code: 'STORE_OPERATION_TIMEOUT',
    outcome: 'indeterminate',
  },
  {
    label: 'scheduler pressure',
    makeError: (operation: string) => new StoreSchedulerBusyError(
      'queue_wait_timeout',
      'normal',
      operation,
    ),
    code: 'STORE_SCHEDULER_BUSY',
    outcome: 'not_started',
  },
] as const;

function expectStoreUnavailableResponse(
  res: ReturnType<typeof fakeRes>,
  expected: { code: string; outcome: string; retryable?: boolean },
): void {
  expect(res.statusCode).toBe(503);
  expect(res.headers['Retry-After']).toBe('1');
  expect(JSON.parse(res.body)).toMatchObject({
    code: expected.code,
    retryable: expected.retryable ?? true,
    outcome: expected.outcome,
  });
}
function exhaustion() {
  const e: any = new Error(
    'publish transaction preparation failed on all configured RPC endpoints ' +
    '(https://rpc.example/v2/SECRETKEY, https://backup.example): boom',
  );
  e.code = 'RPC_ENDPOINTS_EXHAUSTED';
  e.rpcUrls = ['https://rpc.example/v2/SECRETKEY', 'https://backup.example'];
  return e;
}
function timeoutErr() {
  // The adapter throws a ChainRpcTransportError instance for a receipt-wait
  // timeout; the guard recognises TIMEOUT via the instance, not a bare code.
  return new ChainRpcTransportError('RPC_TIMEOUT', 'tx 0xabc timed out waiting for a receipt after 180000ms');
}

const FAILED_VERIFY_RESULT = {
  ok: false,
  expectedRoot: `0x${'11'.repeat(32)}`,
  actualRoot: `0x${'22'.repeat(32)}`,
  leafCount: 1,
  reason: 'root-mismatch',
};

function batchRejectionAgent(extra: Record<string, unknown> = {}) {
  const calls: Array<{ op: string; opts?: unknown }> = [];
  const agent = publishAgent({
    assertion: {
      create: async (_contextGraphId: string, _name: string, opts?: unknown) => {
        calls.push({ op: 'create', opts });
      },
      write: async (_contextGraphId: string, _name: string, _quads: unknown[], opts?: unknown) => {
        calls.push({ op: 'write', opts });
      },
      finalize: async (_contextGraphId: string, _name: string, opts?: unknown) => {
        calls.push({ op: 'finalize', opts });
      },
      promote: async (_contextGraphId: string, _name: string, opts?: unknown) => {
        calls.push({ op: 'promote', opts });
        return { shareOperationId: 'share-op-1', promotedCount: 8 };
      },
    },
    ...extra,
  });
  return { agent, calls };
}

describe('knowledge-assets publish routes — transport-status mapping (#1329)', () => {
  it('uses the locked create disposition when sealing wins after the pre-read', async () => {
    let historyCalls = 0;
    const agent = publishAgent({
      assertion: {
        history: async () => (++historyCalls === 1 ? null : { status: 'wm-sealed' }),
        create: async (_cg: string, _name: string, opts: any) => {
          opts.onDisposition('sealed-noop');
          return 'urn:test:sealed-assertion';
        },
      },
    });
    const { res, done } = runKaCtx('POST', '/api/knowledge-assets', agent, {
      contextGraphId: 'cg-1', name: 'concurrently-sealed',
    });

    await done;
    expect(res.statusCode).toBe(201);
    expect(JSON.parse(res.body)).toMatchObject({
      assertionUri: 'urn:test:sealed-assertion',
      alreadyExists: true,
      status: 'wm-sealed',
    });
    expect(historyCalls).toBe(2);
  });

  it('answers draft-open when the create opened a draft under a name that still had an older status', async () => {
    const agent = publishAgent({
      assertion: {
        history: async () => ({ status: 'wm-sealed' }),
        create: async (_cg: string, _name: string, opts: any) => {
          opts.onDisposition('created');
          return 'urn:test:reopened-assertion';
        },
      },
    });
    const { res, done } = runKaCtx('POST', '/api/knowledge-assets', agent, {
      contextGraphId: 'cg-1', name: 'half-freed',
    });

    await done;
    expect(res.statusCode).toBe(201);
    expect(JSON.parse(res.body)).toMatchObject({ assertionUri: 'urn:test:reopened-assertion', status: 'draft-open' });
  });

  it('fails closed when a concurrent sealed no-op cannot be read back', async () => {
    const agent = publishAgent({
      assertion: {
        history: async () => null,
        create: async (_cg: string, _name: string, opts: any) => {
          opts.onDisposition('sealed-noop');
          return 'urn:test:sealed-assertion';
        },
      },
    });
    const { res, done } = runKaCtx('POST', '/api/knowledge-assets', agent, {
      contextGraphId: 'cg-1', name: 'unreadable-concurrent-seal',
    });

    await done;
    expect(res.statusCode).toBe(500);
    expect(JSON.parse(res.body).error).toContain('was not readable as sealed');
  });

  it('maps create recovery and sealed-write guards to actionable conflicts', async () => {
    const recoveryError = Object.assign(new Error('resume interrupted sharing'), {
      code: 'KA_PROMOTE_RECOVERY_REQUIRED',
    });
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const createAgent = publishAgent({
        assertion: {
          history: async () => null,
          create: async () => { throw recoveryError; },
        },
      });
      const create = runKaCtx('POST', '/api/knowledge-assets', createAgent, {
        contextGraphId: 'cg-1', name: 'interrupted-share',
      });
      await create.done;
      expect(create.res.statusCode).toBe(409);
      expect(JSON.parse(create.res.body)).toMatchObject({
        code: 'KA_PROMOTE_RECOVERY_REQUIRED',
        retryAction: 'resume_existing_knowledge_asset',
        retryKnowledgeAssetName: 'interrupted-share',
      });
      expect(stderr).toHaveBeenCalled();
    } finally {
      stderr.mockRestore();
    }

    const sealedError = Object.assign(new Error('already finalized'), {
      code: 'KA_ASSERTION_ALREADY_FINALIZED',
    });
    const writeAgent = publishAgent({
      assertion: {
        history: async () => ({ status: 'wm-sealed' }),
        write: async () => { throw sealedError; },
      },
    });
    const write = runKaCtx(
      'POST',
      '/api/knowledge-assets/sealed/wm/write',
      writeAgent,
      {
        contextGraphId: 'cg-1',
        quads: [{ subject: 'http://s', predicate: 'http://p', object: '"o"' }],
      },
    );
    await write.done;
    expect(write.res.statusCode).toBe(409);
    expect(JSON.parse(write.res.body).code).toBe('KA_ASSERTION_ALREADY_FINALIZED');
  });

  it('does not serve KA batch-rejection endpoints from memory routes', async () => {
    const { res, done } = runMemoryCtx(
      'POST',
      '/api/knowledge-assets/batch-rejections/report',
      { resolveAgentByToken: () => undefined },
      { contextGraphId: 'cg-1', verifyResult: { ok: false } },
    );
    await done;
    expect(res.statusCode).toBe(0);
    expect(res.body).toBe('');
  });

  describe('POST /api/knowledge-assets/publish (removed)', () => {
    it('→ 404 without invoking agent.publish', async () => {
      let called = false;
      const agent = publishAgent({ publish: async () => { called = true; } });
      const { res, done } = runKaCtx('POST', '/api/knowledge-assets/publish', agent, { contextGraphId: 'cg-1', quads: [] });
      await done;
      expect(res.statusCode).toBe(404);
      expect(JSON.parse(res.body).code).toBe('DIRECT_PUBLISH_ROUTE_REMOVED');
      expect(called).toBe(false);
    });
  });

  describe.each(STORE_FAILURE_CASES)('$label route mapping', ({ makeError, code, outcome }) => {
    it('maps the create catch boundary to the shared retryable 503 contract', async () => {
      const agent = publishAgent({
        assertion: {
          history: async () => null,
          create: async () => { throw makeError('create'); },
        },
      });
      const { res, done } = runKaCtx(
        'POST',
        '/api/knowledge-assets',
        agent,
        { contextGraphId: 'cg-1', name: 'timeout-create' },
      );

      await done;
      expectStoreUnavailableResponse(res, { code, outcome });
    });

    it('maps the WM mutation catch boundary to the shared retryable 503 contract', async () => {
      const agent = publishAgent({
        assertion: {
          history: async () => ({ state: 'draft-open' }),
          write: async () => { throw makeError('write'); },
        },
      });
      const { res, done } = runKaCtx(
        'POST',
        '/api/knowledge-assets/timeout-write/wm/write',
        agent,
        {
          contextGraphId: 'cg-1',
          quads: [{ subject: 'http://s', predicate: 'http://p', object: '"o"' }],
        },
      );

      await done;
      expectStoreUnavailableResponse(res, { code, outcome });
    });

    it('maps the VM publish catch boundary to the shared retryable 503 contract', async () => {
      const agent = publishAgent({
        publishFromFinalizedAssertion: async () => { throw makeError('publish'); },
      });
      const { res, done } = runKaCtx(
        'POST',
        '/api/knowledge-assets/timeout-publish/vm/publish',
        agent,
        { contextGraphId: 'cg-1' },
      );

      await done;
      expectStoreUnavailableResponse(res, { code, outcome });
    });

    it('preserves partial-create context when the optional SWM tail is unavailable', async () => {
      const agent = publishAgent({
        assertion: {
          history: async () => null,
          create: async () => {},
          write: async () => {},
          finalize: async () => ({
            merkleRoot: new Uint8Array(32),
            authorAddress: '0x0000000000000000000000000000000000000001',
          }),
          promote: async () => { throw makeError('promote'); },
        },
      });
      const { res, done } = runKaCtx(
        'POST',
        '/api/knowledge-assets',
        agent,
        {
          contextGraphId: 'cg-1',
          name: 'partial-swm',
          quads: [{ subject: 'http://s', predicate: 'http://p', object: '"o"' }],
          alsoShareSwm: true,
        },
      );

      await done;
      expectStoreUnavailableResponse(res, { code, outcome, retryable: outcome !== 'indeterminate' });
      if (outcome === 'indeterminate') expect(JSON.parse(res.body)).toMatchObject({ recoveryState: 'inspection-required', recoveryJobId: expect.any(String) });
      expect(JSON.parse(res.body)).toMatchObject({
        created: true,
        name: 'partial-swm',
        status: 'wm-sealed',
        phase: 'swm-share',
        retryAction: 'retry_same_knowledge_asset',
        retryKnowledgeAssetName: 'partial-swm',
      });
    });

    it('preserves partial-create context when the optional VM tail is unavailable', async () => {
      const agent = publishAgent({
        assertion: {
          history: async () => null,
          create: async () => {},
          write: async () => {},
          finalize: async () => ({
            merkleRoot: new Uint8Array(32),
            authorAddress: '0x0000000000000000000000000000000000000001',
          }),
        },
        publishFromFinalizedAssertion: async () => { throw makeError('publish'); },
      });
      const { res, done } = runKaCtx(
        'POST',
        '/api/knowledge-assets',
        agent,
        {
          contextGraphId: 'cg-1',
          name: 'partial-vm',
          quads: [{ subject: 'http://s', predicate: 'http://p', object: '"o"' }],
          alsoPublishVm: true,
        },
      );

      await done;
      expectStoreUnavailableResponse(res, { code, outcome });
      expect(JSON.parse(res.body)).toMatchObject({
        created: true,
        name: 'partial-vm',
        status: 'wm-sealed',
        phase: 'vm-publish',
        retryAction: 'retry_same_knowledge_asset',
        retryKnowledgeAssetName: 'partial-vm',
      });
    });
  });

  it.each([true, false])('includes confirmed PCA attribution next to the cost on an atomic create and publish (readable=%s)', async readable => {
    const signerWallet = '0x0000000000000000000000000000000000000001';
    const publishAttribution = {
      signerWallet, signerNodeIdentityId: '11', publisherNodeIdentityId: '11', pcaAccountId: '77',
      pcaPrimaryNode: '22', allocationNode: '22', allocationStatus: 'designated', publisherDiffersFromPrimary: true,
    };
    const convictionCostCovered = {
      accountId: 77n, epoch: 9, baseCost: 1000n, discountedCost: 700n, drawnFromEpoch: 500n, drawnFromTopUp: 200n,
    };
    const onChainResult = { txHash: '0xabc', convictionCostCovered };
    const asked: unknown[] = [];
    let recorded = false;
    const agent = publishAgent({
      assertion: {
        history: async () => null,
        create: async () => {},
        write: async () => {},
        finalize: async () => ({ merkleRoot: new Uint8Array(32), authorAddress: signerWallet }),
      },
      publishFromFinalizedAssertion: async () => { recorded = true; return { status: 'confirmed', kaId: '42', onChainResult }; },
      chain: { readPublishAttribution: async (result: unknown) => {
        asked.push([recorded, result]);
        if (!readable) throw new Error('no endpoint');
        return publishAttribution;
      } },
    });
    const { res, done } = runKaCtx('POST', '/api/knowledge-assets', agent, {
      contextGraphId: 'cg-1', name: 'funded', alsoPublishVm: true,
      quads: [{ subject: 'http://s', predicate: 'http://p', object: '"o"' }],
    });
    await done;
    expect(res.statusCode).toBe(201);
    const body = JSON.parse(res.body);
    expect(body).toMatchObject({ status: 'vm-confirmed', txHash: '0xabc', convictionCostCovered: { accountId: '77', discountedCost: '700' } });
    expect(body.publishAttribution).toEqual(readable ? publishAttribution : undefined);
    expect(asked).toEqual([[true, onChainResult]]);
  });

  it('preserves partial-create context for a replay-safe SWM store timeout', async () => {
    const timeout = new StoreOperationTimeoutError({
      backend: 'oxigraph-server',
      operation: 'replaceGraph',
      timeoutMs: 30_000,
      outcome: 'indeterminate',
    });
    const agent = publishAgent({
      assertion: {
        history: async () => null,
        create: async () => {},
        write: async () => {},
        finalize: async () => ({
          merkleRoot: new Uint8Array(32),
          authorAddress: '0x0000000000000000000000000000000000000001',
        }),
        promote: async () => {
          throw classifyExactSwmGraphReplaceFailure(timeout);
        },
      },
    });
    const { res, done } = runKaCtx(
      'POST',
      '/api/knowledge-assets',
      agent,
      {
        contextGraphId: 'cg-1',
        name: 'partial-swm-replay-safe',
        quads: [{ subject: 'http://s', predicate: 'http://p', object: '"o"' }],
        alsoShareSwm: true,
      },
    );

    await done;
    expectStoreUnavailableResponse(res, {
      code: 'STORE_OPERATION_TIMEOUT',
      outcome: 'indeterminate',
    });
    expect(JSON.parse(res.body)).toMatchObject({
      created: true,
      name: 'partial-swm-replay-safe',
      status: 'wm-sealed',
      phase: 'swm-share',
      retryAction: 'retry_same_knowledge_asset',
      retryKnowledgeAssetName: 'partial-swm-replay-safe',
    });
  });

  describe('POST /api/knowledge-assets/batch-rejections/report', () => {
    it('accepts an explicit rejectedBy only when it matches the request identity', async () => {
      const { agent, calls } = batchRejectionAgent({
        peerId: 'local-peer',
        resolveAgentByToken: () => undefined,
      });
      const { res, done } = runKaCtx(
        'POST',
        '/api/knowledge-assets/batch-rejections/report',
        agent,
        {
          contextGraphId: 'cg-1',
          batchId: 'batch-1',
          verifyResult: FAILED_VERIFY_RESULT,
          rejectedBy: {
            agentAddress: '0x00000000000000000000000000000000000000AA',
            peerId: 'explicit-peer',
          },
        },
        { requestAgentAddress: '0x00000000000000000000000000000000000000aa' },
      );

      await done;
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.record.rejectedBy).toEqual({
        agentAddress: '0x00000000000000000000000000000000000000aa',
        peerId: 'local-peer',
      });
      expect(calls.map((call) => call.opts)).toEqual([{}, {}, {}, {}]);
    });

    it('rejects a mismatched explicit rejectedBy before writing lifecycle state', async () => {
      const { agent, calls } = batchRejectionAgent({
        peerId: 'local-peer',
        resolveAgentByToken: () => undefined,
      });
      const { res, done } = runKaCtx(
        'POST',
        '/api/knowledge-assets/batch-rejections/report',
        agent,
        {
          contextGraphId: 'cg-1',
          batchId: 'batch-spoof',
          verifyResult: FAILED_VERIFY_RESULT,
          rejectedBy: {
            agentAddress: '0x00000000000000000000000000000000000000ee',
            peerId: 'explicit-peer',
          },
        },
        { requestAgentAddress: '0x00000000000000000000000000000000000000aa' },
      );

      await done;
      expect(res.statusCode).toBe(403);
      expect(JSON.parse(res.body).code).toBe('REJECTED_BY_AGENT_MISMATCH');
      expect(calls).toEqual([]);
    });

    it('uses the authenticated agent-token identity and storage lane', async () => {
      const tokenAgentAddress = '0x00000000000000000000000000000000000000ab';
      const { agent, calls } = batchRejectionAgent({
        peerId: 'local-peer',
        resolveAgentByToken: (token?: string) => token === 'agent-token' ? tokenAgentAddress : undefined,
      });
      const { res, done } = runKaCtx(
        'POST',
        '/api/knowledge-assets/batch-rejections/report',
        agent,
        {
          contextGraphId: 'cg-1',
          batchId: 'batch-2',
          verifyResult: FAILED_VERIFY_RESULT,
        },
        {
          requestToken: 'agent-token',
          requestAgentAddress: '0x00000000000000000000000000000000000000dc',
        },
      );

      await done;
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.record.rejectedBy).toEqual({
        agentAddress: tokenAgentAddress,
        peerId: 'local-peer',
      });
      expect(calls.map((call) => call.opts)).toEqual([
        { agentAddress: tokenAgentAddress },
        { agentAddress: tokenAgentAddress },
        { agentAddress: tokenAgentAddress, authorAgentAddress: tokenAgentAddress },
        { agentAddress: tokenAgentAddress, authorAgentAddress: tokenAgentAddress },
      ]);
    });

    it('falls back to unknown when no route identity is available', async () => {
      const { agent } = batchRejectionAgent({
        resolveAgentByToken: () => undefined,
      });
      const { res, done } = runKaCtx(
        'POST',
        '/api/knowledge-assets/batch-rejections/report',
        agent,
        {
          contextGraphId: 'cg-1',
          batchId: 'batch-3',
          verifyResult: FAILED_VERIFY_RESULT,
        },
        { requestAgentAddress: '' },
      );

      await done;
      expect(res.statusCode).toBe(200);
      const body = JSON.parse(res.body);
      expect(body.record.rejectedBy).toEqual({ agentAddress: 'unknown' });
    });
  });

  describe('POST /api/knowledge-assets/:name/vm/publish (per-KA sealed mint)', () => {
    it('→ 503 on RPC_ENDPOINTS_EXHAUSTED, sanitized', async () => {
      const agent = publishAgent({ publishFromFinalizedAssertion: async () => { throw exhaustion(); } });
      const { res, done } = runKaCtx('POST', '/api/knowledge-assets/my-ka/vm/publish', agent, { contextGraphId: 'cg-1' });
      await done;
      expect(res.statusCode).toBe(503);
      expect(JSON.parse(res.body).code).toBe('RPC_ENDPOINTS_EXHAUSTED');
      expect(res.body).not.toContain('://');
      expect(res.body).not.toContain('SECRETKEY');
    });

    it('→ 504 on a bounded chain TIMEOUT', async () => {
      const agent = publishAgent({ publishFromFinalizedAssertion: async () => { throw timeoutErr(); } });
      const { res, done } = runKaCtx('POST', '/api/knowledge-assets/my-ka/vm/publish', agent, { contextGraphId: 'cg-1' });
      await done;
      expect(res.statusCode).toBe(504);
    });
  });
});
