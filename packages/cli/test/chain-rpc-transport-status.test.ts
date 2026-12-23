// SPDX-License-Identifier: Apache-2.0
import type { ServerResponse } from 'node:http';
import { describe, it, expect, vi } from 'vitest';
import {
  ChainRpcTransportError,
  EVMChainAdapter,
  RpcRequestGovernor,
} from '@origintrail-official/dkg-chain';
import {
  classifyChainRpcTransportStatus,
  respondIfChainRpcTransportError,
  sanitizeRpcMessage,
} from '../src/daemon/http-utils.js';
import { cliWithTimeout } from '../src/cli-rpc.js';

describe('classifyChainRpcTransportStatus (W2 shared transport-status helper)', () => {
  it('maps RPC_ENDPOINTS_EXHAUSTED -> 503 (+code)', () => {
    expect(
      classifyChainRpcTransportStatus({ code: 'RPC_ENDPOINTS_EXHAUSTED', message: 'all endpoints failed' }),
    ).toEqual({ status: 503, body: { error: 'all endpoints failed', code: 'RPC_ENDPOINTS_EXHAUSTED' } });
  });

  it('preserves the known txHash on a broadcast RPC_ENDPOINTS_EXHAUSTED response', () => {
    const r = classifyChainRpcTransportStatus({
      code: 'RPC_ENDPOINTS_EXHAUSTED',
      message: 'broadcast endpoints failed',
      txHash: '0xabc',
    });
    expect(r?.status).toBe(503);
    expect(r?.body).toMatchObject({ code: 'RPC_ENDPOINTS_EXHAUSTED', txHash: '0xabc' });
  });

  it('maps RPC_RECEIPT_LOOKUP_FAILED -> 503 (+code, +txHash)', () => {
    const r = classifyChainRpcTransportStatus({ code: 'RPC_RECEIPT_LOOKUP_FAILED', message: 'm', txHash: '0xabc' });
    expect(r?.status).toBe(503);
    expect(r?.body).toMatchObject({ code: 'RPC_RECEIPT_LOOKUP_FAILED', txHash: '0xabc' });
  });

  it('maps local RPC governor saturation to retryable 503/indeterminate', () => {
    expect(classifyChainRpcTransportStatus({
      code: 'RPC_REQUEST_GOVERNOR_QUEUE_FULL',
      message: 'local queue is full',
    })).toEqual({
      status: 503,
      body: {
        error: 'local queue is full',
        code: 'RPC_REQUEST_GOVERNOR_QUEUE_FULL',
        retryable: true,
        outcome: 'indeterminate',
      },
    });
  });

  it('emits Retry-After when responding to local RPC governor saturation', () => {
    const response = {
      setHeader: vi.fn(),
      writeHead: vi.fn(),
      end: vi.fn(),
    } as unknown as ServerResponse;
    expect(respondIfChainRpcTransportError(response, {
      code: 'RPC_REQUEST_GOVERNOR_QUEUE_FULL',
      message: 'local queue is full',
    })).toBe(true);
    expect(response.setHeader).toHaveBeenCalledWith('Retry-After', '1');
    expect(response.writeHead).toHaveBeenCalledWith(
      503,
      expect.objectContaining({ 'Content-Type': 'application/json' }),
    );
  });

  it('keeps an uninitialized adapter queue-full response conservatively indeterminate', async () => {
    const governor = new RpcRequestGovernor({
      maxRequestsPerSecond: 0.1,
      foregroundReservePercent: 0,
      burstRequests: 1,
      maxQueueSize: 1,
      startupJitterMs: 0,
    });
    await governor.acquire('foreground');
    const queuedController = new AbortController();
    const queued = governor.acquire('foreground', queuedController.signal);
    const adapter = new EVMChainAdapter({
      rpcUrl: 'http://127.0.0.1:1',
      privateKey: '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
      hubAddress: '0x0000000000000000000000000000000000000001',
      chainId: 'evm:31337',
      allowNoAdminSigner: true,
      rpcRequestAdmission: governor,
    });
    try {
      const error = await adapter.getIdentityId().catch((cause) => cause);
      expect(error).toMatchObject({ code: 'RPC_REQUEST_GOVERNOR_QUEUE_FULL' });
      expect(classifyChainRpcTransportStatus(error)).toMatchObject({
        status: 503,
        body: {
          code: 'RPC_REQUEST_GOVERNOR_QUEUE_FULL',
          retryable: true,
          outcome: 'indeterminate',
        },
      });
    } finally {
      queuedController.abort(new Error('test cleanup'));
      await queued.catch(() => {});
      adapter.destroy();
    }
  });

  it('maps an RPC_TIMEOUT -> 504 with the public/legacy `code: TIMEOUT` body', () => {
    const r = classifyChainRpcTransportStatus(new ChainRpcTransportError('RPC_TIMEOUT', 'm'));
    expect(r?.status).toBe(504);
    expect(r?.body.code).toBe('TIMEOUT'); // internal RPC_TIMEOUT -> public TIMEOUT at the wire
  });

  it('does NOT classify a bare generic `code: TIMEOUT` (the chain timeout code is RPC_TIMEOUT)', () => {
    expect(classifyChainRpcTransportStatus({ code: 'TIMEOUT', message: 'some other op timed out' })).toBeUndefined();
  });

  it('classifies a REAL timeout emitter (cliWithTimeout) as 504 — guards the production wiring, not just a hand-built error', async () => {
    // #1332 review: the synthetic tests only prove the classifier accepts a
    // ChainRpcTransportError. This drives an ACTUAL timeout emitter end-to-end so
    // that if cliWithTimeout (or the adapter timeout helpers it mirrors) ever
    // regressed to a bare `code: 'TIMEOUT'` shape, this fails instead of silently
    // no longer mapping real timeouts to 504.
    const err = await cliWithTimeout(new Promise<never>(() => {}), 1, 'integration probe').catch((e) => e);
    const r = classifyChainRpcTransportStatus(err);
    expect(r?.status).toBe(504);
    expect(r?.body.code).toBe('TIMEOUT');
  });

  it('returns undefined for on-chain reverts / app errors (preserves the #988 contract)', () => {
    // On-chain reverts carry CALL_EXCEPTION, not a transport code -> stays 5xx via the route's own mapping.
    expect(classifyChainRpcTransportStatus({ code: 'CALL_EXCEPTION', message: 'execution reverted' })).toBeUndefined();
    expect(classifyChainRpcTransportStatus({ code: 'INSUFFICIENT_FUNDS' })).toBeUndefined();
    // Message-only "header not found" must NOT be mistaken for a transport error (code-keyed, never message).
    expect(classifyChainRpcTransportStatus(new Error('header not found'))).toBeUndefined();
    expect(classifyChainRpcTransportStatus('plain string')).toBeUndefined();
    expect(classifyChainRpcTransportStatus(undefined)).toBeUndefined();
    expect(classifyChainRpcTransportStatus(null)).toBeUndefined();
  });

  it('falls back to a generic message when the error carries none', () => {
    expect(classifyChainRpcTransportStatus({ code: 'RPC_ENDPOINTS_EXHAUSTED' })?.body.error).toMatch(/exhausted/i);
  });

  it('strips RPC URLs (and any embedded key) from the response body', () => {
    const r = classifyChainRpcTransportStatus({
      code: 'RPC_ENDPOINTS_EXHAUSTED',
      message:
        'create context graph transaction preparation failed on all configured RPC endpoints ' +
        '(https://rpc.example/v2/SECRETKEY123, https://backup.example): boom',
    });
    expect(r?.status).toBe(503);
    const error = String(r?.body.error);
    expect(error).not.toContain('://');
    expect(error).not.toContain('SECRETKEY123');
    expect(error).toContain('[rpc]');
    // The non-URL context is preserved so the response is still meaningful.
    expect(error).toMatch(/RPC endpoints/);
  });
});

describe('sanitizeRpcMessage', () => {
  it.each([
    // A login, a path and a query string may hold commas, closing brackets and quotes.
    ['https://user:se,cret@rpc.example/v2', '[rpc]'],
    ['https://user:se)cret@rpc.example/v2', '[rpc]'],
    ["https://user:se'cret@rpc.example/v2", '[rpc]'],
    ['https://user:se"cret@rpc.example/v2', '[rpc]'],
    ['https://rpc.example/v2/ab,cd', '[rpc]'],
    ["https://rpc.example/?key=ab)cd'ef", '[rpc]'],
    // Several addresses in one text.
    ['https://a.example/k1, https://b.example/k2', '[rpc], [rpc]'],
    ['https://a.example/k1,https://b.example/k2', '[rpc],[rpc]'],
    ['https://a.example,https://user:p,w@b.example, https://c.example', '[rpc],[rpc], [rpc]'],
    ['["https://a.example/k1","https://b.example/k2"]', '["[rpc]","[rpc]"]'],
    // An address later in the same run of text, after one that a quote closed.
    [
      'failed {"a":"https://rpc.example/?key=k1","b":"see=http://rpc.example/v2/k2"} after 3 tries',
      'failed {"a":"[rpc]","b":"see=[rpc]"} after 3 tries',
    ],
    [
      'failed {"a":"https://rpc.example/?key=k1","b":"GET:http://user:k3@rpc.example:8545","c":1} after 3 tries',
      'failed {"a":"[rpc]","b":"GET:[rpc] after 3 tries',
    ],
    // The text around an address stays.
    ['failed (https://a.example/k) after 3 tries', 'failed ([rpc]) after 3 tries'],
    ['failed (https://a.example/k). Try again', 'failed ([rpc]). Try again'],
    ['"https://a.example/k"', '"[rpc]"'],
    ["'https://a.example/k'", "'[rpc]'"],
    ['"https://user:se",cret@rpc.example/v2"', '"[rpc]"'],
    ['{"requestUrl":"https://a.example/k","code":-32005}', '{"requestUrl":"[rpc]","code":-32005}'],
    [
      'info={ "requestUrl": "https://a.example/k", "responseStatus": "429 Too Many Requests" }, code=SERVER_ERROR',
      'info={ "requestUrl": "[rpc]", "responseStatus": "429 Too Many Requests" }, code=SERVER_ERROR',
    ],
    // No address, so nothing changes.
    ['execution reverted: not enough TRAC (code=CALL_EXCEPTION)', 'execution reverted: not enough TRAC (code=CALL_EXCEPTION)'],
    ['the URL must start with "http://" or "https://"', 'the URL must start with "http://" or "https://"'],
  ])('%s -> %s', (text, expected) => {
    expect(sanitizeRpcMessage(text)).toBe(expected);
  });

  it('stays fast on a long text', () => {
    const text = `https://${'a,)\'"'.repeat(100_000)}${','.repeat(100_000)}z after 3 tries`;
    const startedAt = performance.now();
    expect(sanitizeRpcMessage(text)).toBe('[rpc] after 3 tries');
    expect(performance.now() - startedAt).toBeLessThan(5_000);
  });
});
